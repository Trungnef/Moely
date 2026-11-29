// Ported from upstream #777 (fea57cfa): keep an interviewer's question about
// the user's side heard as theirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modPath = path.resolve(__dirname, '../../../dist-electron/electron/llm/heardQuestion.js');
const hq = await import(pathToFileURL(modPath).href);
const { isEchoOfOtherPartyQuestion, otherPartyLinesBefore, userAskedOwnQuestionLast, heardQuestionAnswerSide, buildCurrentTurnBlock } = hq;

test('the candidate saying the question back while thinking is an echo', () => {
  assert.equal(isEchoOfOtherPartyQuestion('like how long is your sprint we our our our sprint', 'you guys follow that like like how long is your sprint typically'), true);
  assert.equal(isEchoOfOtherPartyQuestion('Like, how long is our sprint? We... our sprint', 'how long is your sprint typically?'), true);
  assert.equal(isEchoOfOtherPartyQuestion('how long are your sprints? um', 'how long is your sprint typically?'), true);
  assert.equal(isEchoOfOtherPartyQuestion("What's your timeline?", "And what's your timeline?"), true);
});

test('a question of the user\'s own is not an echo, even when it opens the same way', () => {
  assert.equal(isEchoOfOtherPartyQuestion('how long is the notice period on your side?', 'how long is your sprint typically?'), false);
  assert.equal(isEchoOfOtherPartyQuestion('do you have any notes on the scorecard weights?', 'Do you have any questions for me?'), false);
  assert.equal(isEchoOfOtherPartyQuestion('what is the biggest risk in the migration plan?', 'what is the biggest challenge you faced?'), false);
  assert.equal(isEchoOfOtherPartyQuestion('', 'how long is your sprint typically?'), false);
  assert.equal(isEchoOfOtherPartyQuestion('sprint?', 'how long is your sprint typically?'), false);
});

test('otherPartyLinesBefore looks past a short "take your time"', () => {
  const turns = [
    { role: 'interviewer', text: 'how long is your sprint typically?' },
    { role: 'interviewer', text: 'take your time' },
    { role: 'user', text: 'Like, how long is our sprint? We... our sprint' },
  ];
  const lines = otherPartyLinesBefore(turns, 2);
  assert.equal(isEchoOfOtherPartyQuestion(turns[2].text, lines), true);
  assert.equal(userAskedOwnQuestionLast(turns), false);
});

test('userAskedOwnQuestionLast: own question yes, clarification / statement / interviewer-last no', () => {
  const iv = { role: 'interviewer', text: 'Tell me about your last project.' };
  assert.equal(userAskedOwnQuestionLast([iv, { role: 'user', text: 'How many people are on the team I would join?' }]), true);
  assert.equal(userAskedOwnQuestionLast([iv, { role: 'user', text: 'Sorry, what do you mean by that?' }]), false);
  assert.equal(userAskedOwnQuestionLast([iv, { role: 'user', text: 'Sure, I built a payments service.' }]), false);
  assert.equal(userAskedOwnQuestionLast([{ role: 'user', text: 'How many people are on the team?' }, iv]), false);
});

test('answer-side note only for a question put to the user; grounded wording when a profile is present', () => {
  assert.equal(heardQuestionAnswerSide('What port does HTTPS use?', false), '');
  assert.match(heardQuestionAnswerSide('how long is your sprint typically?', false), /nothing above describes that side/);
  assert.match(heardQuestionAnswerSide('how long is your sprint typically?', true), /Where something above states it, use it/);
});

test('buildCurrentTurnBlock: question, perspective, side note; coding skips the side note', () => {
  const block = buildCurrentTurnBlock({ question: 'how long is your   sprint typically?', grounded: true });
  assert.match(block, /^<current_turn>\nhow long is your sprint typically\?\n/);
  assert.match(block, /"you" and "your" mean the user you are answering for/);
  assert.match(block, /do not ask about the speaker's side/);
  assert.match(block, /<\/current_turn>$/);
  const coding = buildCurrentTurnBlock({ question: 'Can you write a function to reverse your linked list?', grounded: false, coding: true });
  assert.doesNotMatch(coding, /own side/);
  assert.equal(buildCurrentTurnBlock({ question: '  ', grounded: false }), '');
});

// Ported from upstream 91efbc64: a heard question about the user's own life is theirs to answer.
test('personal-life note in General / Sales / Team Meet only, and it replaces the answer-side note', () => {
  const { personalLifeNotice, PERSONAL_LIFE_NOTICE } = hq;
  assert.equal(personalLifeNotice('did you catch the game last night?', 'general'), PERSONAL_LIFE_NOTICE);
  assert.equal(personalLifeNotice('how was your weekend?', 'team-meet'), PERSONAL_LIFE_NOTICE);
  assert.equal(personalLifeNotice('did you catch the game last night?', 'technical-interview'), '');
  assert.equal(personalLifeNotice('did you run the migration on staging?', 'general'), '');
  const block = buildCurrentTurnBlock({ question: 'how was your weekend?', grounded: false, modeType: 'general' });
  assert.match(block, /own life/);
  assert.doesNotMatch(block, /own side/);
  const job = buildCurrentTurnBlock({ question: 'what is your biggest weakness?', grounded: true, modeType: 'looking-for-work' });
  assert.doesNotMatch(job, /own life/);
  assert.match(job, /own side/);
});

// Ported from upstream b929c3e0: name who spoke per mode.
test('heard-question note names the speaker and the user per mode; General stays neutral', () => {
  const { heardQuestionPerspective, HEARD_QUESTION_PERSPECTIVE } = hq;
  assert.equal(heardQuestionPerspective('general'), HEARD_QUESTION_PERSPECTIVE);
  assert.equal(heardQuestionPerspective(null), HEARD_QUESTION_PERSPECTIVE);
  assert.match(heardQuestionPerspective('recruiting'), /Said aloud by the candidate, not by the user/);
  assert.match(heardQuestionPerspective('recruiting'), /"you" and "your" mean the recruiter/);
  assert.match(heardQuestionPerspective('technical-interview'), /mean the interviewer; "you" and "your" mean the candidate/);
  const block = buildCurrentTurnBlock({ question: 'What is the team size?', grounded: false, modeType: 'recruiting' });
  assert.match(block, /Said aloud by the candidate/);
});
