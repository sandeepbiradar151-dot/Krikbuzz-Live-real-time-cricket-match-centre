import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, request, session } from './lib/api.js';
import { useMatchSocket } from './lib/useMatchSocket.js';
import { BUCKETS, legalOf, nextOverOf, scoreFor } from './lib/cricket.js';

const MATCH = 'demo';
const PICKS_KEY = 'krik.picks';
const TABS = [['feed', 'Feed'], ['predict', 'Predict'], ['chat', 'Chat'], ['ask', 'Ask'], ['innings', 'Innings']];
const STATUS = {
  live: ['Live', 'bg-emerald-600 text-white'],
  reconnecting: ['Reconnecting', 'bg-amber-400 text-black'],
  offline: ['Offline', 'bg-zinc-500 text-white'],
};

const loadPicks = () => { try { return JSON.parse(localStorage.getItem(PICKS_KEY)) || {}; } catch { return {}; } };
const runsOf = score => Number(score.split('/')[0]);
const Empty = ({ children }) => <p className="py-10 text-center text-sm text-zinc-500">{children}</p>;
const Field = ({ id, label, ...props }) => (
  <label htmlFor={id} className="block">
    <span className="text-xs text-zinc-600">{label}</span>
    <input id={id} className="mt-0.5 w-full rounded border px-2 py-1.5" {...props} />
  </label>
);

function stateText(summary) {
  if (!summary) return 'Loading match…';
  const { current, innings1 } = summary;
  if (current.innings === 2 && innings1) {
    const need = runsOf(innings1.score) + 1 - runsOf(current.score);
    return need > 0 ? `2nd innings · need ${need} from ${120 - legalOf(current.overs)} balls` : '2nd innings';
  }
  return current.overs === '0.0' ? '1st innings · waiting for the first ball' : '1st innings · in progress';
}

// Only the server's own ball fields drive these badges. The simulator sends no extras yet, so wd/nb never appear.
const badgesOf = b => [
  b.wicket && ['W', 'bg-red-600 text-white'],
  b.runs === 4 && ['4', 'bg-sky-600 text-white'],
  b.runs === 6 && ['6', 'bg-violet-600 text-white'],
  b.extra && [b.extra.toUpperCase(), 'bg-amber-400 text-black'],
].filter(Boolean);

function Scoreboard({ latest, summary, status, seq, result }) {
  const [label, tone] = STATUS[status];
  return (
    <header className="sticky top-0 z-10 bg-zinc-900 px-4 pb-3 pt-3 text-white shadow">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold tracking-wider">KRIKBUZZ LIVE</span>
        <span className={`rounded-full px-2 py-0.5 font-medium ${tone}`} aria-label={`Connection ${label}, last ball ${seq}`}>
          {label} · seq {seq}
        </span>
      </div>
      <div className="mt-1 flex items-end justify-between gap-3">
        <div>
          <div className="text-3xl font-bold tabular-nums">{latest ? `${latest.score}/${latest.wickets}` : '0/0'}</div>
          <div className="text-sm text-zinc-300">
            Overs {latest ? latest.overs : '0.0'} · CRR {latest ? latest.runRate.toFixed(2) : '0.00'}
          </div>
        </div>
        <p className="max-w-[55%] text-right text-xs text-zinc-300">{stateText(summary)}</p>
      </div>
      {result && <p className="mt-2 rounded bg-emerald-700 px-2 py-1 text-sm">{result}</p>}
    </header>
  );
}

function Feed({ feed, status }) {
  const rows = useMemo(
    () => Object.values(feed.bySeq).sort((a, b) => b.seq - a.seq).slice(0, 200),
    [feed.bySeq]);
  if (!rows.length) return <Empty>{status === 'live' ? 'Waiting for the first ball…' : 'Connecting to the live feed…'}</Empty>;
  return (
    <ol className="space-y-2" aria-label="Ball-by-ball feed">
      {rows.map((b, i) => (
        <li key={b.seq} className="rounded-lg bg-white p-3 shadow-sm">
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            <span className="font-mono">{b.over}.{b.ballInOver}</span>
            <span>Inn {b.innings}</span>
            {badgesOf(b).map(([t, c]) => <span key={t} className={`rounded px-1.5 font-bold ${c}`}>{t}</span>)}
            <span className="ml-auto text-base font-bold text-zinc-900">{b.runs || '•'}</span>
          </div>
          <div className="text-sm text-zinc-800">{b.batter} vs {b.bowler}</div>
          {b.commentary && (
            <p aria-live={i === 0 ? 'polite' : 'off'} className="mt-1 text-sm text-zinc-600">{b.commentary}</p>
          )}
        </li>
      ))}
    </ol>
  );
}

function Predict({ user, summary, board, overResults }) {
  const [picks, setPicks] = useState(loadPicks);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  if (!summary) return <Empty>Loading…</Empty>;

  const innings = summary.current.innings;
  const over = nextOverOf(legalOf(summary.current.overs));
  const key = `${innings}|${over}`;
  const mine = picks[key];
  const points = board.find(r => r.userId === user?.id)?.points ?? 0;

  async function pick(idx) {
    setErr(''); setBusy(true);
    try {
      await api(`/api/matches/${MATCH}/predictions`, {
        method: 'POST', auth: true, body: { innings, over, bucket: BUCKETS[idx] },
      });
      setPicks(p => {
        const next = { ...p, [key]: idx };
        localStorage.setItem(PICKS_KEY, JSON.stringify(next));
        return next;
      });
    } catch (ex) {
      setErr(ex.status === 409 ? `${ex.message}.` : ex.message);
    } finally { setBusy(false); }
  }

  return (
    <section className="space-y-4">
      <div className="rounded-lg bg-white p-3 shadow-sm">
        <h2 className="font-semibold">Over {over} · innings {innings}</h2>
        {!user ? <p className="mt-2 text-sm">Log in to predict the runs in this over.</p>
          : mine !== undefined ? <p className="mt-2 text-sm">Locked in: <b>{BUCKETS[mine]} runs</b>. Points show after the over.</p>
          : (
            <fieldset disabled={busy} className="mt-2 grid grid-cols-3 gap-2">
              <legend className="sr-only">Runs in over {over}</legend>
              {BUCKETS.map((b, i) => (
                <button key={b} onClick={() => pick(i)}
                  className="rounded-lg border-2 border-zinc-800 py-3 font-semibold focus-visible:ring-4 focus-visible:ring-sky-400 active:bg-zinc-200 disabled:opacity-50">
                  {b}
                </button>
              ))}
            </fieldset>
          )}
        {err && <p role="alert" className="mt-2 text-sm text-red-600">{err}</p>}
      </div>

      <div className="rounded-lg bg-white p-3 shadow-sm">
        <h2 className="font-semibold">Your points: {points}</h2>
        <ol className="mt-2 space-y-1 text-sm" aria-label="Leaderboard">
          {board.slice(0, 5).map((r, i) => (
            <li key={r.userId} className="flex justify-between"><span>{i + 1}. {r.name}</span><b>{r.points}</b></li>
          ))}
        </ol>
      </div>

      <div className="rounded-lg bg-white p-3 shadow-sm">
        <h2 className="font-semibold">Recent overs</h2>
        {overResults.length === 0 && <p className="mt-1 text-sm text-zinc-500">No overs finished since you opened the page.</p>}
        <ul className="mt-2 space-y-1 text-sm">
          {overResults.map(r => {
            const p = picks[`${r.innings}|${r.over}`];
            const pts = p === undefined ? null : scoreFor(p, BUCKETS.indexOf(r.bucket));
            return (
              <li key={`${r.innings}-${r.over}`}>
                Over {r.over} (inn {r.innings}): {r.runs} runs → {r.bucket}
                {pts !== null && <b> · you {pts > 0 ? `+${pts}` : 0}</b>}
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function Chat({ user, chat, onSent }) {
  const [draft, setDraft] = useState('');
  const [err, setErr] = useState('');
  const endRef = useRef(null);
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' });}, [chat.length]);

  async function send(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setErr('');
    try {
      const { data } = await request(`/api/matches/${MATCH}/chat`, { method: 'POST', body: { text }, auth: true });
      onSent(data.message);
      setDraft(''); // the draft is kept on any error, so nothing is lost
    } catch (ex) {
      setErr(ex.status === 422 ? 'Blocked by moderation. Edit your message and try again.'
        : ex.status === 429 ? 'Slow down: 5 messages per 10 seconds.' : ex.message);
    }
  }

  return (
    <section className="flex flex-col">
      <div role="log" aria-live="polite" aria-label="Fan chat" className="max-h-[55vh] overflow-y-auto rounded-lg bg-white p-3 shadow-sm">
        {chat.length === 0 && <p className="text-sm text-zinc-500">No messages yet. Say hi!</p>}
        <ul className="space-y-2">
          {chat.map(m => <li key={m.id} className="text-sm"><b>{m.name}: </b>{m.text}</li>)}
        </ul>
        <div ref={endRef} />
      </div>
      {user ? (
        <form onSubmit={send} className="mt-3 flex gap-2">
          <label htmlFor="chat-input" className="sr-only">Message</label>
          <input id="chat-input" value={draft} onChange={e => setDraft(e.target.value)} maxLength={280} autoComplete="off"
            placeholder="Say something…" className="min-w-0 flex-1 rounded-lg border px-3 py-2" />
          <button className="rounded-lg bg-zinc-900 px-4 font-semibold text-white focus-visible:ring-4 focus-visible:ring-sky-400">Send</button>
        </form>
      ) : <p className="mt-3 text-sm">Log in to join the chat.</p>}
      {err && <p role="alert" className="mt-2 text-sm text-red-600">{err}</p>}
    </section>
  );
}

function Ask({ user }) {
  const [q, setQ] = useState('');
  const [log, setLog] = useState([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function ask(e) {
    e.preventDefault();
    const question = q.trim();
    if (!question) return;
    setErr(''); setBusy(true);
    try {
      const { answer } = await api(`/api/matches/${MATCH}/ask`, { method: 'POST', body: { question }, auth: true });
      setLog(l => [{ question, answer, refused: /can't answer/.test(answer) }, ...l].slice(0, 10));
      setQ('');
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  if (!user) return <Empty>Log in to ask questions about the match.</Empty>;
  return (
    <section className="space-y-3">
      <form onSubmit={ask} className="flex gap-2">
        <label htmlFor="ask-input" className="sr-only">Ask the match</label>
        <input id="ask-input" value={q} onChange={e => setQ(e.target.value)} maxLength={300}
          placeholder="Who is the top scorer?" className="min-w-0 flex-1 rounded-lg border px-3 py-2" />
        <button disabled={busy} className="rounded-lg bg-zinc-900 px-4 font-semibold text-white disabled:opacity-50">Ask</button>
      </form>
      <p className="text-xs text-zinc-500">Answers come only from stored ball data. Unsupported questions are refused.</p>
      {err && <p role="alert" className="text-sm text-red-600">{err}</p>}
      <ul className="space-y-3" aria-live="polite">
        {log.map((x, i) => (
          <li key={i} className={`rounded-lg p-3 text-sm ${x.refused ? 'border border-amber-300 bg-amber-50' : 'bg-white shadow-sm'}`}>
            <p className="font-medium">{x.question}</p>
            <p className="mt-1">{x.answer}</p>
            {x.refused && <p className="mt-1 text-xs text-amber-800">Refused: the stored data can't answer this.</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Innings({ summary }) {
  if (!summary) return <Empty>Loading the innings summary…</Empty>;
  const i1 = summary.innings1;
  return (
    <section aria-labelledby="innings-title" className="space-y-3 rounded-lg bg-white p-3 shadow-sm">
      <h2 id="innings-title" className="font-semibold">Innings summary</h2>
      {i1 ? (
        <>
          <p className="text-sm">First innings: <b>{i1.score}</b> in {i1.overs} overs</p>
          <ul className="list-disc space-y-1 pl-5 text-sm">{i1.highlights.map(h => <li key={h}>{h}</li>)}</ul>
        </>
      ) : <p className="text-sm text-zinc-500">The first innings hasn't finished yet.</p>}
      <p className="border-t pt-2 text-sm text-zinc-600">
        Now: innings {summary.current.innings}, {summary.current.score} in {summary.current.overs} overs
      </p>
    </section>
  );
}

function AuthBox({ user, onChange }) {
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setErr(''); setBusy(true);
    try {
      let data;
      if (mode === 'signup') {
        const r = await request('/api/auth/signup', { method: 'POST', body: form });
        if (r.status !== 201) throw new Error('Signup failed');
        data = r.data;
      } else {
        data = await api('/api/auth/login', { method: 'POST', body: { email: form.email, password: form.password } });
      }
      session.save(data.token, data.user);
      setForm({ name: '', email: '', password: '' });
      onChange(data.user);
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  if (user) return (
    <div className="flex items-center justify-between text-sm">
      <span>Signed in as <b>{user.name}</b>{user.role === 'admin' && ' (admin)'}</span>
      <button className="underline" onClick={() => { session.clear(); onChange(null); }}>Log out</button>
    </div>
  );
  return (
    <form onSubmit={submit} aria-label={mode === 'signup' ? 'Sign up' : 'Log in'} className="space-y-2 text-sm">
      <div className="flex gap-2">
        {[['login', 'Log in'], ['signup', 'Sign up']].map(([m, label]) => (
          <button type="button" key={m} onClick={() => setMode(m)} aria-pressed={mode === m}
            className={`rounded px-3 py-1 ${mode === m ? 'bg-zinc-900 text-white' : 'bg-zinc-200'}`}>{label}</button>
        ))}
      </div>
      {mode === 'signup' && <Field id="signup-name" label="Name" value={form.name} onChange={set('name')} autoComplete="name" required />}
      <Field id={`${mode}-email`} label="Email" type="email" value={form.email} onChange={set('email')} autoComplete="email" required />
      <Field id={`${mode}-password`} label="Password (8+ characters)" type="password" value={form.password} onChange={set('password')}
        autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} minLength={8} required />
      <button disabled={busy} className="rounded-lg bg-zinc-900 px-4 py-2 font-semibold text-white disabled:opacity-50">
        {mode === 'signup' ? 'Create account' : 'Log in'}
      </button>
      {err && <p role="alert" className="text-red-600">{err}</p>}
    </form>
  );
}

export default function App() {
  const [user, setUser] = useState(session.user);
  const [tab, setTab] = useState('feed');
  const [notice, setNotice] = useState('');
  const [summary, setSummary] = useState(null);
  const [board, setBoard] = useState([]);
  const [chat, setChat] = useState([]);
  const [overResults, setOverResults] = useState([]);
  const [result, setResult] = useState('');
  const timers = useRef({});

  // Coalesce bursts (a reconnect replays many balls at once) into one request.
  const later = useCallback((key, fn) => {
    clearTimeout(timers.current[key]);
    timers.current[key] = setTimeout(fn, 300);
  }, []);
  const loadSummary = useCallback(() => { api(`/api/matches/${MATCH}/summary`).then(setSummary).catch(() => {}); }, []);
  const loadBoard = useCallback(() => { api(`/api/matches/${MATCH}/leaderboard`).then(d => setBoard(d.leaderboard)).catch(() => {}); }, []);
  const addChat = useCallback(m => setChat(prev => (prev.some(x => x.id === m.id) ? prev : [...prev, m].slice(-200))), []);

  const onEvent = useCallback(msg => {
    switch (msg.type) {
      case 'ball':
        if (msg.innings === 1 && msg.over === 0 && msg.ballInOver === 1) setResult('');
        later('summary', loadSummary);
        break;
      case 'innings_end': later('summary', loadSummary); break;
      case 'match_end': setResult(msg.result); later('summary', loadSummary); break;
      case 'over_scored': setOverResults(prev => [msg, ...prev].slice(0, 10)); break;
      case 'leaderboard_update': later('board', loadBoard); break;
      case 'chat': addChat(msg.message); break;
      default: break;
    }
  }, [later, loadSummary, loadBoard, addChat]);

  const { feed, status, lastSeq } = useMatchSocket(MATCH, onEvent);
  const latest = feed.bySeq[lastSeq];

  useEffect(() => {
    loadSummary();
    loadBoard();
    api(`/api/matches/${MATCH}/chat`).then(d => setChat(d.messages)).catch(() => {});
    const expired = () => { setUser(null); setNotice('Your session expired. Log in again.'); };
    window.addEventListener('krik:logout', expired);
    const t = timers.current;
    return () => {
      window.removeEventListener('krik:logout', expired);
      Object.values(t).forEach(clearTimeout);
    };
  }, [loadSummary, loadBoard]);

  const onAuth = u => { setUser(u); setNotice(''); };

  return (
    <div className="mx-auto min-h-dvh max-w-md bg-zinc-100 pb-24">
      <Scoreboard latest={latest} summary={summary} status={status} seq={lastSeq} result={result} />
      <div className="space-y-2 px-3 pt-3">
        <details className="rounded-lg bg-white p-3 shadow-sm" open={!user}>
          <summary className="cursor-pointer font-medium">{user ? 'Account' : 'Log in or sign up'}</summary>
          <div className="mt-3"><AuthBox user={user} onChange={onAuth} /></div>
        </details>
        {notice && <p role="alert" className="rounded bg-amber-100 p-2 text-sm">{notice}</p>}
      </div>
      <main role="tabpanel" className="px-3 pt-3">
        {tab === 'feed' && <Feed feed={feed} status={status} />}
        {tab === 'predict' && <Predict user={user} summary={summary} board={board} overResults={overResults} />}
        {tab === 'chat' && <Chat user={user} chat={chat} onSent={addChat} />}
        {tab === 'ask' && <Ask user={user} />}
        {tab === 'innings' && <Innings summary={summary} />}
      </main>
      <nav role="tablist" aria-label="Sections" className="fixed inset-x-0 bottom-0 mx-auto flex max-w-md border-t bg-white">
        {TABS.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={`flex-1 py-3 text-sm font-medium focus-visible:ring-4 focus-visible:ring-sky-400 ${tab === id ? 'border-t-2 border-zinc-900 text-zinc-900' : 'text-zinc-500'}`}>
            {label}
          </button>
        ))}
      </nav>
    </div>
  );
}
