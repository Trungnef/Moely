// Settings › General › Answer length (electron/llm/answerLength.ts).
// Ported from upstream b2f1fe3a / 98b827c0 / d0705813 / 26b5736d.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/answerLength.js');
const m = await import(pathToFileURL(modPath).href);

// `mode: null` keeps the tests away from ModesManager / the database.
const none = { mode: null };

test('Smart adds nothing: every prompt stays as it was', () => {
  assert.equal(m.renderAnswerLengthDirective({ question: 'Why do you want this role?', answerLength: 'smart', ...none }), '');
  assert.equal(m.withAnswerLengthDirective('MSG', { question: 'Why?', answerLength: 'smart', ...none }), 'MSG');
  assert.equal(m.renderRefinementLengthDirective('rephrase', 'smart'), '');
});

test('no provider, a broken provider, or an unknown value reads as Smart', () => {
  m.registerAnswerLengthProvider(null);
  assert.equal(m.getRegisteredAnswerLength(), 'smart');
  m.registerAnswerLengthProvider(() => 'longer');
  assert.equal(m.getRegisteredAnswerLength(), 'longer');
  m.registerAnswerLengthProvider(() => 'huge');
  assert.equal(m.getRegisteredAnswerLength(), 'smart');
  m.registerAnswerLengthProvider(() => { throw new Error('boom'); });
  assert.equal(m.getRegisteredAnswerLength(), 'smart');
  m.registerAnswerLengthProvider(null);
});

test('Shorter and Longer move the band the question picks', () => {
  assert.match(m.renderAnswerLengthDirective({ question: 'Why do you want to work here?', answerLength: 'shorter', ...none }), /15 to 35 words/);
  assert.match(m.renderAnswerLengthDirective({ question: 'Is Python interpreted?', answerLength: 'longer', ...none }), /40 to 60 words/);
  assert.match(m.renderAnswerLengthDirective({ question: 'Why do you want to work here?', answerLength: 'longer', ...none }), /90 to 140 words/);
  assert.match(m.renderAnswerLengthDirective({ question: 'How would you approach scaling a team?', answerLength: 'longer', ...none }), /140 to 200 words/);
  assert.match(m.renderAnswerLengthDirective({ question: 'Compare REST and GraphQL', answerLength: 'longer', ...none }), /at most 200 words/);
  assert.match(m.renderAnswerLengthDirective({ question: 'Compare REST and GraphQL', answerLength: 'shorter', ...none }), /at most 70 words/);
});

test('the line says it replaces the prompt sentence counts', () => {
  assert.match(m.renderAnswerLengthDirective({ question: 'Why this role?', answerLength: 'longer', ...none }), /replaces every shorter length target/);
  assert.match(m.renderAnswerLengthDirective({ question: 'Why this role?', answerLength: 'shorter', ...none }), /replaces every longer length target/);
});

test('typed chat drops the spoken wording', () => {
  assert.doesNotMatch(m.renderAnswerLengthDirective({ question: 'Why this role?', answerLength: 'longer', spoken: false, ...none }), /spoken/);
});

test('never adds a length where the app has none, or over the user\'s own', () => {
  const cases = [
    ['Write a function to reverse a linked list', 'code_request'],
    ['Explain in detail how Kafka works', 'detail_request'],
    ['Walk me through it step by step', 'detail_request'],
    ['Tell me about a time you failed', 'story'],
    ['Summarize the meeting so far', 'summary_or_draft'],
    ['Draft an email to the recruiter', 'summary_or_draft'],
    ['Answer in one sentence: what is CAP?', 'question_sets_length'],
  ];
  for (const [question, why] of cases) {
    assert.equal(m.answerLengthExemption({ question, ...none }), why, question);
    assert.equal(m.renderAnswerLengthDirective({ question, answerLength: 'shorter', ...none }), '', question);
    assert.equal(m.renderAnswerLengthDirective({ question, answerLength: 'longer', ...none }), '', question);
  }
  assert.equal(m.answerLengthExemption({ question: 'two sum', intent: 'coding', ...none }), 'coding');
  assert.equal(m.answerLengthExemption({ question: 'Give me an example', intent: 'behavioral', ...none }), 'story');
  assert.equal(m.answerLengthExemption({ question: 'What did you do as program manager?', ...none }), '');
});

test('the active mode: Lecture and a custom prompt that sets the length win', () => {
  const q = 'Why this role?';
  assert.equal(m.answerLengthExemption({ question: q, mode: { templateType: 'lecture', customContext: '' } }), 'lecture_mode');
  assert.equal(m.answerLengthExemption({ question: q, mode: { templateType: 'general', customContext: 'Keep answers under 40 words.' } }), 'mode_prompt_sets_length');
  assert.equal(m.answerLengthExemption({ question: q, mode: { templateType: 'general', customContext: 'Be concise.' } }), 'mode_prompt_sets_length');
  assert.equal(m.answerLengthExemption({ question: q, mode: { templateType: 'general', customContext: 'I am a backend engineer with 5 years at Acme.' } }), '');
  assert.equal(m.activeModeSetsLength({ customContext: 'Answer in 2-3 sentences.' }), true);
  assert.equal(m.activeModeSetsLength(null), false);
});

test('refinements that change the length themselves get no line', () => {
  for (const r of ['expand', 'shorten', 'add_example', 'simplify', 'make it shorter']) {
    assert.equal(m.renderRefinementLengthDirective(r, 'shorter'), '', r);
    assert.equal(m.renderRefinementLengthDirective(r, 'longer'), '', r);
  }
});
