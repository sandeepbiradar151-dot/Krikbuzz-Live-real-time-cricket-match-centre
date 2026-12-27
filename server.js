// server.js: Krikbuzz Live core API, WebSocket hub, ball simulator and AI hooks.
// Storage: in-memory by default. Set DATABASE_URL to enable Postgres write-behind persistence.
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { checkCommentary } from './ai/grounding.js';
import { createStore, nullStore } from './db/index.js';


const PORT = Number(process.env.PORT) || 3000;
const ADMIN_EMAILS = new Set((process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean));
const LLM_KEY = process.env.GROQ_API_KEY || ''; // optional; without it, templates and keyword checks are used
const TICK_MS = 3000;
const CHAT_RATE = { windowMs: 10_000, max: 5 };
const BUCKETS = ['0-5', '6-10', '11+'];
const bucketOf = runs => (runs <= 5 ? 0 : runs <= 10 ? 1 : 2);

// ---------- store ----------
let store = nullStore; // replaced with Postgres in start() when DATABASE_URL is set
const users = new Map();        // email -> user (with salt and hash)
const usersById = new Map();
const sessions = new Map();     // token -> userId
const matches = new Map();      // matchId -> match (sim state + balls)
const predictions = new Map();  // overKey -> Map(userId -> bucketIndex)
const scores = new Map();       // matchId -> Map(userId -> points)
const chat = new Map();         // matchId -> [message]
const chatTimes = new Map();    // userId -> [timestamps]
const rooms = new Map();        // matchId -> Set<WebSocket>

// ---------- auth ----------
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function checkPassword(pw, user) {
  const { hash } = hashPassword(pw, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}
function issueToken(user) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, user.id);
  return token;
}
const publicUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const uid = sessions.get(token);
  if (!uid) return res.status(401).json({ error: 'unauthorized' });
  req.user = usersById.get(uid);
  next();
}
const adminOnly = (req, res, next) =>
  req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'admin only' });

// ---------- match model ----------
const BATTERS = ['Arjun Mehta', 'Kiran Patil', 'Rohit Varma', 'Sanjay Gowda', 'Dev Iyer', 'Nikhil Rao',
  'Ali Khan', 'Tarun Bhat', 'Yash Kulkarni', 'Manoj Shetty', 'Vinay Kumar'];
const BOWLERS = ['Vikram Rao', 'Imran Sheikh', 'Aakash Nair', 'Rohan Desai', 'Kabir Singh'];
const RUN_TABLE = [[0, 35], [1, 30], [2, 10], [3, 2], [4, 12], [6, 6]];

function drawRuns() {
  let r = Math.random() * 100;
  for (const [runs, w] of RUN_TABLE) if ((r -= w) < 0) return runs;
  return 0;
}

function newCycle(m) {
  m.cycle += 1;
  m.innings = 1; m.legal = 0; m.runs = 0; m.wkts = 0;
  m.pair = [0, 1]; m.nextBat = 2; m.onStrike = 0;
  m.innings1 = null; m.status = 'live';
}
function createMatch(id, title) {
  const m = { id, title, balls: [], seq: 0, cycle: 0 };
  newCycle(m);
  matches.set(id, m);
  return m;
}

const currentBalls = m => m.balls.filter(b => b.cycle === m.cycle);
const oversOf = legal => `${Math.floor(legal / 6)}.${legal % 6}`;
export const runRate = (runs, legal) => (legal ? Number((runs / (legal / 6)).toFixed(2)) : 0);
export const scoreFor = (predBucket, actualBucket) => {
  const d = Math.abs(predBucket - actualBucket);
  return d === 0 ? 10 : d === 1 ? 3 : 0; // exact bucket 10, adjacent bucket 3, otherwise 0
};
const overKey = (m, innings, over) => `${m.id}|${m.cycle}|${innings}|${over}`;
// The over fans may predict next: the first over whose first ball has not been bowled yet.
const nextOver = m => (m.legal % 6 === 0 ? m.legal / 6 : Math.floor(m.legal / 6) + 1);

function maxBy(arr, f) {
  let best;
  for (const x of arr) if (!best || f(x) > f(best)) best = x;
  return best;
}
function tally(balls) {
  const bat = {}, bowl = {}, overRuns = {};
  for (const b of balls) {
    const bt = (bat[b.batter] ??= { runs: 0, balls: 0 });
    bt.runs += b.runs;
    bt.balls += 1;
    bowl[b.bowler] ??= 0;
    if (b.wicket) bowl[b.bowler] += 1;
    const k = `${b.innings}.${b.over}`;
    overRuns[k] = (overRuns[k] || 0) + b.runs;
  }
  return { bat, bowl, overRuns };
}

function highlights(m, innings) {
  const t = tally(currentBalls(m).filter(b => b.innings === innings));
  const out = [];
  const top = maxBy(Object.entries(t.bat), e => e[1].runs);
  if (top) out.push(`${top[0]} top-scored with ${top[1].runs} off ${top[1].balls} balls.`);
  const wk = maxBy(Object.entries(t.bowl), e => e[1]);
  if (wk && wk[1] > 0) out.push(`${wk[0]} took ${wk[1]} wicket${wk[1] > 1 ? 's' : ''}.`);
  const big = maxBy(Object.entries(t.overRuns), e => e[1]);
  if (big) out.push(`Most expensive over (over ${Number(big[0].split('.')[1]) + 1}) went for ${big[1]} runs.`);
  return out;
}

// ---------- realtime fan-out ----------
function publish(matchId, msg) {
  const data = JSON.stringify(msg);
  for (const ws of rooms.get(matchId) || []) {
    if (ws.readyState !== ws.OPEN) continue;
    // A client too slow to keep up is dropped. It reconnects with its last seq and replays what it missed.
    if (ws.bufferedAmount > 1_000_000) { ws.terminate(); continue; }
    ws.send(data);
  }
}

// ---------- AI: commentary, moderation, grounded Q&A ----------
async function llm(system, user, maxTokens = 120) {
  if (!LLM_KEY) return null;
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${LLM_KEY}` },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant', max_tokens: maxTokens, temperature: 0.2,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

export function templateCommentary(b) {
  if (b.wicket) return `OUT! ${b.bowler} gets ${b.batter}. ${b.score}/${b.wickets} after ${b.overs} overs.`;
  if (b.runs === 0) return `${b.bowler} to ${b.batter}, dot ball.`;
  if (b.runs === 4) return `FOUR! ${b.batter} finds the boundary off ${b.bowler}.`;
  if (b.runs === 6) return `SIX! ${b.batter} clears the rope off ${b.bowler}.`;
  return `${b.batter} works ${b.runs} run${b.runs > 1 ? 's' : ''} off ${b.bowler}.`;
}
const COMMENTARY_SYS = 'You are a cricket commentator. Write ONE short line (max 20 words) about this delivery using only the JSON facts given. Do not use any number that is not in the facts.';

// Fire-and-forget: never awaited by the simulator, so the feed never waits on the LLM.
async function commentate(m, ball) {
  const { type, cycle, commentary, ...facts } = ball;
  let text = await llm(COMMENTARY_SYS, JSON.stringify(facts));
  if (!text || !checkCommentary(text, ball).ok) text = templateCommentary(ball);
  ball.commentary = text;
  store.saveCommentary(m.id, ball.seq, text);
  publish(m.id, { type: 'commentary', matchId: m.id, seq: ball.seq, text });
}

const BLOCKLIST = /\b(idiot|bastard|kill yourself|bhenchod|madarchod)\b/i;
async function isAbusive(text) {
  if (BLOCKLIST.test(text)) return true;
  const verdict = await llm(
    'You moderate a cricket fan chat. Reply with exactly BLOCK if the message is abusive, hateful, threatening or sexual. Otherwise reply ALLOW.',
    text, 5);
  return verdict ? verdict.toUpperCase().startsWith('BLOCK') : false; // keyword check still applies if the LLM is down
}

const REFUSAL = "I can't answer that from the match data I have. I can tell you the score, run rate, last over, top scorer and top wicket-taker.";
// Answers only from stored balls. Anything it can't compute from the data is refused.
function askMatch(m, question) {
  const balls = currentBalls(m);
  if (!balls.length) return "The match hasn't produced any balls yet, so there's no data to answer from.";
  const q = question.toLowerCase();
  if (/strike|economy|average|\bavg\b|sixes|fours|boundar|bowling figures|maiden/.test(q)) return REFUSAL; // stats we don't store
  const t = tally(balls);
  const last = balls[balls.length - 1];

  if (/top scor|top bat|most runs|highest score|top run/.test(q)) {
    const [name, s] = maxBy(Object.entries(t.bat), e => e[1].runs);
    return `${name} is the top scorer with ${s.runs} runs off ${s.balls} balls.`;
  }
  if (/wicket/.test(q) && /top|most|leading|highest/.test(q)) {
    const [name, w] = maxBy(Object.entries(t.bowl), e => e[1]);
    return `${name} has the most wickets with ${w}.`;
  }
  if (/run rate|\brr\b/.test(q)) {
    return `The run rate is ${last.runRate} (${last.score}/${last.wickets} in ${last.overs} overs, innings ${last.innings}).`;
  }
  if (/last over/.test(q)) {
    const done = [...balls].reverse().find(b => b.ballInOver === 6);
    if (!done) return 'No over has been completed yet.';
    return `Over ${done.over + 1} of innings ${done.innings} went for ${t.overRuns[`${done.innings}.${done.over}`]} runs.`;
  }
  if (/score|total/.test(q)) {
    return `The score is ${last.score}/${last.wickets} after ${last.overs} overs in innings ${last.innings}.`;
  }
  return REFUSAL;
}

// ---------- simulator ----------
function scoreOver(m, innings, over) {
  const runs = currentBalls(m).filter(b => b.innings === innings && b.over === over)
    .reduce((sum, b) => sum + b.runs, 0);
  const actual = bucketOf(runs);
  const preds = predictions.get(overKey(m, innings, over));
  if (preds) {
    const mp = scores.get(m.id) ?? new Map();
    for (const [uid, b] of preds) {
      const pts = scoreFor(b, actual);
      mp.set(uid, (mp.get(uid) || 0) + pts);
      store.saveScore(m.id, uid, mp.get(uid));
    }
    scores.set(m.id, mp);
  }
  publish(m.id, { type: 'over_scored', matchId: m.id, innings, over, runs, bucket: BUCKETS[actual] });
  publish(m.id, { type: 'leaderboard_update', matchId: m.id });
}

function startSecondInnings(m) {
  m.innings1 = { runs: m.runs, wkts: m.wkts, legal: m.legal, highlights: highlights(m, 1) };
  publish(m.id, { type: 'innings_end', matchId: m.id, innings: 1, score: `${m.runs}/${m.wkts}`,
    overs: oversOf(m.legal), highlights: m.innings1.highlights });
  m.innings = 2; m.legal = 0; m.runs = 0; m.wkts = 0;
  m.pair = [0, 1]; m.nextBat = 2; m.onStrike = 0;
}

function endMatch(m) {
  const first = m.innings1.runs, second = m.runs;
  let result;
  if (second > first) result = `Chasing side won by ${10 - m.wkts} wicket${10 - m.wkts === 1 ? '' : 's'}`;
  else if (second === first) result = 'Match tied';
  else result = `Defending side won by ${first - second} run${first - second === 1 ? '' : 's'}`;
  publish(m.id, { type: 'match_end', matchId: m.id, result });
  newCycle(m); // loop forever: the next match starts on the next tick
}

function step(m) {
  if (m.innings === 1 && (m.wkts >= 10 || m.legal >= 120)) return startSecondInnings(m);
  if (m.innings === 2 && (m.runs > m.innings1.runs || m.wkts >= 10 || m.legal >= 120)) return endMatch(m);

  m.legal += 1;
  const over = Math.floor((m.legal - 1) / 6);
  const ballInOver = ((m.legal - 1) % 6) + 1;
  const runs = drawRuns();
  const wicket = Math.random() < 0.05;
  const batter = BATTERS[m.pair[m.onStrike]];
  const bowler = BOWLERS[over % BOWLERS.length];

  m.runs += runs;
  if (runs % 2 === 1) m.onStrike ^= 1;
  if (wicket) {
    m.wkts += 1;
    if (m.wkts < 10) m.pair[m.onStrike] = m.nextBat++ % BATTERS.length;
  }
  if (ballInOver === 6) m.onStrike ^= 1;

  const ball = {
    type: 'ball', matchId: m.id, cycle: m.cycle, seq: ++m.seq, innings: m.innings,
    over, ballInOver, runs, wicket, batter, bowler,
    score: m.runs, wickets: m.wkts, overs: oversOf(m.legal),
    runRate: runRate(m.runs, m.legal), commentary: null,
  };
  m.balls.push(ball); // balls[seq - 1] is the ball with that seq
  store.saveBall(ball);
  publish(m.id, ball);
  if (ballInOver === 6) scoreOver(m, m.innings, over);
  commentate(m, ball);
}

// ---------- chat rate limit ----------
function allowChat(uid) {
  const now = Date.now();
  const recent = (chatTimes.get(uid) || []).filter(t => now - t < CHAT_RATE.windowMs);
  const ok = recent.length < CHAT_RATE.max;
  if (ok) recent.push(now); // blocked attempts count too, so spamming stays blocked
  chatTimes.set(uid, recent);
  return ok;
}

// ---------- HTTP API ----------
const app = express();
const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'https://krikbuzz-live-real-time.vercel.app',
]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '16kb' }));

function getMatch(req, res) {
  const m = matches.get(req.params.id);
  if (!m) res.status(404).json({ error: 'match not found' });
  return m || null;
}
const summary = m => ({ id: m.id, title: m.title, status: m.status, innings: m.innings,
  score: `${m.runs}/${m.wkts}`, overs: oversOf(m.legal) });

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', (req, res) => {
  const { email, password, name } = req.body || {};
  if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' ||
      password.length < 8 || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'email, password (8+ chars) and name are required' });
  }
  const key = email.trim().toLowerCase();
  if (users.has(key)) return res.status(409).json({ error: 'email already registered' });
  const { salt, hash } = hashPassword(password);
  const user = { id: crypto.randomUUID(), email: key, name: name.trim().slice(0, 40),
    role: ADMIN_EMAILS.has(key) ? 'admin' : 'fan', salt, hash };
  users.set(key, user);
  usersById.set(user.id, user);
  store.saveUser(user);
  res.status(201).json({ token: issueToken(user), user: publicUser(user) });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = users.get(String(email || '').trim().toLowerCase());
  if (!user || typeof password !== 'string' || !checkPassword(password, user)) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  res.json({ token: issueToken(user), user: publicUser(user) });
});

app.get('/api/matches', (_req, res) => res.json({ matches: [...matches.values()].map(summary) }));

app.get('/api/matches/:id/balls', (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  const since = Math.max(0, Number(req.query.since) || 0);
  res.json({ balls: m.balls.slice(since) }); // seq == index + 1, so slice gives seq > since
});

app.post('/api/matches/:id/simulate', auth, adminOnly, (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  step(m);
  res.json({ ok: true, seq: m.seq });
});

app.post('/api/matches/:id/predictions', auth, (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  const { innings, over, bucket } = req.body || {};
  const b = BUCKETS.indexOf(bucket);
  if (!Number.isInteger(innings) || !Number.isInteger(over) || over < 0 || b < 0) {
    return res.status(400).json({ error: 'innings, over and bucket (0-5, 6-10, 11+) are required' });
  }
  if (innings !== m.innings || over !== nextOver(m)) {
    return res.status(409).json({ error: 'predictions for this over are locked or not open yet' });
  }
  const key = overKey(m, innings, over);
  const preds = predictions.get(key) ?? new Map();
  if (preds.has(req.user.id)) return res.status(409).json({ error: 'you already predicted this over' });
  preds.set(req.user.id, b);
  predictions.set(key, preds);
  store.savePrediction(m.id, m.cycle, innings, over, req.user.id, b);
  res.status(201).json({ ok: true, innings, over, bucket });
});

app.get('/api/matches/:id/leaderboard', (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  const rows = [...(scores.get(m.id) || new Map())].map(([uid, points]) => ({
    userId: uid, name: usersById.get(uid)?.name || 'fan', points,
  })).sort((a, b) => b.points - a.points);
  res.json({ leaderboard: rows });
});

app.get('/api/matches/:id/chat', (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  res.json({ messages: (chat.get(m.id) || []).slice(-50) });
});

app.post('/api/matches/:id/chat', auth, async (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 280) return res.status(400).json({ error: 'text is required (max 280 chars)' });
  if (!allowChat(req.user.id)) return res.status(429).json({ error: 'slow down: 5 messages per 10 seconds' });
  if (await isAbusive(text)) return res.status(422).json({ error: 'message blocked by moderation' });
  const message = { id: crypto.randomUUID(), userId: req.user.id, name: req.user.name, text, ts: Date.now() };
  const list = chat.get(m.id) ?? [];
  list.push(message);
  if (list.length > 500) list.shift();
  chat.set(m.id, list);
  store.saveChat(m.id, message);
  publish(m.id, { type: 'chat', matchId: m.id, message });
  res.status(201).json({ message });
});

app.post('/api/matches/:id/ask', auth, (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  const question = req.body?.question;
  if (typeof question !== 'string' || !question.trim() || question.length > 300) {
    return res.status(400).json({ error: 'question is required (max 300 chars)' });
  }
  res.json({ answer: askMatch(m, question) });
});

app.get('/api/matches/:id/summary', (req, res) => {
  const m = getMatch(req, res);
  if (!m) return;
  res.json({
    current: { innings: m.innings, score: `${m.runs}/${m.wkts}`, overs: oversOf(m.legal) },
    innings1: m.innings1 ? { score: `${m.innings1.runs}/${m.innings1.wkts}`,
      overs: oversOf(m.innings1.legal), highlights: m.innings1.highlights } : null,
  });
});

app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.status ? 'bad request' : 'server error' }));

// ---------- WebSocket hub ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, url));
});

wss.on('connection', (ws, url) => {
  const matchId = url.searchParams.get('matchId');
  const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
  const m = matches.get(matchId);
  if (!m) return ws.close(4404, 'unknown match');
  // Replay missed balls first, then join the room. Node runs this synchronously, so no live ball can slip in between.
  for (const b of m.balls.slice(since)) ws.send(JSON.stringify(b));
  if (!rooms.has(matchId)) rooms.set(matchId, new Set());
  rooms.get(matchId).add(ws);
  ws.on('close', () => rooms.get(matchId)?.delete(ws));
});

// ---------- restore from Postgres ----------
export function hydrate(s) {
  for (const u of s.users) { users.set(u.email, u); usersById.set(u.id, u); }

  const byMatch = new Map();
  for (const b of s.balls) {
    if (!byMatch.has(b.matchId)) byMatch.set(b.matchId, []);
    byMatch.get(b.matchId).push(b);
  }
  for (const [id, balls] of byMatch) {
    const m = matches.get(id) ?? createMatch(id, id);
    m.balls = balls.sort((a, b) => a.seq - b.seq);
    const last = m.balls[m.balls.length - 1];
    m.seq = last.seq;
    m.cycle = last.cycle;
    // Score, overs and wickets resume exactly. The striker pairing resets, so batter names can differ after a restart.
    m.innings = last.innings;
    m.legal = last.over * 6 + last.ballInOver;
    m.runs = last.score;
    m.wkts = last.wickets;
    m.innings1 = null;
    if (m.innings === 2) {
      const first = m.balls.filter(b => b.cycle === m.cycle && b.innings === 1);
      const f = first[first.length - 1];
      m.innings1 = { runs: f.score, wkts: f.wickets, legal: f.over * 6 + f.ballInOver, highlights: highlights(m, 1) };
    }
  }
  for (const p of s.predictions) {
    const key = `${p.match_id}|${p.cycle}|${p.innings}|${p.over}`;
    if (!predictions.has(key)) predictions.set(key, new Map());
    predictions.get(key).set(p.user_id, p.bucket);
  }
  for (const r of s.scores) {
    if (!scores.has(r.match_id)) scores.set(r.match_id, new Map());
    scores.get(r.match_id).set(r.user_id, r.points);
  }
  for (const c of s.chat) {
    if (!chat.has(c.matchId)) chat.set(c.matchId, []);
    chat.get(c.matchId).push({ id: c.id, userId: c.userId, name: c.name, text: c.text, ts: c.ts });
  }
  for (const [k, v] of chat) if (v.length > 500) chat.set(k, v.slice(-500));
}

// ---------- boot ----------
export const demo = createMatch('demo', 'Krikbuzz Live: demo match');

export async function start({ databaseUrl = process.env.DATABASE_URL } = {}) {
  if (databaseUrl) {
    store = await createStore(databaseUrl);
    hydrate(await store.loadAll());
    console.log('[db] Postgres persistence on');
  }
  setInterval(() => step(demo), TICK_MS);
  server.listen(PORT, () => console.log(`Krikbuzz Live API on :${PORT}`));
  const shutdown = async () => { await store.flush(); await store.close(); process.exit(0); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

// Run only when executed directly (`node server.js`), so tests can import the app without starting the simulator.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(err => { console.error(err); process.exit(1); });
}

export {
  app, server, step, matches, askMatch, createMatch, tally, highlights, currentBalls,
  nextOver, bucketOf, oversOf, checkCommentary,
};
