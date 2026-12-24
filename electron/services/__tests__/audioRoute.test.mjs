// Automatic audio devices: which mic to open, what the UI is told, and when the
// interviewer capture moves to the device the meeting is really playing on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const { pickAutoMic, autoMicKey, describeRoute } = require(path.join(root, 'dist-electron/electron/audio/audioRoute.js'));
const { OutputRouteMismatchDetector } = require(path.join(root, 'dist-electron/electron/audio/outputRouteMismatch.js'));

const speakers = { id: 'spk', name: 'Speakers (Realtek(R) Audio)', formFactor: 1, bluetooth: false };
const airpods = { id: 'pods', name: 'Headphones (AirPods Pro)', formFactor: 3, bluetooth: true };
const array = { id: 'arr', name: 'Microphone Array (Realtek(R) Audio)', formFactor: 4, bluetooth: false };
const virtualMic = { id: 'virt', name: 'Microphone (DeskIn(R) Virtual Audio Device)', formFactor: 4, bluetooth: false };
const podsMic = { id: 'podsmic', name: 'Headset (AirPods Pro)', formFactor: 5, bluetooth: true };
const usbMic = { id: 'usb', name: 'Headset Microphone (USB Audio)', formFactor: 5, bluetooth: false };
const route = (o = {}) => ({
  defaultOutputId: 'spk', defaultInputId: 'arr', outputs: [airpods, speakers], inputs: [virtualMic, array, podsMic], ...o,
});

test('the Windows default mic is used, except a Bluetooth headset mic when the laptop has its own', () => {
  assert.equal(pickAutoMic(route()), undefined);
  assert.equal(pickAutoMic(route({ defaultInputId: 'usb', inputs: [array, usbMic] })), undefined);
  assert.equal(pickAutoMic(route({ defaultInputId: 'podsmic' })), array.name);
  assert.equal(pickAutoMic(route({ defaultInputId: 'podsmic', inputs: [virtualMic, podsMic] })), undefined, 'never a virtual mic');
  assert.equal(pickAutoMic(route({ defaultInputId: '', inputs: [] })), undefined);
});

test('a changed default mic is noticed', () => {
  assert.notEqual(autoMicKey(route()), autoMicKey(route({ defaultInputId: 'usb', inputs: [array, usbMic] })));
});

test('the UI is told headphones or speakers, for the device actually captured', () => {
  const auto = { autoOutput: true, autoInput: true };
  assert.equal(describeRoute(route(), auto).kind, 'speakers');
  assert.equal(describeRoute(route({ defaultOutputId: 'pods' }), auto).kind, 'headphones');
  assert.equal(describeRoute(route(), { ...auto, outputId: 'pods' }).outputName, airpods.name);
  assert.equal(describeRoute(route(), { ...auto, outputId: 'gone' }).outputName, speakers.name);
  assert.equal(describeRoute(route({ defaultInputId: 'podsmic' }), auto).micName, array.name);
});

/** One observation a second; `playing` lists the devices with sound. Returns decisions with their second. */
function run(detector, state, seconds, playing) {
  const out = [];
  for (let i = 0; i < seconds; i++) {
    state.now += 1000;
    if (playing.includes(state.captured)) { state.quietSince = state.now; state.heard = true; }
    const d = detector.observe({
      nowMs: state.now, quietSinceMs: state.quietSince, heardSignal: state.heard, capturedId: state.captured,
      explicit: !!state.explicit, peaks: ['spk', 'pods', 'other'].map((id) => ({ id, peak: playing.includes(id) ? 0.3 : 0 })),
    });
    if (d.type === 'none') continue;
    out.push({ ...d, after: i + 1 });
    if (d.type === 'switch') Object.assign(state, { captured: d.deviceId, quietSince: state.now, heard: false });
  }
  return out;
}
const start = (o = {}) => ({ now: 1_000_000, quietSince: 1_000_000, heard: false, captured: 'spk', ...o });

test('a meeting playing on headphones that are not the default is followed within seconds', () => {
  const [d] = run(new OutputRouteMismatchDetector(), start(), 6, ['pods']);
  assert.equal(d.type, 'switch');
  assert.equal(d.deviceId, 'pods');
  assert.ok(d.after <= 4, `took ${d.after}s`);
});

test('a device picked in Settings is never overridden, only warned about once', () => {
  const s = start({ explicit: true });
  const out = run(new OutputRouteMismatchDetector(), s, 60, ['pods']);
  assert.deepEqual(out.map((d) => d.type), ['warn']);
  assert.equal(s.captured, 'spk');
});

test('silence, and a short sound elsewhere while the user answers, move nothing', () => {
  const det = new OutputRouteMismatchDetector();
  const s = start();
  run(det, s, 5, ['spk']);
  assert.deepEqual(run(det, s, 60, []), []);
  assert.deepEqual(run(det, s, 2, ['pods']), []);
  run(det, s, 5, ['spk']);
  assert.deepEqual(run(det, s, 10, ['pods']), [], 'the interviewer was just heard on the speakers');
});

test('headphones picked inside the meeting app mid-call are followed; a wrong move is undone fast', () => {
  const det = new OutputRouteMismatchDetector();
  const s = start();
  run(det, s, 5, ['spk']);
  const [away] = run(det, s, 20, ['pods']);
  assert.equal(away.deviceId, 'pods');
  assert.ok(away.after <= 16, `took ${away.after}s`);
  const [back] = run(det, s, 10, ['spk']);
  assert.equal(back.deviceId, 'spk');
  assert.ok(back.after <= 4, `took ${back.after}s`);
});
