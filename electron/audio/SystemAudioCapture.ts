import { EventEmitter } from 'events';
import { loadNativeModule } from './nativeModuleLoader';

// RustAudioCapture is the native Rust class (napi-rs) that captures system audio.
// May be null if the .node binary isn't available — constructor logs an error in that case.
const NativeModule: any = loadNativeModule();
const { SystemAudioCapture: RustAudioCapture } = NativeModule || {};

/**
 * Copies the native capture lifecycle lines into the app log: which backend
 * started and how long init took, a requested device that failed over to the
 * default, how each run ended, how long joins took. Native println output
 * never reaches the debug log, least of all in a packaged Windows build, so
 * without this a capture failure there left only the final error string.
 */
function flushNativeCaptureLog(): void {
    const take = NativeModule?.takeNativeCaptureLog;
    if (typeof take !== 'function') return; // an older .node, or no native module
    let lines: Array<{ atMs: number; message: string }>;
    try {
        lines = take();
    } catch (e) {
        console.warn('[SystemAudioCapture] Reading the native capture log failed:', e);
        return;
    }
    const now = Date.now();
    for (const line of lines) {
        // Lines are drained at checkpoints, so say when one is old news.
        const lagMs = Math.round(now - line.atMs);
        console.log(lagMs > 1000 ? `${line.message} (${lagMs} ms ago)` : line.message);
    }
}

export class SystemAudioCapture extends EventEmitter {
    private isRecording: boolean = false;
    private deviceId: string | null = null;
    private detectedSampleRate: number = 48000;
    private monitor: any = null;
    private chunkCount: number = 0;
    private sampleRatePollTimers: NodeJS.Timeout[] = [];

    constructor(deviceId?: string | null) {
        super();
        this.deviceId = deviceId || null;
        if (!RustAudioCapture) {
            console.error('[SystemAudioCapture] Rust class implementation not found.');
        } else {
            // LAZY INIT: Don't create native monitor here - it causes 1-second audio mute + quality drop
            // The monitor will be created in start() when the meeting actually begins
            console.log(`[SystemAudioCapture] Initialized (lazy). Device ID: ${this.deviceId || 'default'}`);
        }
    }

    public getSampleRate(): number {
        if (this.monitor) {
            // NAPI-RS V3 auto-converts Rust snake_case to camelCase
            if (typeof this.monitor.getSampleRate === 'function') {
                const nativeRate = this.monitor.getSampleRate();
                if (nativeRate !== this.detectedSampleRate) {
                    console.log(`[SystemAudioCapture] Real native rate: ${nativeRate}`);
                    this.detectedSampleRate = nativeRate;
                }
                return nativeRate;
            } else if (typeof this.monitor.get_sample_rate === 'function') {
                const nativeRate = this.monitor.get_sample_rate();
                if (nativeRate !== this.detectedSampleRate) {
                    console.log(`[SystemAudioCapture] Real native rate: ${nativeRate}`);
                    this.detectedSampleRate = nativeRate;
                }
                return nativeRate;
            }
        }
        return this.detectedSampleRate;
    }

    /** The output device id this capture was asked to bind to; null = the default route. */
    public getRequestedDeviceId(): string | null {
        return this.deviceId;
    }

    /**
     * Start capturing audio
     */
    public start(): void {
        if (this.isRecording) return;

        if (!RustAudioCapture) {
            console.error('[SystemAudioCapture] Cannot start: Rust module missing');
            return;
        }

        // LAZY INIT: Create monitor here when meeting starts (not in constructor)
        // This prevents the 1-second audio mute + quality drop at app launch
        if (!this.monitor) {
            console.log('[SystemAudioCapture] Creating native monitor (lazy init)...');
            try {
                this.monitor = new RustAudioCapture(this.deviceId);
            } catch (e) {
                console.error('[SystemAudioCapture] Failed to create native monitor:', e);
                this.emit('error', e);
                return;
            }
        }

        try {
            console.log('[SystemAudioCapture] Starting native capture...');
            this.chunkCount = 0;

            this.isRecording = true; // Set BEFORE start() to prevent re-entrant calls

            this.monitor.start((err: Error | null, chunk: Buffer) => {
                // napi v3 ThreadsafeFunction passes (err, arg) format
                if (err) {
                    flushNativeCaptureLog();
                    console.error('[SystemAudioCapture] Callback error:', err);
                    // Allow recovery via restart: the native thread has ended, and
                    // since upstream #729 the native start() joins such a thread
                    // instead of answering "Capture already running".
                    this.isRecording = false;
                    this.emit('error', err);
                    return;
                }
                if (chunk && chunk.length > 0) {
                    // POST-STOP GUARD: stop() defers the native monitor.stop() to
                    // setImmediate, so during that brief window the Rust DSP thread
                    // is still running and may invoke this callback. Drop chunks at
                    // the JS boundary so STT.finalize() can see "end of audio" and
                    // emit trailing finals deterministically.
                    if (!this.isRecording) return;
                    this.chunkCount++;
                    // Init has finished by the first chunk: log how it went.
                    if (this.chunkCount === 1) flushNativeCaptureLog();
                    if (this.chunkCount <= 3 || this.chunkCount % 500 === 0) {
                        console.log(`[SystemAudioCapture] Chunk #${this.chunkCount}: ${chunk.length} bytes from Rust`);
                    }
                    // PERF: napi-rs already returns an owned Node Buffer from Rust's
                    // Buffer::from(bytes). The previous `Buffer.from(chunk)` was a
                    // redundant ~1.9KB copy per chunk × 50/sec = ~95KB/sec of GC pressure.
                    // Downstream (googleSTT.write) does not mutate the buffer.
                    this.emit('data', chunk);
                }
            }, (err: Error | null, _ended: boolean) => {
                // Speech-ended callback from Rust SilenceSuppressor.
                // _ended is always `true` when fired (Rust only invokes on speech→silence transition).
                if (err) {
                    console.error('[SystemAudioCapture] Speech ended callback error:', err);
                    return;
                }
                this.emit('speech_ended');
            });

            // getSampleRate MUST be called AFTER start() — background init updates
            // the atomic once SCK/CoreAudio initialises (~5-7s). Reading before start()
            // always returns the constructor default (48000), not the real hardware rate.
            // Fetch real sample rate as soon as monitor starts
            if (typeof this.monitor.getSampleRate === 'function' || typeof this.monitor.get_sample_rate === 'function') {
                const pollRate = () => {
                    // Also a drain checkpoint: a silent capture sends no chunk,
                    // and its init line should not wait for the next error/stop.
                    flushNativeCaptureLog();
                    const rate = typeof this.monitor?.getSampleRate === 'function' 
                        ? this.monitor.getSampleRate() 
                        : this.monitor?.get_sample_rate?.();
                    if (rate && rate !== this.detectedSampleRate) {
                        this.detectedSampleRate = rate;
                        console.log(`[SystemAudioCapture] Detected sample rate: ${rate}Hz`);
                        this.emit('sample_rate_changed', rate);
                    }
                };
                
                // Poll quickly initially, then once after SCK is likely fully initialized.
                // Store timer IDs so stop() can cancel them if called before they fire —
                // prevents a stale poll from reading a null or re-created monitor instance.
                this.sampleRatePollTimers.push(setTimeout(pollRate, 1000));
                this.sampleRatePollTimers.push(setTimeout(pollRate, 8000));
            }

            this.emit('start');
        } catch (error) {
            console.error('[SystemAudioCapture] Failed to start:', error);
            this.isRecording = false;
            this.monitor = null; // Force recreation on next start() — device may have changed
            flushNativeCaptureLog();
            this.emit('error', error);
        }
    }

    /**
     * Stop capturing.
     *
     * PERF: The native `monitor.stop()` is a synchronous Rust call that waits for
     * the DSP thread to join AND tears down platform audio handles (CoreAudio
     * Tap / SCK / WASAPI). On Windows this can block 100–300ms. We flip
     * `isRecording = false` synchronously so the rest of the JS world sees the
     * stopped state immediately, then run the native stop on the next tick of
     * the libuv event loop. The Electron main process returns to the IPC caller
     * (renderer's "Stop" button) without waiting on the native teardown.
     *
     * Safety: once `isRecording = false`, no more `'data'` events will be wired
     * (the JS-side guard short-circuits) and the native callback is a no-op
     * after the Rust side flips its own atomic. So deferring the native stop is
     * race-free with respect to this object's external contract.
     */
    public stop(): void {
        if (!this.isRecording) return;

        // Cancel pending sample-rate polls before nulling the monitor to prevent
        // stale timers from reading a null or re-created monitor on the next start().
        for (const t of this.sampleRatePollTimers) clearTimeout(t);
        this.sampleRatePollTimers = [];

        console.log('[SystemAudioCapture] Stopping capture (deferred native teardown)...');
        this.isRecording = false;
        const monitor = this.monitor;
        // Defer the blocking native call. setImmediate runs after the current
        // poll iteration completes, which is enough to release the Electron main
        // thread back to the IPC caller before the native teardown begins.
        setImmediate(() => {
            try {
                monitor?.stop();
            } catch (e) {
                console.error('[SystemAudioCapture] Error stopping (deferred):', e);
            }
            flushNativeCaptureLog();
        });
        this.emit('stop');
    }

    /**
     * Permanently dispose this instance.
     * Stops capture, removes all event listeners, and releases the native monitor.
     * After destroy(), do not reuse this instance.
     */
    public destroy(): void {
        this.stop();
        // Clear listeners BEFORE nulling monitor. In-flight Rust callbacks (e.g., data
        // or speech_ended delivered via napi scheduler) must not fire after disposal.
        this.removeAllListeners();
        this.monitor = null;
    }
}
