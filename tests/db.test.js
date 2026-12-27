import 'dotenv/config'; // load .env before reading DATABASE_URL
// Postgres tests. They run only when DATABASE_URL is set, e.g. `set DATABASE_URL=...` on Windows.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createPgStore } from '../db/postgres.js';

const DB = process.env.DATABASE_URL;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const skip = DB ? false : 'set DATABASE_URL to run Postgres tests';
const sleep = ms => new Promise(r => setTimeout(r, ms));

describe('postgres store round-trip', { skip }, () => {
  it('persists users, balls, commentary, predictions, scores and chat', async () => {
    const store = await createPgStore(DB);
    const matchId = `pg-${randomUUID().slice(0, 8)}`;
    const user = { id: randomUUID(), email: `${matchId}@test.dev`, name: 'Db Fan', role: 'fan', salt: 'aa', hash: 'bb' };
    const ball = { type: 'ball', matchId, cycle: 1, seq: 1, innings: 1, over: 0, ballInOver: 1, runs: 4, wicket: false,
      batter: 'Arjun Mehta', bowler: 'Vikram Rao', score: 4, wickets: 0, overs: '0.1', runRate: 24, commentary: null };
    const msg = { id: randomUUID(), userId: user.id, name: user.name, text: 'hello', ts: Date.now() };

    store.saveUser(user);
    store.saveBall(ball);
    store.saveCommentary(matchId, 1, 'FOUR! Arjun Mehta finds the boundary.');
    store.savePrediction(matchId, 1, 1, 0, user.id, 0);
    store.saveScore(matchId, user.id, 10);
    store.saveChat(matchId, msg);
    await store.flush();

    const s = await store.loadAll();
    assert.ok(s.users.some(u => u.id === user.id && u.email === user.email));
    const saved = s.balls.find(b => b.matchId === matchId);
    assert.equal(saved.seq, 1);
    assert.equal(saved.commentary, 'FOUR! Arjun Mehta finds the boundary.');
    assert.ok(s.predictions.some(p => p.match_id === matchId && p.bucket === 0));
    assert.ok(s.scores.some(r => r.match_id === matchId && r.points === 10));
    assert.ok(s.chat.some(c => c.matchId === matchId && c.text === 'hello' && c.ts === msg.ts));
    await store.close();
  });
});

describe('restart keeps the live match', { skip, timeout: 120_000 }, () => {
  const boot = port => spawn(process.execPath, ['server.js'], {
    cwd: ROOT, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), DATABASE_URL: DB, GROQ_API_KEY: '' },
  });
  const waitHealthy = async base => {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/api/health')).ok) return; } catch {}
      await sleep(200);
    }
    throw new Error('server did not start');
  };
  const balls = async base => (await (await fetch(base + '/api/matches/demo/balls?since=0')).json()).balls;
  const poll = async (fn, ms = 15_000) => {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > ms) throw new Error('timed out');
      await sleep(250);
    }
  };

  it('after SIGTERM and a restart, history is unchanged and the feed continues from the next seq', async () => {
    const port = 3917, base = `http://127.0.0.1:${port}`;

    const first = boot(port);
    await waitHealthy(base);
    const before = await poll(async () => { const b = await balls(base); return b.length >= 3 && b; });
    const exited1 = new Promise(r => first.once('exit', r));
    first.kill('SIGTERM');
    await exited1;

    const second = boot(port);
    await waitHealthy(base);
    const restored = await balls(base);
    for (let i = 0; i < before.length; i++) {
      assert.deepEqual(restored[i], before[i], `ball seq ${before[i].seq} changed across restart`);
    }
    const last = restored.at(-1);
    const next = await poll(async () => {
      const b = await balls(base);
      return b.length > restored.length && b.at(-1);
    });
    assert.equal(next.seq, last.seq + 1, 'seq continues without a gap');
    if (next.innings === last.innings) assert.equal(next.score, last.score + next.runs, 'score continues from the restored total');
    second.kill('SIGTERM');
  });
});
