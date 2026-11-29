/**
 * Node.js Worker Thread for ASR inference via @huggingface/transformers v3+.
 *
 * Supports two model families:
 *   - Whisper (and Distil-Whisper): batch-architected, 30s windows, slow but
 *     widely supported and multilingual.
 *   - Moonshine: streaming-architected with encoder caching + decoder state
 *     reuse, ~100× lower latency than Whisper Large v3 at comparable WER.
 *     English-only. Models load in 26–60MB quantized.
 *
 * @huggingface/transformers is ESM-only. The electron tsconfig compiles to
 * CommonJS, which means TypeScript rewrites `import()` to `require()`.
 * We bypass this by loading the package through `new Function(...)` so
 * the compiler never sees the import expression and Node.js handles it
 * natively as a true dynamic ESM import at runtime.
 */
import { parentPort } from 'worker_threads';
import { normalizeGain } from './audioResampler';
import { localSttTuningFor } from './localSttTuning';
import { looksLikeLoop, NO_SPEECH_THRESHOLD, noSpeechProbability, noSpeechTokenId, whisperMaxNewTokens } from './whisperSilenceGuard';
import { trustSystemCertificates } from '../../utils/systemCertificates';

// Model downloads run on this thread, and the CA list is per thread. Blocking:
// the download starts right after init, so the store must be in place first.
trustSystemCertificates({ blocking: true });

// Whisper language name (LANG_MAP values) -> the ISO code in its
// <|xx|> language token, for the teacher-forced log-probability prefix.
const WHISPER_CODE_BY_NAME: Record<string, string> = {
  english: 'en', french: 'fr', german: 'de', spanish: 'es', japanese: 'ja',
  korean: 'ko', chinese: 'zh', portuguese: 'pt', italian: 'it', russian: 'ru',
  arabic: 'ar', hindi: 'hi',
};

const LANG_MAP: Record<string, string | null> = {
  'auto': null,
  'en-US': 'english',
  'en-GB': 'english',
  'fr-FR': 'french',
  'de-DE': 'german',
  'es-ES': 'spanish',
  'ja-JP': 'japanese',
  'ko-KR': 'korean',
  'zh-CN': 'chinese',
  'zh-TW': 'chinese',
  'pt-BR': 'portuguese',
  'it-IT': 'italian',
  'ru-RU': 'russian',
  'ar': 'arabic',
  'hi-IN': 'hindi',
};

let pipe: any = null;
let loadedModelId = '';

// Tokenized prompt cache — populated by `setPrompt` messages, reused by
// every subsequent transcribe. Cleared on model swap.
//
// The transcribe message handler must remain serial w.r.t. setPrompt so we
// don't read a half-updated cache; the host-side caller (LocalWhisperSTT)
// posts setPrompt via the same MessagePort which Node guarantees orders
// strictly with transcribe messages. As long as no two transcribe messages
// are in flight concurrently (the streamingTaskInFlight guard ensures this),
// the cache is consistent.
let cachedPromptText = '';
let cachedPromptIds: number[] | null = null;

// Moonshine doesn't have Whisper's prompt_ids mechanism. Detect by model id
// so we silently skip the prompt parameter for Moonshine variants.
const isMoonshineModel = (id: string) => /\/moonshine-/i.test(id);

const PROMPT_TOKEN_CAP = 224; // Whisper's prompt window per generation_whisper.js

async function updatePromptCache(promptText: string): Promise<void> {
  const trimmed = (promptText ?? '').trim();
  if (!trimmed) {
    cachedPromptText = '';
    cachedPromptIds = null;
    return;
  }
  if (trimmed === cachedPromptText && cachedPromptIds !== null) return;
  if (!pipe?.tokenizer) return; // model not yet loaded
  if (isMoonshineModel(loadedModelId)) {
    // Skip tokenization entirely for Moonshine — no prompt mechanism.
    cachedPromptText = trimmed;
    cachedPromptIds = null;
    return;
  }
  try {
    // add_special_tokens=false: Whisper inserts <|startofprev|> itself.
    const encoded = await pipe.tokenizer(trimmed, { add_special_tokens: false });
    const raw = encoded?.input_ids?.tolist?.()?.[0] ?? [];
    // Truncate from the END (keep first 224). Session-static biasing prompts
    // typically front-load the most important vocabulary (attendee names,
    // company/project names, glossary terms), so dropping the tail of less
    // important tokens preserves the user's priority order.
    cachedPromptIds = raw.slice(0, PROMPT_TOKEN_CAP).map((n: bigint | number) => {
      const v = Number(n);
      // Whisper vocab is ~50k tokens — well under 2^53 — but if a future
      // model ships sentinel ids with high bits set, fail loud rather than
      // silently bias on a precision-lost token id.
      if (!Number.isSafeInteger(v)) {
        throw new Error(`Token id ${n} exceeds Number.MAX_SAFE_INTEGER — cannot use as prompt_id`);
      }
      return v;
    });
    cachedPromptText = trimmed;
    if (cachedPromptIds.length === 0) {
      console.debug('[WhisperWorker] Prompt tokenized to 0 ids — biasing disabled');
    }
  } catch (e: any) {
    console.warn('[WhisperWorker] Prompt tokenization failed:', e.message);
    cachedPromptText = '';
    cachedPromptIds = null;
  }
}

// Distil-Whisper checkpoints have NO multilingual decoder. If the user picks
// 'auto' or any non-English language, the worker will silently transcribe
// non-English audio as phonetic English. Force language='english' so the
// behaviour is at least documented and consistent.
const ENGLISH_ONLY_MODELS = new Set([
  // Moonshine — English-only by design
  'onnx-community/moonshine-tiny-ONNX',
  'onnx-community/moonshine-base-ONNX',
  // Distil-Whisper — English-only checkpoints
  'distil-whisper/distil-small.en',
  'distil-whisper/distil-medium.en',
  'distil-whisper/distil-large-v2',
  'distil-whisper/distil-large-v3',
  // Whisper .en variants
  'Xenova/whisper-tiny.en',
  'Xenova/whisper-base.en',
  'Xenova/whisper-small.en',
  'Xenova/whisper-medium.en',
]);

if (!parentPort) throw new Error('whisperWorker must be run as a Worker thread');

// Loads @huggingface/transformers via a real dynamic import() at runtime.
// Using new Function prevents TypeScript from rewriting import() → require()
// in the CommonJS output, which would fail because the package is ESM-only.
async function loadTransformers(): Promise<{ pipeline: any; env: any }> {
  return (new Function('return import("@huggingface/transformers")')()) as any;
}

// ── Silence guard (ported from upstream 441c268e / 68f2d061) ──────────────
// transformers.js 3.8.1 accepts no_speech_threshold, logprob_threshold and
// compression_ratio_threshold and ignores all three, so pure noise came back
// as words. The worker computes them itself (see whisperSilenceGuard.ts).

// Model internals this depends on are not public API. One failure turns the
// feature off for the loaded model instead of failing (or doubling) every
// later pass.
let firstStepBroken = false;
let reuseBroken = false;

// The encoder output and the first-step logits after <|startoftranscript|>.
// The silence guard reads <|nospeech|> off this step. Null when the model does
// not expose what this needs.
async function firstDecoderStep(audio: Float32Array): Promise<{ logits: ArrayLike<number>; encoderOutputs: any } | null> {
  const model = pipe?.model;
  const sot = model?.generation_config?.decoder_start_token_id;
  if (sot == null || !pipe.processor || typeof model._prepare_encoder_decoder_kwargs_for_generation !== 'function') {
    return null;
  }
  const { Tensor } = await loadTransformers() as any;
  const { input_features } = await pipe.processor(audio);
  const { encoder_outputs } = await model._prepare_encoder_decoder_kwargs_for_generation({
    inputs_tensor: input_features,
    model_inputs: { input_features },
    model_input_name: 'input_features',
    generation_config: {},
  });
  const out = await model({
    encoder_outputs,
    decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(sot)]), [1, 1]),
  });
  return { logits: out.logits.data, encoderOutputs: encoder_outputs };
}

// The language the first step favours, as a Whisper language name. Only used
// for the log-probability prefix when the user picked Auto Detect: the
// pipeline itself still detects the language as before.
function likelyLanguage(logits: ArrayLike<number>): string | null {
  const langToId: Record<string, number> | undefined = pipe?.model?.generation_config?.lang_to_id;
  if (!langToId) return null;
  let best: { code: string; logit: number } | null = null;
  for (const [token, id] of Object.entries(langToId)) {
    const code = /^<\|([a-z]+)\|>$/.exec(token)?.[1];
    if (!code || !(id >= 0 && id < logits.length) || !Number.isFinite(logits[id])) continue;
    if (!best || logits[id] > best.logit) best = { code, logit: logits[id] };
  }
  if (!best) return null;
  for (const [name, code] of Object.entries(WHISPER_CODE_BY_NAME)) if (code === best.code) return name;
  return null;
}

// Mean log-probability per token of the decoded text, the second half of
// Whisper's own silence rule (no_speech_prob > 0.6 AND avg_logprob < -1).
// transformers.js never computes it, and Distil's no-speech probability alone
// let noise through as "You're". Teacher-forced: one decoder pass over the
// prompt + text tokens, on the encoder output the first step made.
async function meanLogprob(text: string, language: string | null, encoderOutputs: any): Promise<number | null> {
  const model = pipe?.model;
  const cfg = model?.generation_config;
  if (!encoderOutputs || cfg?.decoder_start_token_id == null || !pipe?.tokenizer) return null;
  const encoded = await pipe.tokenizer(text.trim(), { add_special_tokens: false });
  const ids: number[] = (encoded?.input_ids?.tolist?.()?.[0] ?? []).map(Number);
  if (ids.length === 0) return null;
  const prefix: number[] = [Number(cfg.decoder_start_token_id)];
  const code = language ? WHISPER_CODE_BY_NAME[language] : undefined;
  const langId = code ? cfg.lang_to_id?.[`<|${code}|>`] : undefined;
  if (langId != null) {
    prefix.push(Number(langId));
    if (cfg.task_to_id?.transcribe != null) prefix.push(Number(cfg.task_to_id.transcribe));
  }
  if (cfg.no_timestamps_token_id != null) prefix.push(Number(cfg.no_timestamps_token_id));
  const seq = [...prefix, ...ids].slice(0, 440);
  const { Tensor } = await loadTransformers() as any;
  const out = await model({
    encoder_outputs: encoderOutputs,
    decoder_input_ids: new Tensor('int64', BigInt64Array.from(seq.map(BigInt)), [1, seq.length]),
  });
  const vocab = out.logits.dims[2];
  const data = out.logits.data as Float32Array;
  let sum = 0;
  let n = 0;
  for (let i = prefix.length - 1; i < seq.length - 1; i++) {
    const row = data.subarray(i * vocab, (i + 1) * vocab);
    let max = -Infinity;
    for (let k = 0; k < vocab; k++) if (row[k] > max) max = row[k];
    let z = 0;
    for (let k = 0; k < vocab; k++) z += Math.exp(row[k] - max);
    sum += row[seq[i + 1]] - max - Math.log(z);
    n++;
  }
  return n ? sum / n : null;
}

// WhisperPreTrainedModel.forward_params leaves out encoder_outputs, so
// generate() would drop it and run the encoder again. With it listed,
// generate() skips the encoder ("if (!('encoder_outputs' in model_inputs))").
function letGenerateReuseEncoderOutputs(model: any): boolean {
  if (!Array.isArray(model?.forward_params)) return false;
  if (!model.forward_params.includes('encoder_outputs')) model.forward_params = [...model.forward_params, 'encoder_outputs'];
  return true;
}

const isTimestampDecodeBug = (e: any) => /token_ids must be a non-empty array/.test(String(e?.message ?? e));

parentPort.on('message', async (msg: any) => {
  if (msg.type === 'init') {
    // Validate required fields BEFORE entering the try/catch so the error
    // surfaces as a structured `error` postMessage rather than an unhandled
    // worker throw (which would leave the host's workerReady stuck false).
    if (msg.dtype === undefined || msg.dtype === null) {
      parentPort!.postMessage({
        type: 'error',
        message: 'init.dtype is required (use resolveInferenceConfig().dtype)',
      });
      return;
    }
    try {
      const { pipeline, env } = await loadTransformers();

      env.cacheDir = msg.cacheDir;
      env.allowRemoteModels = true;

      // Apply hardware-specific execution providers (CoreML, DirectML, CUDA, CPU)
      const providers: string[] = msg.executionProviders ?? ['cpu'];
      if (env.backends?.onnx) {
        env.backends.onnx.executionProviders = providers;
      }
      // Per-module dtype: required. @huggingface/transformers v3 no longer
      // honors the v2 `quantized: true` flag — must use `dtype` explicitly.
      const dtype: string | Record<string, string> = msg.dtype;
      // Sort entries for deterministic log output across runs.
      const dtypeDesc = typeof dtype === 'string'
        ? dtype
        : 'mixed:' + Object.entries(dtype).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',');

      console.log(`[WhisperWorker] Loading ${msg.modelId} | providers=${providers.join(',')} | dtype=${dtypeDesc}`);

      // HF Transformers fires progress_callback per *file* (encoder, decoder,
      // tokenizer, config…). The raw `data.progress` is per-file 0..100, which
      // makes a model-level bar bounce around (3 → 2 → 100 → 5 → …) as files
      // start, complete, and new ones enter the stream.
      //
      // Strategy: register every file we ever see in a Map, keep its value
      // monotonic per file (0 on initiate, latest pct on progress, 100 on done),
      // and report the AVERAGE across the map. Capped at 99 so the bar never
      // hits 100 before the IPC 'complete' signal — that boundary is owned by
      // the 'ready' message below.
      const fileProgress = new Map<string, number>();
      let lastPostedPct = 0;
      pipe = await pipeline('automatic-speech-recognition', msg.modelId, {
        dtype,
        progress_callback: (data: any) => {
          const key: string | undefined = data.file ?? data.name;
          if (!key) return;
          let val: number | null = null;
          if (data.status === 'initiate' || data.status === 'download' || data.status === 'downloading') {
            if (!fileProgress.has(key)) val = 0;
          } else if (data.status === 'progress') {
            const p = Number(data.progress);
            if (!Number.isNaN(p)) val = Math.min(100, Math.max(0, p));
          } else if (data.status === 'done') {
            val = 100;
          } else {
            return;
          }
          if (val !== null) {
            const prev = fileProgress.get(key) ?? 0;
            // Per-file monotonic: each file's progress only goes up.
            fileProgress.set(key, Math.max(prev, val));
          }
          if (fileProgress.size === 0) return;
          let sum = 0;
          for (const v of fileProgress.values()) sum += v;
          const avg = sum / fileProgress.size;
          // Cap at 99 — only the 'ready' completion event sets 100. Floor so
          // we don't post 0.7 → 1 → 1 → 1.4 → 2 churn.
          const rounded = Math.min(99, Math.floor(avg));
          // Cross-file safety net: don't decrease (e.g. when a brand-new file
          // joins the map at 0% it shouldn't drag the bar backwards).
          const next = Math.max(lastPostedPct, rounded);
          if (next === lastPostedPct) return;
          lastPostedPct = next;
          parentPort!.postMessage({
            type: 'progress',
            modelId: msg.modelId,
            progress: next,
          });
        },
      });
      loadedModelId = msg.modelId;
      // New model = stale prompt cache (different tokenizer vocab)
      cachedPromptText = '';
      cachedPromptIds = null;
      // A different model may expose the internals the silence guard uses.
      firstStepBroken = false;
      reuseBroken = false;

      parentPort!.postMessage({ type: 'ready' });
    } catch (e: any) {
      parentPort!.postMessage({
        type: 'error',
        message: `Failed to load model: ${e.message}`,
      });
    }
  } else if (msg.type === 'setPrompt') {
    await updatePromptCache(msg.prompt);
  } else if (msg.type === 'transcribe') {
    if (!pipe) {
      parentPort!.postMessage({ type: 'error', message: 'Model not loaded' });
      return;
    }
    try {
      let language: string | null = LANG_MAP[msg.language] ?? null;
      const streaming: boolean = !!msg.streaming;
      const isMoonshine = isMoonshineModel(loadedModelId);
      // Quiet segments are raised to a 0.5 peak (at most 30x): a -30 dB voice
      // is heard worse than the same voice at normal level.
      msg.audio = normalizeGain(msg.audio);
      const startedAt = Date.now();

      // English-only checkpoints (Distil-Whisper + .en variants) have no
      // multilingual decoder. Force language='english' regardless of the
      // user's auto/non-English setting so the model isn't asked to
      // transcribe phonetically into the wrong language.
      if (ENGLISH_ONLY_MODELS.has(loadedModelId)) {
        language = 'english';
      }

      // Every Whisper final runs the first decoder step: the silence guard
      // reads P(<|nospeech|>) off it, and the log-probability check and the
      // final pass reuse its encoder output. Partials skip it (cost).
      let encoderOutputs: any = null;
      let noSpeechProb: number | null = null;
      let firstStepLogits: ArrayLike<number> | null = null;
      if (!streaming && !isMoonshine && !firstStepBroken) {
        try {
          const step = await firstDecoderStep(msg.audio);
          if (step) {
            encoderOutputs = step.encoderOutputs;
            firstStepLogits = step.logits;
            noSpeechProb = noSpeechProbability(step.logits, noSpeechTokenId(pipe.tokenizer));
          }
        } catch (e: any) {
          console.warn('[WhisperWorker] First decoder step failed (silence check off for this model):', e?.message ?? e);
          firstStepBroken = true;
        }
      }

      // Streaming partial passes use deterministic settings so consecutive
      // overlapping windows are stable enough for LocalAgreement-2 to
      // converge on a committed prefix. No no_speech / logprob / compression
      // thresholds are passed: this transformers.js ignores them (see
      // whisperSilenceGuard.ts), and the worker applies them below instead.
      const opts: any = streaming
        ? {
            sampling_rate: 16000,
            task: 'transcribe',
            temperature: 0,
            return_timestamps: false,
          }
        : {
            sampling_rate: 16000,
            task: 'transcribe',
            // Timestamp mode, the way Whisper and Distil-Whisper were trained
            // to decode. Without it Distil Small EN skipped the middle of a
            // sentence that repeats words. The text is the same either way.
            ...(isMoonshine ? {} : { return_timestamps: true }),
          };
      if (language) opts.language = language;

      // Use the pre-tokenized prompt cache populated by setPrompt messages.
      // Skip for Moonshine (cached IDs are null in that case anyway).
      if (cachedPromptIds && cachedPromptIds.length > 0 && !isMoonshine) {
        opts.prompt_ids = cachedPromptIds;
      }
      if (!isMoonshine) {
        // Bounded by the audio's length, not Whisper's whole 448-token window:
        // a repetition loop on a 5 s partial otherwise ran ~30 s and held every
        // final behind it (see whisperSilenceGuard.ts).
        opts.max_new_tokens = whisperMaxNewTokens(msg.audio?.length ?? 0, 16000, opts.prompt_ids?.length ?? 0);
      }

      const run = async (o: any): Promise<any> => {
        if (!(encoderOutputs && !reuseBroken && letGenerateReuseEncoderOutputs(pipe.model))) return pipe(msg.audio, o);
        try {
          return await pipe(msg.audio, { ...o, encoder_outputs: encoderOutputs });
        } catch (e: any) {
          if (isTimestampDecodeBug(e)) throw e; // not the reuse's fault
          console.warn('[WhisperWorker] Reusing the encoder output failed, running it again:', e?.message ?? e);
          reuseBroken = true;
          return pipe(msg.audio, o);
        }
      };
      let result: any;
      try {
        result = await run(opts);
      } catch (e: any) {
        if (!opts.return_timestamps || !isTimestampDecodeBug(e)) throw e;
        // transformers.js 3.8.1 throws this when a timestamped chunk decodes
        // to no text tokens; the segment is fine without timestamps.
        result = await run({ ...opts, return_timestamps: false });
      }
      // Timestamp mode can also decode a short fragment to nothing at all.
      // Empty text on audio the model does not call silence is a decode miss:
      // try once without timestamps.
      if (opts.return_timestamps && !(result.text ?? '').trim() && (noSpeechProb ?? 0) <= NO_SPEECH_THRESHOLD) {
        result = await run({ ...opts, return_timestamps: false });
      }

      let text: string = result.text ?? '';
      let logprob: number | null = null;
      // Per-platform: macOS has no floor, so it neither scores nor drops on it.
      const logprobFloor = localSttTuningFor(process.platform).logprobFloor;
      if (logprobFloor !== null && !streaming && text.trim() && encoderOutputs) {
        try {
          const prefixLanguage = ENGLISH_ONLY_MODELS.has(loadedModelId)
            ? null
            : (language ?? (firstStepLogits ? likelyLanguage(firstStepLogits) : null));
          logprob = await meanLogprob(text, prefixLanguage, encoderOutputs);
        } catch (e: any) {
          console.warn('[WhisperWorker] Log-probability check failed:', e?.message ?? e);
        }
      }
      if (text && noSpeechProb !== null && noSpeechProb > NO_SPEECH_THRESHOLD) {
        console.log(`[WhisperWorker] Dropped as no speech (p=${noSpeechProb.toFixed(2)}, logprob ${logprob === null ? 'n/a' : logprob.toFixed(2)}): ${JSON.stringify(text.slice(0, 80))}`);
        text = '';
      } else if (text && logprobFloor !== null && logprob !== null && logprob < logprobFloor) {
        console.log(`[WhisperWorker] Dropped as low confidence (logprob ${logprob.toFixed(2)}, no_speech p=${noSpeechProb?.toFixed(2) ?? 'n/a'}): ${JSON.stringify(text.slice(0, 80))}`);
        text = '';
      } else if (text && looksLikeLoop(text)) {
        console.log(`[WhisperWorker] Dropped as a repetition loop: ${JSON.stringify(text.slice(0, 80))}`);
        text = '';
      } else if (!streaming && noSpeechProb !== null) {
        // One line per final: a model slower than speech shows here first.
        console.log(`[WhisperWorker] final ${(msg.audio.length / 16000).toFixed(1)}s audio in ${Date.now() - startedAt}ms, no_speech p=${noSpeechProb.toFixed(2)}, logprob ${logprob === null ? 'n/a' : logprob.toFixed(2)}: ${JSON.stringify(text.slice(0, 60))}`);
      }
      parentPort!.postMessage({
        type: streaming ? 'partial' : 'result',
        taskId: msg.taskId,
        text,
      });
    } catch (e: any) {
      parentPort!.postMessage({
        type: 'error',
        taskId: msg.taskId,
        message: `Transcription failed: ${e.message}`,
      });
    }
  }
});
