// The upload JPEG made once per screenshot (electron/services/screen/preparedJpeg.ts).
// Ported from upstream 3eef9657 / bf2a95ef.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/services/screen/preparedJpeg.js');
const m = await import(pathToFileURL(modPath).href);
const sharp = createRequire(import.meta.url)('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prepared-jpeg-'));
const spec = { edge: 64, quality: 80 };

async function writePng(name, width, height) {
  const file = path.join(tmp, name);
  await sharp({ create: { width, height, channels: 3, background: { r: 20, g: 120, b: 200 } } }).png().toFile(file);
  return file;
}

beforeEach(() => m.__resetPreparedJpegForTests());

test('the same file and size is encoded once; concurrent asks share the job', async () => {
  const file = await writePng('a.png', 200, 100);
  let calls = 0;
  const encode = async () => { calls++; return Buffer.from('jpeg'); };
  const [x, y] = await Promise.all([m.preparedJpeg(file, spec, encode), m.preparedJpeg(file, spec, encode)]);
  assert.equal(calls, 1);
  assert.equal(x, y);
  await m.preparedJpeg(file, { edge: 32, quality: 80 }, encode);
  assert.equal(calls, 2, 'another size is its own entry');
});

test('a failure is not cached', async () => {
  const file = await writePng('b.png', 50, 50);
  let calls = 0;
  const failing = async () => { calls++; throw new Error('boom'); };
  await assert.rejects(m.preparedJpeg(file, spec, failing));
  await assert.rejects(m.preparedJpeg(file, spec, failing));
  assert.equal(calls, 2);
});

test('a rewritten file is re-encoded (size/mtime in the key)', async () => {
  const file = await writePng('c.png', 80, 40);
  let calls = 0;
  const encode = async () => { calls++; return Buffer.from(String(calls)); };
  await m.preparedJpeg(file, spec, encode);
  await new Promise((r) => setTimeout(r, 20));
  await sharp({ create: { width: 120, height: 60, channels: 3, background: '#000' } }).png().toFile(file + '.tmp');
  fs.renameSync(file + '.tmp', file);
  await m.preparedJpeg(file, spec, encode);
  assert.equal(calls, 2);
});

test('prewarm makes a real, downscaled JPEG that the send then reuses', async () => {
  const file = await writePng('d.png', 400, 200);
  m.prewarmPreparedJpeg(file, [spec]);
  let calls = 0;
  const buf = await m.preparedJpeg(file, spec, async () => { calls++; return Buffer.from('x'); });
  assert.equal(calls, 0, 'the send reused the prewarmed JPEG');
  const meta = await sharp(buf).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 32);
});

test('a missing file rejects instead of throwing synchronously', async () => {
  await assert.rejects(m.preparedJpeg(path.join(tmp, 'nope.png'), spec));
  assert.doesNotThrow(() => m.prewarmPreparedJpeg(path.join(tmp, 'nope.png')));
});
