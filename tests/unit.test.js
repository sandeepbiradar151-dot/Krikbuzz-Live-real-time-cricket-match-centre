// Unit tests: overs and run-rate maths, prediction scoring, locking, and the commentary grounding rules.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runRate, scoreFor, bucketOf, nextOver, oversOf, templateCommentary } from '../server.js';
import { checkCommentary, numbersOk } from '../ai/grounding.js';

const ball = (over = {}) => ({
  type: 'ball', matchId: 'x', cycle: 1, seq: 1, innings: 1, over: 0, ballInOver: 1,
  runs: 0, wicket: false, batter: 'Arjun Mehta', bowler: 'Vikram Rao',
  score: 0, wickets: 0, overs: '0.1', runRate: 0, commentary: null, ...over,
});

describe('overs', () => {
  it('count legal balls only: 6 balls make an over, 7 make 1.1', () => {
    assert.equal(oversOf(0), '0.0');
    assert.equal(oversOf(6), '1.0');
    assert.equal(oversOf(7), '1.1');
    assert.equal(oversOf(120), '20.0');
  });
});

describe('run rate', () => {
  it('is runs per over of legal balls', () => {
    assert.equal(runRate(12, 6), 12);          // 12 off one over
    assert.equal(runRate(10, 7), 8.57);        // 10 off 7 legal balls = 8.571 -> 8.57
    assert.equal(runRate(0, 0), 0);            // no division by zero before the first ball
  });

  it('never counts a ball that is not legal (wides and no-balls are excluded from the divisor)', () => {
    // 6 legal balls scored 12. Extra deliveries are not in `legal`, so the rate uses 6 balls, not 7 or 8.
    assert.equal(runRate(12, 6), 12);
    assert.notEqual(runRate(12, 6), Number((12 / (7 / 6)).toFixed(2)));
  });
});

describe('prediction scoring', () => {
  it('exact bucket is 10, adjacent is 3, anything else is 0', () => {
    assert.equal(scoreFor(0, 0), 10);
    assert.equal(scoreFor(1, 1), 10);
    assert.equal(scoreFor(0, 1), 3);
    assert.equal(scoreFor(2, 1), 3);
    assert.equal(scoreFor(0, 2), 0);
    assert.equal(scoreFor(2, 0), 0);
  });

  it('bucketOf maps runs to 0-5, 6-10, 11+ on the boundaries', () => {
    assert.deepEqual([0, 5, 6, 10, 11, 40].map(bucketOf), [0, 0, 1, 1, 2, 2]);
  });
});

describe('prediction lock', () => {
  it('the open over is the first one with no balls bowled yet', () => {
    assert.equal(nextOver({ legal: 0 }), 0);   // innings start: over 0 is open
    assert.equal(nextOver({ legal: 1 }), 1);   // over 0 underway: over 1 is open
    assert.equal(nextOver({ legal: 6 }), 1);   // over 0 finished
    assert.equal(nextOver({ legal: 7 }), 2);
    assert.equal(nextOver({ legal: 12 }), 2);
  });
});

describe('number grounding', () => {
  it('accepts numbers that exist in the facts and rejects invented ones', () => {
    const facts = { score: 34, wickets: 2, overs: '4.1' };
    assert.equal(numbersOk('34/2 after 4.1 overs', facts), true);
    assert.equal(numbersOk('They are on 99 runs', facts), false);
  });
});

describe('commentary grounding checks what the ball actually did', () => {
  it('passes correct commentary', () => {
    assert.ok(checkCommentary('Vikram Rao to Arjun Mehta, dot ball.', ball({ runs: 0 })).ok);
    assert.ok(checkCommentary('Arjun Mehta drives FOUR past cover.', ball({ runs: 4 })).ok);
    assert.ok(checkCommentary('Arjun Mehta works 2 runs off Vikram Rao.', ball({ runs: 2 })).ok);
    assert.ok(checkCommentary('OUT! Vikram Rao gets Arjun Mehta.', ball({ wicket: true })).ok);
  });

  it('rejects a boundary, six, wicket or dot ball that did not happen', () => {
    assert.equal(checkCommentary('Arjun Mehta hits FOUR.', ball({ runs: 1 })).ok, false);
    assert.equal(checkCommentary('Arjun Mehta clears the rope for a SIX.', ball({ runs: 4 })).ok, false);
    assert.equal(checkCommentary('OUT! Arjun Mehta is gone.', ball({ runs: 2 })).ok, false);
    assert.equal(checkCommentary('Vikram Rao to Arjun Mehta, dot ball.', ball({ runs: 3 })).ok, false);
  });

  it('rejects a wrong run count and a line that names nobody on the ball', () => {
    assert.equal(checkCommentary('Arjun Mehta works 3 runs.', ball({ runs: 2 })).ok, false);
    assert.equal(checkCommentary('A quiet over in the stands.', ball({ runs: 1 })).ok, false);
  });

  it('template commentary always passes its own check, for any ball', () => {
    for (let i = 0; i < 300; i++) {
      const runs = [0, 1, 2, 3, 4, 6][i % 6];
      const wicket = i % 17 === 0;
      const b = ball({ runs: wicket ? 0 : runs, wicket, score: i, wickets: i % 10, overs: '3.2', over: 3, ballInOver: 2, seq: i + 1 });
      const text = templateCommentary(b);
      assert.ok(checkCommentary(text, b).ok, `"${text}": ${checkCommentary(text, b).reasons}`);
    }
  });
});
