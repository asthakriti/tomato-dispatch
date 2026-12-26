# Tomato Dispatch

Backend for a food delivery city: orders, payments, rider dispatch, live tracking and support answers.
Node 24, TypeScript, Fastify, Postgres, Redis, BullMQ. The brief is in [req.md](req.md).

**Live:** https://tomato-api-production-9cdbe6a3.up.railway.app ([API docs](https://tomato-api-production-9cdbe6a3.up.railway.app/docs))

[ARCHITECTURE.md](ARCHITECTURE.md) explains the design: how double assignment is prevented, what a late accept does, and how location writes scale.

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

## Order life

| Move | Who | Notes |
| --- | --- | --- |
| PLACED → ACCEPTED | payment webhook | A restaurant can also send it, but only once paid; repeating it is a no-op |
| ACCEPTED → READY | restaurant | Starts dispatch |
| READY → PICKED_UP → DELIVERED | the assigned rider | The order stays READY while a rider is on the way; `rider_id` is set |
| → CANCELLED | customer before READY, restaurant before PICKED_UP | A paid order becomes `REFUND_DUE` |

An admin may make any legal move. Everything else is `409 ILLEGAL_TRANSITION`.
A READY order that no rider could take for 15 minutes (`DISPATCH_GIVE_UP_MS`) is cancelled and marked for refund.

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

The live site runs on Railway's free plan and redeploys on every push to `main`. To set up your own:

```bash
npx @railway/cli login
npx @railway/cli init --name tomato-dispatch
npx @railway/cli add --database postgres
npx @railway/cli add --image redis:7-alpine --service Redis    # no volume: the free plan allows one
npx @railway/cli add --repo <owner>/tomato-dispatch --branch main --service tomato-api \
  -v 'DATABASE_URL=${{Postgres.DATABASE_URL}}' \
  -v 'REDIS_URL=redis://${{Redis.RAILWAY_PRIVATE_DOMAIN}}:6379?family=0' \
  -v PORT=3000 -v JWT_SECRET=<random> -v PAYMENT_WEBHOOK_SECRET=<secret>
npx @railway/cli domain --service tomato-api --port 3000
```

Any host that runs the Dockerfile with Postgres and Redis 6.2+ works. Redis must use `noeviction`, its default. `render.yaml` is a blueprint for Render's paid plans; it has not been deployed.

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
