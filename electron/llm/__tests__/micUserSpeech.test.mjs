// The mic channel in a live interview: echo of the interviewer (no headphones) is
// dropped, the user's own reply is kept even when it reuses the question's words,
// and a question the interviewer asks while the user is talking is answered once
// they pause — not lost. Drives the built IntelligenceEngine with real timers and
// a stubbed answer path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const Module = require('module');
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { app: { getPath: () => root, isPackaged: false, getAppPath: () => root }, ipcMain: {}, BrowserWindow: class {} };
  return origLoad.call(this, req, ...rest);
};
const { IntelligenceEngine } = require(path.join(root, 'dist-electron/electron/IntelligenceEngine.js'));
const { SessionTracker } = require(path.join(root, 'dist-electron/electron/SessionTracker.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const llm = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : () => undefined) });

function harness() {
  const session = new SessionTracker();
  const eng = new IntelligenceEngine(llm, session);
  const fired = [];
  eng.runWhatShouldISay = async (q) => { fired.push(String(q)); return 'x'; };
  const userLines = () => session.getFullTranscript().filter(s => s.speaker === 'user').map(s => s.text);
  return { eng, fired, userLines };
}

/** Word-by-word interims (~fast speech), then a final with speechFinal. */
async function speak(eng, speaker, text, msPerWord = 250) {
  const words = text.split(' ');
  for (let i = 1; i <= words.length; i++) {
    await sleep(msPerWord);
    if (i < words.length) eng.handleTranscript({ speaker, text: words.slice(0, i).join(' '), final: false, timestamp: Date.now(), confidence: 0.9 });
  }
  eng.handleTranscript({ speaker, text, final: true, timestamp: Date.now(), confidence: 0.92, speechFinal: true });
}

const QUESTION = 'What is the main research question of your plan?';

test('echo of the interviewer on the mic is not kept as the user', { timeout: 20_000 }, async () => {
  const { eng, fired, userLines } = harness();
  await Promise.all([speak(eng, 'interviewer', QUESTION), (async () => { await sleep(250); await speak(eng, 'user', QUESTION); })()]);
  await sleep(3_000);
  eng.reset();
  assert.deepEqual(userLines(), []);
  assert.equal(fired.length, 1, 'the question is still auto-answered');
});

test('the user\'s reply that reuses the question\'s words is kept', { timeout: 20_000 }, async () => {
  const { eng, userLines } = harness();
  await speak(eng, 'interviewer', QUESTION);
  await sleep(1_500);
  await speak(eng, 'user', 'The main research question of my plan is about small controllers.');
  await sleep(500);
  eng.reset();
  assert.equal(userLines().length, 1);
});

test('a question asked while the user is talking is answered once they pause', { timeout: 30_000 }, async () => {
  const { eng, fired } = harness();
  await Promise.all([
    speak(eng, 'user', 'I think the controller is the most important part of the plan and I will test it carefully', 220),
    (async () => { await sleep(1_200); await speak(eng, 'interviewer', 'Sorry, which datasets exactly?'); })(),
  ]);
  assert.equal(fired.length, 0, 'held back while the user is still talking');
  await sleep(3_500);
  eng.reset();
  assert.equal(fired.length, 1);
  assert.match(fired[0], /which datasets/);
});

test('a held-back question is dropped when the user keeps talking (they answered it)', { timeout: 40_000 }, async () => {
  const { eng, fired } = harness();
  await Promise.all([
    speak(eng, 'user', 'Well the datasets are ContractNLI and HotpotQA and I chose them because they test different failure modes and for ContractNLI I use document disjoint splits with macro F1 and for HotpotQA the distractor setting with answer F1 and I also count the total latency of every option including retrieval routing and generation so the comparison stays fair across all the budget settings I plan to test', 220),
    (async () => { await sleep(800); await speak(eng, 'interviewer', 'Which datasets?'); })(),
  ]);
  await sleep(3_000);
  eng.reset();
  assert.equal(fired.length, 0);
});
