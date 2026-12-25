# Krikbuzz Live

A real-time cricket match centre: live scoreboard, ball-by-ball feed, over predictions, leaderboard, moderated fan chat and "Ask the match". Node 22, `node:sqlite`, `ws`, optional Redis. No build step.

## Run

```bash
npm install
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='choose-a-long-one' npm start   # http://localhost:3000
npm test                                                                     # Redis tests skip if redis-server is absent
```

The `demo` match starts immediately and loops forever, one delivery every 2 seconds. All teams and players are fictional.

## Configuration

| Variable | Purpose |
|---|---|
| `PORT`, `DB_PATH` | Defaults `3000`, `data/krikbuzz.db` |
| `JWT_SECRET` | Token signing key. If unset, a random one is stored in the database |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Creates (or promotes) the admin at startup |
| `GROQ_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY` | Turns on the LLM |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_API_KEY` | Overrides for any OpenAI-compatible endpoint. Check the default model name against your provider's current list |
| `LLM_COMMENTARY_PER_MIN` | AI commentary calls per minute (default 20); other balls get a template line |
| `REDIS_URL` | Fan-out, simulator lease and rate limits across instances |
| `TICK_MS` | Time between balls (max 3000) |
| `SIMULATOR=off` | Balls only through the admin endpoint |
| `TRUST_PROXY=1` | Set behind one trusted proxy, so limits use the client IP |

Without an LLM key everything still works: commentary and summaries use templates, moderation uses the local filter, and Ask uses its rule parser.

## Deploy

```bash
docker build -t krikbuzz .
docker run -p 3000:3000 -v krik:/app/data -e JWT_SECRET=... -e ADMIN_EMAIL=... -e ADMIN_PASSWORD=... -e GROQ_API_KEY=... krikbuzz
```

Use a host that runs a container with WebSockets, keeps it awake (a sleeping instance is not "always live") and has a persistent disk for `/app/data`. Then check the live link:

```bash
curl https://YOUR-APP/api/health
npm run loadtest -- https://YOUR-APP 50 30
```

Two instances: `docker compose up` (ports 3001 and 3002, shared volume, Redis).

## API

| Method and path | Auth | Notes |
|---|---|---|
| `GET /api/health` | | `{ "status": "ok" }` |
| `POST /api/auth/signup`, `/login` | | `{ token, user }`. Signup always creates a fan |
| `GET /api/me` | Bearer | |
| `GET /api/matches`, `/api/matches/:id` | | Detail includes scorecard, recent balls, `openOver`, chat, summaries |
| `GET /api/matches/:id/balls?since=seq` | | Every later ball, in order |
| `POST /api/matches/:id/predictions` | Bearer | `201`; `409` duplicate, locked or not yet open |
| `GET /api/matches/:id/leaderboard` | optional | With a token also returns `me` and your picks |
| `POST /api/matches/:id/chat` | Bearer | `201`; `422` blocked; `429` over 5 per 10 s |
| `POST /api/matches/:id/ask` | Bearer | `{ question }` → `{ answer, grounded }`; 10 per minute |
| `POST /api/matches/:id/simulate` | admin | `{ "balls": 1..36 }` |
| `WS /ws?matchId=demo&since=seq` | | Without `since`, live balls only |

WebSocket message types: `hello`, `ball` (has `seq`), `commentary` (refers to `ballSeq`), `chat`, `scored`, `summary`, `heartbeat`.

## Rules worth knowing

- Overs in the API are numbered 1 to 20; `ballLabel` is the usual `3.4` form.
- Exactly **one** over is open for prediction: the next one that has not started. It locks when its first delivery (a wide counts) is stored. `openOver` says which it is.
- An over cut short by the end of an innings is scored on the runs made. Overs never bowled are void.
- `seq` never resets. The demo starts a new `game` after each result; the leaderboard is cumulative.

## Limits

- `balls?since=0` returns the whole history, which grows by tens of thousands of balls a day. Nothing is pruned.
- Wicket alerts are browser notifications while the app is open or backgrounded, not server push.
- The offline scorecard is the last copy the device saw.
- Voice Ask needs a browser with the Web Speech API.
- The local moderation list is short (English and Hinglish); the LLM layer is what catches subtler abuse.
- SQLite allows scaling across processes on one host only. Separate hosts need a networked database such as Postgres.

See [ARCHITECTURE.md](ARCHITECTURE.md) for design and the walkthrough answers.
