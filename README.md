# Krikbuzz Live

A real-time, mobile-first cricket match centre built with **Node.js, Express, WebSockets, React, Vite, and Tailwind CSS**. It includes a simulated always-live match, sequenced ball-by-ball feed with reconnect replay, over predictions, a live leaderboard, moderated fan chat, innings summaries, and grounded AI features.

## Features

- **Auth & Roles (M1):** Signup (`201`) and login (`200`) with `scrypt`-hashed passwords and bearer tokens. Roles (`fan` and `admin`) are enforced server-side via `ADMIN_EMAILS`.
- **Live Sequenced Feed (M2):** Always-live `demo` match simulator bowls a delivery every 3 seconds, looping continuously through innings and matches. Every ball gets an increasing `seq` (`seq === index + 1`). Overs count legal balls only, and run rate is calculated per ball.
- **Realtime WebSocket Hub (M3):** Fans out every ball to connected clients at `/ws?matchId=<id>&since=<seq>`. Reconnecting clients send their last `seq` and receive missed balls in order before joining live fan-out. Slow clients are dropped and resync on reconnect.
- **Over Predictions & Leaderboard (M4):** Fans predict the runs bucket (`0-5`, `6-10`, or `11+`) for the upcoming over. Predictions lock once the over's first ball is bowled, one per fan per over, scored `10` (exact bucket), `3` (adjacent bucket), or `0` otherwise, with a live leaderboard.
- **Moderated Fan Chat (M5):** Realtime chat per match with a rate limit of `5` messages per `10` seconds (`429`) and moderation blocking abuse (`422`). The React client displays errors inline while keeping the user's draft intact.
- **Grounded AI Features (M6):**
  - **Ball Commentary:** Generated from the ball's facts only, never blocking the live feed, and verified against event type, player names, and run counts before falling back to a template.
  - **Ask the Match:** Answers questions strictly from stored ball data and refuses unsupported stats (such as economy rate or strike rate).
  - **Optional Groq Integration:** Set `GROQ_API_KEY` to enable Groq-powered commentary, moderation, and Ask responses; otherwise deterministic templates are used.
- **Innings Summary (G2):** Highlights served from `GET /api/matches/:id/summary` and refreshed on `innings_end` WebSocket events.
- **Mobile-First Web Client (M7):** Responsive UI with loading, empty, and error states, ARIA live regions, labels, and keyboard focus rings.
- **Optional Postgres Persistence:** Writes run in the background so the live feed never waits on the database. Leaves the app in memory when `DATABASE_URL` is unset.

## Requirements

- **Node.js 22** or newer
- **npm**
- **Docker Desktop** or local **PostgreSQL 16** *(optional, for persistence)*

## Quick Start (Windows)

### 1. Configure the environment

From `P:\Projects\krikbuzz`:

```powershell
copy .env.example .env
```

The default configuration runs entirely in memory and requires no external services. *(If you still have a leftover `_.env.example`, you can safely delete it.)*

### 2. Start the backend

```powershell
npm install
npm start
```

The API and WebSocket hub run at `http://localhost:3000`. Verify health at `http://localhost:3000/api/health`.

### 3. Start the React client

In a second terminal:

```powershell
cd P:\Projects\krikbuzz\client
npm install
npm run dev
```

Open **`http://localhost:5173`**. Vite proxies `/api` and `/ws` requests to the backend.

> **Troubleshooting `ECONNREFUSED` on Windows:** If `localhost` resolves to IPv6 (`::1`) while Node listens on IPv4 (`127.0.0.1`), pass `API_URL` before running Vite:
> - **PowerShell:** `$env:API_URL="http://127.0.0.1:3000"; npm run dev`
> - **CMD:** `set API_URL=http://127.0.0.1:3000 && npm run dev`

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Backend HTTP and WebSocket port |
| `ADMIN_EMAILS` | empty | Comma-separated emails granted the `admin` role |
| `DATABASE_URL` | empty | Postgres URL; runs in memory when unset |
| `GROQ_API_KEY` | empty | Enables Groq AI features; templates are used when unset |
| `REDIS_URL` | empty | Reserved for multi-instance Redis fan-out (`G1`); not active yet |

## Use Postgres (Optional)

Start the included Postgres container:

```powershell
docker compose up -d postgres
```

Uncomment (or add) this line in `.env`:

```dotenv
DATABASE_URL=postgres://krik:krik@localhost:5432/krikbuzz
```

Restart `npm start`. You should see `[db] Postgres persistence on`, and the schema is created automatically on startup.

Stop infrastructure with:

```powershell
docker compose down
```

*(Use `docker compose down -v` only if you want to erase persisted database data.)*

## Testing & Build

**Backend tests** (from `P:\Projects\krikbuzz`):

```powershell
npm test
```

- Runs **38 tests** in default in-memory mode (contract tests, 50-client fan-out under 1s, unit tests for overs/run-rate/scoring/grounding).
- Runs **40 tests** when `DATABASE_URL` is set and Postgres is running (adds persistence round-trip and `SIGTERM` restart recovery tests).

**Client tests & production build** (from `P:\Projects\krikbuzz\client`):

```powershell
npm test
npm run build
```

## API & WebSocket Contract

| Method | Route | Description |
|---|---|---|
| `GET` | `/api/health` | Health check (`{ "status": "ok" }`) |
| `POST` | `/api/auth/signup` | Create an account (`201` `{ token, user }`) |
| `POST` | `/api/auth/login` | Authenticate (`200` `{ token, user }`) |
| `GET` | `/api/matches` | List active matches |
| `GET` | `/api/matches/:id/summary` | Current match state and 1st innings highlights |
| `GET` | `/api/matches/:id/balls?since=n` | Fetch or replay all balls after `seq = n` |
| `POST` | `/api/matches/:id/simulate` | Advance the match manually (admin only: `401`/`403`/`200`) |
| `POST` | `/api/matches/:id/predictions` | Predict runs bucket (`0-5`, `6-10`, `11+`) for the next over (`409` if locked/duplicate) |
| `GET` | `/api/matches/:id/leaderboard` | Fetch live prediction leaderboard |
| `GET` | `/api/matches/:id/chat` | Fetch recent chat messages |
| `POST` | `/api/matches/:id/chat` | Send a moderated message (`422` blocked, `429` rate limit) |
| `POST` | `/api/matches/:id/ask` | Ask a grounded question about the match |

**Realtime WebSocket:**

```text
ws://localhost:3000/ws?matchId=demo&since=N
```

## Admin Simulation

Add an email to `ADMIN_EMAILS` in `.env`, sign up or log in with that email, and send its bearer token:

```http
POST /api/matches/demo/simulate
Authorization: Bearer <token>
```

The `demo` match also advances automatically every 3 seconds.

## How Key Mechanics Work

### Reconnect Replay (No Missed Balls)
1. The React client tracks `lastSeq` **only from `type: "ball"` messages** (so commentary messages do not skew the ball count) and deduplicates by `seq`.
2. On disconnect, the client reconnects with exponential backoff to `/ws?matchId=demo&since=<lastSeq>`.
3. Because `seq === index + 1`, the server sends `balls.slice(since)` in order and adds the socket to the live room **synchronously** in the same Node event-loop tick—ensuring no live ball lands between the replay and the join.

### Grounding Guardrails
- **Ask the Match:** Answers are built strictly from stored ball data via fixed templates; questions about unstored stats (like economy rate or strike rate) are refused.
- **Commentary:** Checks generated output for matching event type (e.g., four, six, wicket), named batter/bowler, and run count—falling back to a safe template if anything doesn't match.

### Scaling Beyond One Instance
- At ~100,000 concurrent fans, per-connection WebSocket fan-out on a single Node process hits socket and CPU limits first.
- Scaling out safely (`G1`) requires moving balls and predictions to Postgres as the shared source of truth and running multiple API instances behind a load balancer connected via **Redis pub/sub**.

## Project Layout

```text
krikbuzz/
├── ai/
│   └── grounding.js         # Commentary & Ask grounding checks
├── db/
│   ├── index.js             # In-memory / Postgres store selector
│   ├── postgres.js          # Postgres persistence layer
│   └── schema.sql           # Database schema
├── client/
│   ├── src/
│   │   ├── App.jsx          # Scoreboard, Feed, Predict, Chat, Ask, Innings & Auth
│   │   └── lib/             # API client, cricket math, feed & WebSocket helpers
│   ├── tests/               # Client unit tests
│   └── vite.config.js       # Dev proxy for /api and /ws
├── tests/
│   ├── contract.test.js     # HTTP & WebSocket contract + 50-client fan-out tests
│   ├── db.test.js           # Postgres persistence & restart tests
│   └── unit.test.js         # Overs, run rate, scoring, lock & grounding tests
├── docker-compose.yml       # Postgres and Redis containers
├── .env.example             # Environment variable template
├── server.js                # Express API, simulator, WebSocket hub, auth & AI hooks
└── package.json
```

## Known Limitations

- **Sessions:** Stored in memory; users need to log in again after a server restart.
- **Simulator extras:** Currently bowls no wides or no-balls (the UI badges are wired and ready for them).
- **Restart state:** Scores, overs, and wickets persist accurately in Postgres, while the active batting pair resets on restart.
- **Not built yet:** Multi-instance Redis pub/sub fan-out (`G1`), PWA offline caching, wicket push notifications, and voice Ask.