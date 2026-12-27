// Postgres persistence. Writes are write-behind: queued and applied in order, so the live feed never waits on the database.
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function createPgStore(url) {
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  pool.on('error', err => console.error('[db] pool error', err.message));
  await pool.query(await readFile(fileURLToPath(new URL('./schema.sql', import.meta.url)), 'utf8'));

  let chain = Promise.resolve();
  const write = (sql, params) => {
    chain = chain
      .then(() => pool.query(sql, params))
      .catch(err => console.error('[db] write failed:', err.message));
    return chain;
  };

  return {
    saveUser: u => write(
      'INSERT INTO users (id, email, name, role, salt, hash) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING',
      [u.id, u.email, u.name, u.role, u.salt, u.hash]),
    saveBall: b => write(
      'INSERT INTO balls (match_id, seq, cycle, data) VALUES ($1,$2,$3,$4) ON CONFLICT (match_id, seq) DO NOTHING',
      [b.matchId, b.seq, b.cycle, JSON.stringify(b)]),
    saveCommentary: (matchId, seq, text) => write(
      "UPDATE balls SET data = data || jsonb_build_object('commentary', $3::text) WHERE match_id = $1 AND seq = $2",
      [matchId, seq, text]),
    savePrediction: (matchId, cycle, innings, over, userId, bucket) => write(
      'INSERT INTO predictions (match_id, cycle, innings, over, user_id, bucket) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
      [matchId, cycle, innings, over, userId, bucket]),
    saveScore: (matchId, userId, points) => write(
      'INSERT INTO scores (match_id, user_id, points) VALUES ($1,$2,$3) ON CONFLICT (match_id, user_id) DO UPDATE SET points = EXCLUDED.points',
      [matchId, userId, points]),
    saveChat: (matchId, m) => write(
      'INSERT INTO chat (id, match_id, user_id, name, text, ts) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING',
      [m.id, matchId, m.userId, m.name, m.text, m.ts]),

    async loadAll() {
      const [u, b, p, s, c] = await Promise.all([
        pool.query('SELECT id, email, name, role, salt, hash FROM users'),
        pool.query('SELECT data FROM balls ORDER BY match_id, seq'),
        pool.query('SELECT match_id, cycle, innings, over, user_id, bucket FROM predictions'),
        pool.query('SELECT match_id, user_id, points FROM scores'),
        pool.query('SELECT id, match_id, user_id, name, text, ts FROM chat ORDER BY ts'),
      ]);
      return {
        users: u.rows,
        balls: b.rows.map(r => r.data),
        predictions: p.rows,
        scores: s.rows,
        chat: c.rows.map(r => ({ matchId: r.match_id, id: r.id, userId: r.user_id, name: r.name, text: r.text, ts: Number(r.ts) })),
      };
    },
    flush: () => chain,
    close: () => pool.end(),
  };
}
