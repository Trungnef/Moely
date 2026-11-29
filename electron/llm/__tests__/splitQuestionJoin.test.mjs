// Ported from upstream #773 (c940de98 + e885d7c0): rejoin a question the STT
// provider split mid-sentence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/splitQuestionJoin.js');
const cleanerPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/transcriptCleaner.js');
const { endsMidSentence, joinSplitQuestion, latestInterviewerQuestion, mergeMidSentenceSplits } = await import(pathToFileURL(modPath).href);
const { prepareTranscriptForWhatToAnswer } = await import(pathToFileURL(cleanerPath).href);

const T0 = 1_700_000_000_000;
const iv = (text, t) => ({ role: 'interviewer', text, timestamp: T0 + t });
const me = (text, t) => ({ role: 'user', text, timestamp: T0 + t });

test('endsMidSentence: question openers, articles, conjunctions and trailing pauses', () => {
  assert.equal(endsMidSentence('So given that, what would be a pseudo code? Can you'), true);
  assert.equal(endsMidSentence('Walk me through the'), true);
  assert.equal(endsMidSentence('Can you...'), true);
  assert.equal(endsMidSentence('Could you tell me about your…'), true);
  assert.equal(endsMidSentence('the trade-off between consistency and'), true);
});

test('endsMidSentence: finished sentences and "how are you" stay whole', () => {
  assert.equal(endsMidSentence('What would be a pseudo code?'), false);
  assert.equal(endsMidSentence('hey how are you'), false);
  assert.equal(endsMidSentence('is he'), false);
  assert.equal(endsMidSentence('Tell me about your last project.'), false);
  assert.equal(endsMidSentence('Can you hear me'), false);
  assert.equal(endsMidSentence(''), false);
});

test('joinSplitQuestion rejoins the split ask within 8 s', () => {
  const turns = [
    me('Sure, I used a hash map there.', 0),
    iv('So given that, what would be a pseudo code? Can you', 3_000),
    iv('think of?', 4_500),
  ];
  const r = joinSplitQuestion(turns, 2);
  assert.equal(r.text, 'So given that, what would be a pseudo code? Can you think of?');
  assert.equal(r.firstIdx, 1);
  assert.equal(latestInterviewerQuestion(turns), r.text);
});

test('joinSplitQuestion: a "..." pause still joins; gap over 8 s does not', () => {
  assert.equal(joinSplitQuestion([iv('Can you...', 0), iv('think of an edge case?', 2_000)], 1).text,
    'Can you... think of an edge case?');
  assert.equal(joinSplitQuestion([iv('Can you', 0), iv('think of an edge case?', 9_000)], 1).text,
    'think of an edge case?');
});

test('joinSplitQuestion: a greeting is not glued to the ask after it', () => {
  const turns = [iv('hey how are you', 0), iv('tell me about your last project', 2_000)];
  assert.equal(joinSplitQuestion(turns, 1).text, 'tell me about your last project');
});

test('joinSplitQuestion stops at a user turn', () => {
  const turns = [iv('Can you', 0), me('yes', 500), iv('think of?', 1_000)];
  assert.equal(joinSplitQuestion(turns, 2).text, 'think of?');
});

test('mergeMidSentenceSplits merges only the split, keeps the completing timestamp', () => {
  const turns = [
    iv('Tell me about yourself.', 0),
    me('I am a backend engineer working on payments.', 2_000),
    iv('And what is the hardest bug you fixed in your', 9_000),
    iv('payments service?', 10_000),
  ];
  const merged = mergeMidSentenceSplits(turns);
  assert.equal(merged.length, 3);
  assert.equal(merged[2].text, 'And what is the hardest bug you fixed in your payments service?');
  assert.equal(merged[2].timestamp, T0 + 10_000);
  assert.equal(turns.length, 4, 'input not mutated');
});

test('prepareTranscriptForWhatToAnswer shows the rejoined sentence on one line', () => {
  const out = prepareTranscriptForWhatToAnswer([
    iv('So given that, what would be a pseudo code? Can you', 0),
    iv('think of?', 1_500),
  ]);
  const lines = out.split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[INTERVIEWER\]: .*pseudo code\? can you think of\?$/);
});
