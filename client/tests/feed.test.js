import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMessage, initialFeed } from '../src/lib/feed.js';
import { legalOf, nextOverOf, scoreFor } from '../src/lib/cricket.js';

const ball = (seq, extra = {}) => ({ type: 'ball', seq, innings: 1, over: 0, ballInOver: seq, runs: 1, ...extra });
const run = msgs => msgs.reduce(applyMessage, initialFeed);

test('balls are keyed by seq and a replayed duplicate is ignored', () => {
  const s = run([ball(1), ball(2), ball(1), ball(3)]);
  assert.deepEqual(Object.keys(s.bySeq).map(Number), [1, 2, 3]);
  assert.equal(s.lastSeq, 3);
});

test('commentary never moves lastSeq, so a reconnect resumes from the last BALL', () => {
  const s = run([ball(1), ball(2), { type: 'commentary', seq: 2, text: 'Single to cover.' }]);
  assert.equal(s.lastSeq, 2);
  assert.equal(s.bySeq[2].commentary, 'Single to cover.');
});

test('commentary attaches only to an existing ball and ignores unknown seqs', () => {
  const before = run([ball(1)]);
  const after = applyMessage(before, { type: 'commentary', seq: 99, text: 'orphan' });
  assert.equal(after, before);
});

test('other event types leave the feed state untouched', () => {
  const before = run([ball(1)]);
  assert.equal(applyMessage(before, { type: 'chat', message: {} }), before);
  assert.equal(applyMessage(before, { type: 'over_scored', runs: 4 }), before);
});

test('overs count legal balls and the next over is the first one not yet started', () => {
  assert.equal(legalOf('0.0'), 0);
  assert.equal(legalOf('3.4'), 22);
  assert.equal(nextOverOf(0), 0);
  assert.equal(nextOverOf(1), 1);
  assert.equal(nextOverOf(6), 1);
  assert.equal(nextOverOf(7), 2);
});

test('scoring is 10 for the exact bucket, 3 for adjacent, 0 otherwise', () => {
  assert.equal(scoreFor(1, 1), 10);
  assert.equal(scoreFor(0, 1), 3);
  assert.equal(scoreFor(2, 0), 0);
});
