// Contract tests: every HTTP endpoint and the WebSocket replay, run against the real app on a random port.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

process.env.ADMIN_EMAILS = 'admin@krik.test';
process.env.GROQ_API_KEY = '';   // keep AI on deterministic fallbacks
process.env.DATABASE_URL = '';   // in-memory store
const { server, step, createMatch, bucketOf, scoreFor } = await import('../server.js');

let base, adminToken;
const call = async (method, path, { body, token } = {}) => {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
let counter = 0;
const newFan = async (name = 'Fan') => {
  const r = await call('POST', '/api/auth/signup', { body: { email: `fan${++counter}@test.dev`, password: 'password123', name } });
  return { token: r.body.token, user: r.body.user };
};
const waitFor = async (pred, ms = 2000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 10));
  }
};

before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = (await call('POST', '/api/auth/signup', { body: { email: 'admin@krik.test', password: 'password123', name: 'Admin' } })).body.token;
});
after(() => { server.closeAllConnections(); server.close(); });

describe('health and auth', () => {
  it('GET /api/health returns ok', async () => {
    const r = await call('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { status: 'ok' });
  });

  it('signup returns 201, a token and a public user without secrets', async () => {
    const r = await call('POST', '/api/auth/signup', { body: { email: 'new@test.dev', password: 'password123', name: 'New' } });
    assert.equal(r.status, 201);
    assert.match(r.body.token, /^[0-9a-f]{64}$/);
    assert.equal(r.body.user.role, 'fan');
    assert.equal(r.body.user.email, 'new@test.dev');
    assert.equal('hash' in r.body.user, false);
    assert.equal('salt' in r.body.user, false);
  });

  it('signup rejects duplicates (409) and bad input (400)', async () => {
    assert.equal((await call('POST', '/api/auth/signup', { body: { email: 'new@test.dev', password: 'password123', name: 'X' } })).status, 409);
    assert.equal((await call('POST', '/api/auth/signup', { body: { email: 'short@test.dev', password: 'short', name: 'X' } })).status, 400);
    assert.equal((await call('POST', '/api/auth/signup', { body: { email: 'no-name@test.dev', password: 'password123', name: '  ' } })).status, 400);
  });

  it('login returns a token; wrong password is 401', async () => {
    const ok = await call('POST', '/api/auth/login', { body: { email: 'new@test.dev', password: 'password123' } });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
    const bad = await call('POST', '/api/auth/login', { body: { email: 'new@test.dev', password: 'wrong-password' } });
    assert.equal(bad.status, 401);
  });

  it('ADMIN_EMAILS grants the admin role at signup and login', async () => {
    const r = await call('POST', '/api/auth/login', { body: { email: 'admin@krik.test', password: 'password123' } });
    assert.equal(r.body.user.role, 'admin');
  });

  it('protected routes need a bearer token', async () => {
    const r = await call('POST', '/api/matches/demo/chat', { body: { text: 'hi' } });
    assert.equal(r.status, 401);
  });
});

describe('matches and feed', () => {
  before(() => { const m = createMatch('t-feed', 'Feed test'); for (let i = 0; i < 5; i++) step(m); });

  it('GET /api/matches lists matches with score and overs', async () => {
    const r = await call('GET', '/api/matches');
    const ids = r.body.matches.map(m => m.id);
    assert.ok(ids.includes('demo') && ids.includes('t-feed'));
    const m = r.body.matches.find(x => x.id === 't-feed');
    assert.match(m.overs, /^\d+\.\d$/);
  });

  it('GET balls?since=N returns exactly the balls after N, in seq order', async () => {
    const r = await call('GET', '/api/matches/t-feed/balls?since=2');
    assert.deepEqual(r.body.balls.map(b => b.seq), [3, 4, 5]);
    const all = await call('GET', '/api/matches/t-feed/balls');
    assert.deepEqual(all.body.balls.map(b => b.seq), [1, 2, 3, 4, 5]);
  });

  it('since past the end returns an empty list; unknown match is 404', async () => {
    assert.deepEqual((await call('GET', '/api/matches/t-feed/balls?since=99')).body.balls, []);
    assert.equal((await call('GET', '/api/matches/nope/balls')).status, 404);
  });
});

describe('simulate is admin-only', () => {
  before(() => createMatch('t-sim', 'Sim test'));

  it('401 without a token, 403 for a fan, 200 for an admin', async () => {
    assert.equal((await call('POST', '/api/matches/t-sim/simulate')).status, 401);
    const fan = await newFan();
    assert.equal((await call('POST', '/api/matches/t-sim/simulate', { token: fan.token })).status, 403);
    const ok = await call('POST', '/api/matches/t-sim/simulate', { token: adminToken });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.seq, 1);
  });
});

describe('predictions', () => {
  let m, fan, other;
  before(async () => {
    m = createMatch('t-pred', 'Prediction test');
    fan = await newFan('Predictor');
    other = await newFan('Other');
  });

  it('validates bucket, rejects non-open overs, and blocks duplicates', async () => {
    const bad = await call('POST', '/api/matches/t-pred/predictions', { token: fan.token, body: { innings: 1, over: 0, bucket: '12-20' } });
    assert.equal(bad.status, 400);
    const notOpen = await call('POST', '/api/matches/t-pred/predictions', { token: fan.token, body: { innings: 1, over: 3, bucket: '0-5' } });
    assert.equal(notOpen.status, 409);
    const first = await call('POST', '/api/matches/t-pred/predictions', { token: fan.token, body: { innings: 1, over: 0, bucket: '0-5' } });
    assert.equal(first.status, 201);
    const dup = await call('POST', '/api/matches/t-pred/predictions', { token: fan.token, body: { innings: 1, over: 0, bucket: '6-10' } });
    assert.equal(dup.status, 409);
  });

  it('locks the over once its first ball is bowled', async () => {
    step(m); // ball 1 of over 0
    const late = await call('POST', '/api/matches/t-pred/predictions', { token: other.token, body: { innings: 1, over: 0, bucket: '11+' } });
    assert.equal(late.status, 409);
    const next = await call('POST', '/api/matches/t-pred/predictions', { token: fan.token, body: { innings: 1, over: 1, bucket: '6-10' } });
    assert.equal(next.status, 201);
  });

  it('scores the over after ball 6 with 10 / 3 / 0 and updates the leaderboard', async () => {
    for (let i = 0; i < 5; i++) step(m);
    const balls = (await call('GET', '/api/matches/t-pred/balls')).body.balls.filter(b => b.over === 0);
    const runs = balls.reduce((s, b) => s + b.runs, 0);
    const expected = scoreFor(bucketOf(0) /* predicted 0-5 */, bucketOf(runs));
    const lb = (await call('GET', '/api/matches/t-pred/leaderboard')).body.leaderboard;
    const row = lb.find(r => r.userId === fan.user.id);
    assert.equal(row.points, expected, `over 0 scored ${runs} runs, so expected ${expected} points`);
    assert.equal(lb.find(r => r.userId === other.user.id), undefined, 'a rejected prediction scores nothing');
  });
});

describe('fan chat', () => {
  before(() => createMatch('t-chat', 'Chat test'));

  it('requires auth and non-empty text', async () => {
    assert.equal((await call('POST', '/api/matches/t-chat/chat', { body: { text: 'hi' } })).status, 401);
    const fan = await newFan();
    assert.equal((await call('POST', '/api/matches/t-chat/chat', { token: fan.token, body: { text: '   ' } })).status, 400);
  });

  it('blocks abusive messages with 422 and stores nothing', async () => {
    const fan = await newFan();
    const r = await call('POST', '/api/matches/t-chat/chat', { token: fan.token, body: { text: 'you are an idiot' } });
    assert.equal(r.status, 422);
    const log = (await call('GET', '/api/matches/t-chat/chat')).body.messages;
    assert.equal(log.some(m => m.text.includes('idiot')), false);
  });

  it('rate-limits to 5 messages per 10 seconds (429 on the 6th)', async () => {
    const fan = await newFan();
    for (let i = 1; i <= 5; i++) {
      const r = await call('POST', '/api/matches/t-chat/chat', { token: fan.token, body: { text: `hello ${i}` } });
      assert.equal(r.status, 201, `message ${i}`);
    }
    const r = await call('POST', '/api/matches/t-chat/chat', { token: fan.token, body: { text: 'one more' } });
    assert.equal(r.status, 429);
  });

  it('stores accepted messages and returns them in the history', async () => {
    const fan = await newFan('Chatty');
    await call('POST', '/api/matches/t-chat/chat', { token: fan.token, body: { text: 'what a finish' } });
    const log = (await call('GET', '/api/matches/t-chat/chat')).body.messages;
    assert.ok(log.some(m => m.text === 'what a finish' && m.name === 'Chatty'));
  });
});

describe('Ask the match (grounded Q&A)', () => {
  let m;
  before(() => { m = createMatch('t-ask', 'Ask test'); for (let i = 0; i < 12; i++) step(m); });

  it('requires auth', async () => {
    assert.equal((await call('POST', '/api/matches/t-ask/ask', { body: { question: 'score?' } })).status, 401);
  });

  it('refuses questions the stored data cannot answer', async () => {
    const fan = await newFan();
    for (const q of ['What is the weather in Mumbai?', 'Who is the top bowler by economy?', "What is the top batter's strike rate?"]) {
      const r = await call('POST', '/api/matches/t-ask/ask', { token: fan.token, body: { question: q } });
      assert.match(r.body.answer, /can't answer/, q);
    }
  });

  it('top scorer matches an independent sum over the stored balls', async () => {
    const fan = await newFan();
    const balls = (await call('GET', '/api/matches/t-ask/balls')).body.balls;
    const totals = {};
    for (const b of balls) totals[b.batter] = (totals[b.batter] || 0) + b.runs;
    const best = Math.max(...Object.values(totals));
    const r = await call('POST', '/api/matches/t-ask/ask', { token: fan.token, body: { question: 'who is the top scorer?' } });
    const named = Object.keys(totals).find(n => r.body.answer.startsWith(n));
    assert.ok(named, r.body.answer);
    assert.equal(totals[named], best);
    assert.ok(r.body.answer.includes(`${best} runs`));
  });

  it('reports the live score from the last stored ball', async () => {
    const fan = await newFan();
    const balls = (await call('GET', '/api/matches/t-ask/balls')).body.balls;
    const last = balls.at(-1);
    const r = await call('POST', '/api/matches/t-ask/ask', { token: fan.token, body: { question: "what's the score?" } });
    assert.ok(r.body.answer.includes(`${last.score}/${last.wickets}`), r.body.answer);
  });
});

describe('innings summary (G2)', () => {
  it('exposes three grounded highlights once the first innings ends', async () => {
    const m = createMatch('t-inn', 'Innings test');
    for (let i = 0; i < 400 && m.innings === 1; i++) step(m);
    assert.equal(m.innings, 2, 'first innings should have ended');
    const r = await call('GET', '/api/matches/t-inn/summary');
    assert.ok(r.body.innings1, 'innings1 summary present');
    const first = m.balls.filter(b => b.cycle === m.cycle && b.innings === 1);
    const runs = first.reduce((s, b) => s + b.runs, 0);
    assert.equal(r.body.innings1.score, `${runs}/${first.at(-1).wickets}`);
    assert.ok(r.body.innings1.highlights.length >= 1 && r.body.innings1.highlights.length <= 3);
    assert.equal(r.body.current.innings, 2);
  });
});

describe('WebSocket hub', () => {
  const balls = c => c.msgs.filter(x => x.type === 'ball');
  const connect = (matchId, since) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=${matchId}&since=${since}`);
    const msgs = [];
    const closed = new Promise(res => ws.on('close', code => res(code)));
    ws.on('message', d => msgs.push(JSON.parse(d)));
    return new Promise((res, rej) => {
      ws.on('open', () => res({ ws, msgs, closed }));
      ws.on('error', rej);
    });
  };

  it('replays missed balls in order before live ones', async () => {
    const m = createMatch('t-ws', 'WS test');
    for (let i = 0; i < 4; i++) step(m);
    const c = await connect('t-ws', 2);
    await waitFor(() => balls(c).length === 2);
    assert.deepEqual(balls(c).map(x => x.seq), [3, 4]);
    step(m);
    await waitFor(() => balls(c).length === 3);
    assert.deepEqual(balls(c).map(x => x.seq), [3, 4, 5]);
    c.ws.close();
  });

  it('a fresh client (since=0) gets the whole history', async () => {
    const c = await connect('t-ws', 0);
    await waitFor(() => balls(c).length >= 5);
    assert.deepEqual(balls(c).slice(0, 5).map(x => x.seq), [1, 2, 3, 4, 5]);
    c.ws.close();
  });

  it('unknown match closes with code 4404', async () => {
    const c = await connect('nope', 0);
    assert.equal(await c.closed, 4404);
  });

  it('fans every ball to every client within a second', async () => {
    const m = createMatch('t-fan', 'Fan-out test');
    const clients = await Promise.all(Array.from({ length: 50 }, () => connect('t-fan', 0)));
    const t0 = Date.now();
    step(m);
    await waitFor(() => clients.every(c => balls(c).length === 1), 1000);
    assert.ok(Date.now() - t0 < 1000);
    clients.forEach(c => c.ws.close());
  });
});

describe('commentary grounding on the live feed', () => {
  it('every stored ball carries commentary that passes the grounding check', async () => {
    const { checkCommentary } = await import('../ai/grounding.js');
    const m = createMatch('t-ai', 'AI test');
    for (let i = 0; i < 60 && m.innings === 1; i++) step(m);
    await new Promise(r => setTimeout(r, 30)); // commentary is fire-and-forget
    assert.ok(m.balls.length > 20);
    for (const b of m.balls) {
      assert.equal(typeof b.commentary, 'string', `ball ${b.seq} has no commentary`);
      const check = checkCommentary(b.commentary, b);
      assert.ok(check.ok, `ball ${b.seq}: "${b.commentary}" ${check.reasons.join(', ')}`);
    }
  });
});
