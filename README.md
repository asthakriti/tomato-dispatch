# Tomato Dispatch

Backend for a food delivery city: orders, payments, rider dispatch, live tracking and support answers.
Node 24, TypeScript, Fastify, Postgres, Redis, BullMQ. The brief is in [req.md](req.md).

## Run it

```bash
npm ci
cp .env.example .env
docker compose up -d --wait postgres redis
npm run dev                  # http://localhost:3000/docs
```

Or everything in containers: `docker compose --profile app up --build`.

```bash
npm test                     # integration tests against real Postgres and Redis
npm run simulate             # 200 orders, 100 moving riders, against the running server
npm run simulate -- --orders 300 --riders 100 --seconds 120
```

The simulator exits 1 on a double assignment, an overfilled rider or an undelivered order.

## How it fits together

```
 HTTP  ──► Order API ──► Postgres (truth: orders, offers, rider load)
              │ READY
              ▼
           BullMQ queue ──► dispatch worker ──► Redis GEO: who is near?
                                   │            Postgres: reserve a slot, write the offer
 rider pings ──► Redis (GEO + last seen + pub/sub) ──► SSE gateway ──► customer
```

One deployable. `ROLE=all` runs everything; `ROLE=api` and `ROLE=worker` split it, and either can run many copies.

| Module | Job |
| --- | --- |
| `modules/orders.ts` | Creation, idempotency, the state machine |
| `modules/queue.ts`, `modules/dispatch.ts` | Queue, offers, accept/expire, sweep, batching, surge |
| `modules/locations.ts` | Pings, nearest riders, offline detection |
| `modules/tracking.ts`, `modules/eta.ts` | SSE and ETA |
| `modules/payments.ts` | Webhook signature and replay handling |
| `modules/support.ts`, `modules/delays.ts` | Support answers and delay classification |

## Order life

| Move | Who | Notes |
| --- | --- | --- |
| PLACED → ACCEPTED | payment webhook | A restaurant can also send it, but only once paid; repeating it is a no-op |
| ACCEPTED → READY | restaurant | Starts dispatch |
| READY → PICKED_UP → DELIVERED | the assigned rider | The order stays READY while a rider is on the way; `rider_id` is set |
| → CANCELLED | customer before READY, restaurant before PICKED_UP | A paid order becomes `REFUND_DUE` |

An admin may make any legal move. Everything else is `409 ILLEGAL_TRANSITION`.
A READY order that no rider could take for 15 minutes (`DISPATCH_GIVE_UP_MS`) is cancelled and marked for refund.

## Design questions

**How is double assignment prevented?** Three layers, all in Postgres:

1. Every dispatch, accept, expiry and cancel locks the order row first, so for one order they happen one at a time.
2. An offer reserves the rider's slot when it is made: `UPDATE riders SET load = load + 1 WHERE load < capacity`. Accepting keeps the slot; expiry, rejection, cancellation and delivery free it. Parallel offers cannot promise more than a rider can carry.
3. Partial unique indexes allow one PENDING and one ACCEPTED offer per order, and `CHECK (load <= capacity)` guards the counter. If the code were wrong, the database would refuse.

The queue is only a trigger. Running a job twice, or never, is safe.

**What if a rider accepts after the timeout?** They get `409 OFFER_EXPIRED`. The deadline is compared with the database clock inside the locked transaction, so it holds even if the expiry job has not run yet. The order moves to the next nearest rider, and the late rider is not offered it again for a minute.

**What if the process dies after READY but before queueing?** `next_dispatch_at` is written in the same transaction as READY. A sweep every second finds due orders and overdue offers.

**How do location writes scale?** A ping is one pipelined Redis round trip (GEOADD, ZADD last-seen, SET, PUBLISH) and never touches Postgres. 10,000 riders pinging every 5 seconds is 2,000 pings/s. Beyond one Redis, split the keys by city: queries never cross cities. Staleness is checked on every nearest-rider query, so a rider silent for 60 seconds is skipped even before the sweep removes them.

**What happens when riders run out?** The sweep does one supply check per area of about 1 km and sends only as many orders to dispatch as there are free slots, oldest first. Its cost does not grow with every waiting order.

## Tracking

`GET /api/orders/:id/track` is Server-Sent Events. Use a Bearer header, or `?token=` for the browser's `EventSource`.
Events are `snapshot`, `status`, `assigned`, `location` and `eta` (every 10 seconds). Each carries the full state:

```json
{"type":"location","order_id":"…","status":"PICKED_UP","rider_id":"…","rider_location":{"lat":12.97,"lng":77.59,"updated_at":"…","online":true},"eta_seconds":412,"eta_at":"…","at":"…"}
```

ETA is remaining preparation + rider to restaurant + pickup + restaurant to customer + handover. Distances are straight-line × 1.3 at 6.5 m/s. It does not use road routing, nor add time for another order the rider delivers first.

## Payments

`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`

Wrong, missing or older-than-5-minutes signatures get 401. A repeated event id returns 200 with `duplicate: true` and changes nothing. The amount must equal the order total, otherwise 422. `POST /api/payments/mock/pay` plays the provider when `MOCK_PAYMENTS=true`.

## Support

`POST /api/support/ask` with `{"question": "...", "order_id": "..."}` (`order_id` optional).

With a Claude credential, `claude-opus-5-6` answers through three read-only tools limited to the caller's own orders. The reply must state the status it claims. If that differs from what the tools returned, or the model fails or refuses, the answer comes from a rule-based responder using the same tools. The `status` field is always copied from the database, and `engine` says who answered.

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

With `ant auth login`, also set `AI_SUPPORT=on`; a key is picked up by itself. This model needs 30-day data retention on the Anthropic organization. Server-side refusal fallbacks are on.

Ops: `GET /api/ops/delays` groups late orders by reason, `GET /api/ops/orders/:id/delay` explains one.

## Bonus features

- **Batching:** a rider already collecting from the same restaurant for a drop within 2 km gets the second order, unless they are over 1 km further away than the nearest rider.
- **Surge:** when waiting orders outnumber free slots nearby, the search radius grows at once and batching accepts longer detours. `GET /api/ops/dispatch` shows the backlog.
- **Rate limiting:** per signed-in user, or per IP when anonymous, with `X-RateLimit-*` headers. Stricter on support and sign-in. Counted per instance.

## Deploy

`render.yaml` is a Render blueprint: New → Blueprint → choose the repository. Any host that runs the Dockerfile with Postgres and Redis 6.2+ works. Redis must use `noeviction`.

| Variable | |
| --- | --- |
| `DATABASE_URL`, `REDIS_URL` | Required |
| `JWT_SECRET` | Required, 32+ characters |
| `PAYMENT_WEBHOOK_SECRET` | Required; `whsec_aiopen_r2_test` for the evaluation |
| `EVAL_ENABLED` | `true` enables `POST /api/eval/actors`. It hands out tokens to anyone, so turn it off after the evaluation |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Seeds the admin account |
| `TRUST_PROXY_HOPS` | Proxies in front of the app, default 1. Use 0 when exposed directly |

`src/config.ts` lists the rest.

## Known limits

- There is no menu service, so item prices come from the client.
- Refunds are marked `REFUND_DUE`, not sent to a provider.
- An order whose rider goes offline after accepting is reported as `RIDER_OFFLINE`, not reassigned.
