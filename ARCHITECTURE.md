# Architecture

```
 simulator (one leader)                      browsers
        |                                       ^  |
        v                                  ws   |  | REST
  engine.js (pure) --> SQLite (tx) --> hub.js --+  +--> app.js (auth, predictions, chat, ask)
                          |               ^
                          |          Redis pub/sub (optional, across instances)
                          +--> after broadcast: commentary, innings summary (LLM or template)
```

State is derived from the stored balls. `engine.js` does no I/O, so a restart or a second instance replays the same balls to the same scoreboard. Each ball is inserted, and its over's predictions scored, in one transaction.

## How does a reconnecting fan get missed balls?

1. The client remembers the last `seq` it applied and reconnects with `?since=seq`.
2. The server pages through later balls from the database (500 at a time, waiting for the socket to drain).
3. The final page is read and the socket joins the live room in the same event-loop turn, so no ball can fall between.
4. Every socket records the last `seq` it was sent. It never receives an older one, and if a higher one arrives with a gap (a lost Redis message), the gap is read from the database first.
5. The client also checks: a duplicate is ignored, a gap triggers a reconnect, and 12 seconds of silence (heartbeats come every 5) counts as a dead link. Reconnects use jittered backoff.
6. More than 500 balls behind, the web client loads a fresh snapshot instead of replaying.

Commentary is a separate message. If a fan misses one while disconnected, replayed balls carry the stored line. A line written just after its ball was replayed to a still-catching-up socket can be missed until reload; the score is unaffected.

## How is the AI stopped from inventing stats?

- **Ask the match:** the model never writes an answer. A rule parser picks an intent from a fixed list; only for phrasing it cannot parse is the model asked to pick one, as JSON. Code then fills the answer from the scorecard. Any other text the model returns is discarded, and a player it names must appear in the question.
- The rule parser answers only when it knows every word, so "Dhoni", "powerplay" or "career" is not silently dropped.
- What can still go wrong is choosing the wrong intent: a true number that answers a different question. The parser refuses the cases we found ("second highest", "who hit the most sixes"). This is the area to keep testing.
- **Commentary and summaries:** the model sees only that ball's or innings' facts. Output with a number (digits or words) or a squad name not in the input is replaced by a template. This check cannot catch a false non-numeric claim such as "a lovely cover drive".

## What breaks first at 100,000 fans?

In order, on this design:

1. **Chat fan-out.** It costs messages × fans. If 1% of fans post once every 30 s, that is about 33 messages/s, or 3.3 million socket writes a second. Fix: batch chat every second, sample it, or split fans into rooms.
2. **One Node process writing 100k sockets.** A ball is about 1.1 KB, so each is about 110 MB of egress, roughly 440 Mbit/s at one ball per 2 s, before commentary. Fix: many gateway instances behind a load balancer (planning figure 10–20k sockets each, to be load tested), Redis pub/sub between them, a compact delta format or compression.
3. **Reconnect and refresh storms.** A gateway restart makes its fans reconnect and replay together; open scorecard tabs refetch after each ball. Fix: cache the last few hundred balls and the scorecard in memory or a CDN, add connection admission limits.
4. **SQLite.** It is synchronous on the event loop and local to one host. Prediction bursts before an over and the full-table leaderboard query would stall fan-out. Fix: Postgres for writes, a Redis sorted set for the leaderboard, separate API from gateways.
5. **LLM quotas** do not grow with fans for commentary (one call per ball), but chat moderation and Ask do. Fix: local filter first, moderate asynchronously in batches, cache answers per `(question, seq)`.

The 1-second target has been checked with 50 clients on one machine. It has not been tested at large scale or over the public internet.

## Security

scrypt password hashes; HMAC tokens with expiry; role read from the database on every request; parameterised SQL; 10 KB body limit; rate limits on signup, login, chat and ask; the UI renders user text with `textContent`; a content security policy blocks inline and third-party scripts.

## Failover

With Redis, one instance holds a short lease and runs the simulator. If it dies another takes over, with a gap of a few seconds. If Redis itself is down, no instance bowls; sockets still catch up from the database.
