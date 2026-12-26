# Architecture

How the system works and why. For setup and API usage see [README.md](README.md).

## Overview

```
 HTTP  ──► Order API ──► Postgres (truth: orders, offers, rider load)
              │ READY
              ▼
           BullMQ queue ──► dispatch worker ──► Redis GEO: who is near?
                                   │            Postgres: reserve a slot, write the offer
 rider pings ──► Redis (GEO + last seen + pub/sub) ──► SSE gateway ──► customer
```

One deployable with separate modules. `ROLE=all` runs everything; `ROLE=api` and `ROLE=worker` split it, and either can run several copies.

| File | Job |
| --- | --- |
| `src/app.ts` | Routes, validation, auth, rate limits, error format, OpenAPI |
| `src/db/schema.sql` | Tables, and the constraints that back the guarantees below |
| `src/db/pool.ts` | Connection pool, transactions with deadlock retry, migration |
| `src/modules/orders.ts` | Order creation, idempotency, state machine |
| `src/modules/queue.ts` | The BullMQ queue and its job types |
| `src/modules/dispatch.ts` | Offers, accept, reject, expiry, sweep, batching, surge |
| `src/modules/locations.ts` | Pings, nearest riders, offline detection |
| `src/modules/tracking.ts`, `eta.ts` | SSE streams and the ETA |
| `src/modules/payments.ts` | Webhook signature, replay handling |
| `src/modules/support.ts`, `delays.ts` | Support answers, delay classification |

**Postgres holds the truth; Redis holds what can be rebuilt.** If Redis is wiped, riders reappear with their next ping and the sweep queues waiting orders again.

## Life of an order

1. `POST /api/orders` inserts the order as PLACED. A unique constraint on `(customer_id, idempotency_key)` decides between concurrent duplicates.
2. The payment webhook verifies the signature and, in one transaction, records the event id, marks the order paid and moves it to ACCEPTED.
3. The restaurant sets READY. The same transaction writes `next_dispatch_at`; after commit a dispatch job is queued. The HTTP request does no dispatch work.
4. The worker finds online riders near the restaurant, reserves a slot on the best one and creates an offer that lasts 30 seconds.
5. The rider accepts. `rider_id` is set and the order stays READY until they collect it.
6. PICKED_UP, then DELIVERED, which frees the slot.

Legal moves and the roles allowed to make them are one table, `TRANSITIONS` in `orders.ts`. Anything not in it is rejected.

## Preventing double assignment

Three layers, all in Postgres:

1. **One order, one thing at a time.** Dispatch, accept, reject, expiry, cancel and status changes all start with `SELECT ... FOR UPDATE` on the order row.
2. **Slots are reserved when the offer is made.** `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity` is a single conditional write, so parallel offers cannot promise more than a rider can carry. Accepting keeps the slot. Expiry, rejection, cancellation and delivery free it.
3. **The database refuses bad states.** Partial unique indexes allow one PENDING and one ACCEPTED offer per order, and `CHECK (load >= 0 AND load <= capacity)` guards the counter.

Locks are taken in the order orders → offers → riders. Two dispatches can still meet on rider rows, so `withTx` retries on deadlock.

The queue is only a trigger. A job that runs twice finds an offer already pending and stops; a job that never runs is replaced by the sweep.

## Accepting after the timeout

The rider gets `409 OFFER_EXPIRED`. `acceptOffer` compares `expires_at` with the database clock while holding the order lock, so the answer is right even if the expiry job has not run yet. The order goes to the next nearest rider, and the late rider is not offered it again for a minute from when that offer was made. Repeating a successful accept returns the same result, so client retries are safe.

## Location writes

A ping is one pipelined Redis round trip: `GEOADD` (position), `ZADD` (last seen), `SET` (latest point) and `PUBLISH` (trackers). It never touches Postgres.

10,000 riders pinging every 5 seconds is 2,000 pings per second, or 8,000 simple commands. Past one Redis, split the keys by city, since a search never crosses cities.

Every nearest-rider search checks last-seen times, so a rider silent for 60 seconds is skipped at once. The sweep then removes them with a Lua script, which is atomic so that a ping arriving meanwhile is not lost.

## The sweep

Every second each worker:

- removes silent riders,
- closes overdue offers whose expiry job was lost,
- sends waiting orders to dispatch,
- cancels and marks for refund any order READY for 15 minutes without a rider.

Waiting orders are grouped into areas of about 1 km. Each area gets one supply check, and only as many orders as it has free slots are dispatched, oldest first. An earlier version retried every waiting order separately. Under load that did the most work exactly when no rider was free, and saturated the process.

## Choosing a rider

Nearest first, within 5 km, among online riders with a free slot.

- **Batching:** a rider already collecting from the same restaurant, for a drop within 2 km, goes first unless they are over 1 km further away than the nearest rider.
- **Surge:** when waiting orders outnumber free slots nearby, the radius grows by half and batching accepts 2.5 km. The radius also grows the longer an order waits, up to 10 km.

## Tracking and ETA

Each process keeps one Redis subscription connection and fans messages out in memory. Location events use the order already held by the stream, so a ping costs no database query. Order changes and a 10 second tick re-read Postgres, which also repairs a missed message. The stream subscribes before it reads, leaving no gap.

ETA adds the remaining legs: preparation, rider to restaurant, pickup, restaurant to customer, handover. Distance is straight-line × 1.3 at 6.5 m/s.

## Payments

The HMAC covers the raw bytes, so the webhook route skips JSON parsing until the signature passes. Comparison is constant-time and timestamps older than 5 minutes are refused. The event id is a primary key: a replay inserts nothing and changes nothing. A wrong amount rolls the whole transaction back.

## Support answers

Three read-only tools, limited to the caller's own orders, feed two responders. With a Claude credential the model answers; otherwise, or if it fails, a rule-based responder does. A model reply must state the status it claims, and it is discarded if that differs from the tool result. The `status` field in the response is always copied from the database. Delay reasons come from rules over stage timestamps, not from a model.

## Trade-offs

- **SSE, not WebSocket:** tracking only flows one way, and SSE is plain HTTP.
- **Row locks, not a Redis lock:** the lock and the data commit together, so there is no lock expiry to reason about.
- **Rate limits are counted per instance:** a shared counter would add a Redis round trip to every ping. With N instances the effective limit is up to N times higher.
- **Not built:** menu service (prices come from the client), real refunds, road routing, and reassignment when a rider goes offline after accepting.
