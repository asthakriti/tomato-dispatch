import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { LogController, type FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { config } from './config.js';
import { pool, withTx } from './db/pool.js';
import { checkPassword, hashPassword, signToken, verifyToken, type Actor, type Role } from './lib/auth.js';
import { AppError, badRequest, conflict, forbidden, unauthorized } from './lib/errors.js';
import { scatter } from './lib/geo.js';
import { redis } from './lib/redis.js';
import { analyseDelay, delayOverview } from './modules/delays.js';
import { acceptOffer, listOffers, rejectOffer, surgeReport } from './modules/dispatch.js';
import { onlineCount, recordPing } from './modules/locations.js';
import { changeStatus, createOrder, DEFAULT_ITEM_PRICE, getVisibleOrder, listOrders, present } from './modules/orders.js';
import { handleWebhook, signPayload, verifySignature } from './modules/payments.js';
import { askSupport } from './modules/support.js';
import { closeTracking, streamOrder } from './modules/tracking.js';

declare module 'fastify' {
  interface FastifyRequest { actor: Actor | null }
}

const Uuid = Type.String({ format: 'uuid' });
// Redis GEO follows EPSG:3857, which stops at about 85 degrees.
const Point = Type.Object({ lat: Type.Number({ minimum: -85, maximum: 85 }), lng: Type.Number({ minimum: -180, maximum: 180 }) });
const ErrorBody = Type.Object({
  error: Type.Object({ code: Type.String(), message: Type.String(), details: Type.Optional(Type.Any()), request_id: Type.String() }),
}, { description: 'Error' });
const StatusEnum = Type.Enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']);
const OrderBody = Type.Object({
  id: Type.String(), status: Type.String(), total: Type.Number(),
}, { additionalProperties: true, description: 'Order with items, rider, rider_location, eta_seconds and stage timestamps' });
const Session = Type.Object({ id: Type.String(), role: Type.String(), token: Type.String() }, { description: 'Signed in' });
const IdParams = Type.Object({ id: Uuid });
const secured = [{ bearer: [] }];

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: config.logLevel,
    },
    // Believe X-Forwarded-For only from the proxies we actually sit behind; the rate limiter uses this address.
    logController: new LogController({ disableRequestLogging: true }), // replaced by the single line per request below
    trustProxy: (_address: string, hop: number) => hop < config.trustProxyHops,
    bodyLimit: 256 * 1024,
    forceCloseConnections: true,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  }).withTypeProvider<TypeBoxTypeProvider>();

  // ------------------------------------------------------ errors and auth

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown[]; validationContext?: string; code?: string }, req, reply) => {
    let e: AppError;
    if (err instanceof AppError) e = err;
    else if (err.validation) {
      e = new AppError(400, 'VALIDATION_ERROR', err.message, (err.validation as { instancePath: string; message?: string }[])
        .map((v) => ({ in: err.validationContext, path: v.instancePath || '/', message: v.message })));
    } else if (err.statusCode === 429) e = new AppError(429, 'RATE_LIMITED', err.message);
    else if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) e = new AppError(err.statusCode, 'BAD_REQUEST', err.message);
    else {
      req.log.error(err);
      e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
    }
    reply.status(e.statusCode).send({ error: { code: e.code, message: e.message, details: e.details, request_id: req.id } });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } });
  });

  app.addHook('onResponse', async (req, reply) => {
    const ms = Math.round(reply.elapsedTime);
    // Location pings and offer polls are most of the traffic; log them only when something is off.
    const chatty = req.routeOptions.url?.startsWith('/api/riders/') && reply.statusCode < 400 && ms < 1000;
    // The path only: the tracking stream may carry its token in the query string.
    if (!chatty) req.log.info({ method: req.method, path: req.url.split('?')[0], status: reply.statusCode, ms }, 'request');
  });

  app.decorateRequest('actor', null);
  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    let token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    // Browsers' EventSource cannot send headers, so this one route also reads ?token=.
    if (!token && req.routeOptions.url === '/api/orders/:id/track') token = (req.query as { token?: string }).token;
    if (token) req.actor = verifyToken(token);
  });
  const allow = (...roles: Role[]) => async (req: FastifyRequest) => {
    if (!req.actor) throw unauthorized();
    if (roles.length && !roles.includes(req.actor.role)) throw forbidden(`This needs the role: ${roles.join(' or ')}`);
  };
  const isRider = async (req: FastifyRequest) => {
    if (!req.actor) throw unauthorized();
    if (req.actor.role !== 'rider' || req.actor.id !== (req.params as { id: string }).id) throw forbidden('Riders can only act for themselves');
  };

  await app.register(rateLimit, {
    global: true, max: config.rateLimit, timeWindow: 60_000, cache: 20_000, // counted per instance: a Redis round trip on every ping would double their cost
    keyGenerator: (req) => req.actor?.id ?? req.ip,
  });
  const limited = (max: number) => ({ rateLimit: { max, timeWindow: 60_000 } });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Dispatch API', version: '1.0.0',
        description: 'Orders, dispatch and live tracking. All errors look like `{"error": {"code", "message", "details", "request_id"}}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // -------------------------------------------------------------- health

  app.get('/', { schema: { hide: true } }, (_req, reply) => reply.redirect('/docs'));
  app.get('/health', { schema: { tags: ['ops'], summary: 'Liveness and dependencies' }, config: { rateLimit: false } }, async (_req, reply) => {
    const [pg, rd] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
    const ok = pg.status === 'fulfilled' && rd.status === 'fulfilled';
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', postgres: pg.status === 'fulfilled', redis: rd.status === 'fulfilled' });
  });

  // ---------------------------------------------------------------- auth

  app.post('/api/auth/register', {
    config: limited(config.authRateLimit),
    schema: {
      tags: ['auth'], summary: 'Create a customer, restaurant or rider account',
      description: 'Restaurants must send `location`. For customers it is the default drop-off. Admins are seeded from the environment, never registered.',
      body: Type.Object({
        role: Type.Enum(['customer', 'restaurant', 'rider']),
        name: Type.String({ minLength: 1, maxLength: 100 }),
        email: Type.String({ format: 'email', maxLength: 200 }),
        password: Type.String({ minLength: 8, maxLength: 200 }),
        location: Type.Optional(Point),
      }),
      response: { 201: Session, '4xx': ErrorBody },
    },
  }, async (req, reply) => {
    const { role, name, email, password, location } = req.body;
    if (role === 'restaurant' && !location) throw badRequest('VALIDATION_ERROR', 'A restaurant needs a location');
    const hash = await hashPassword(password);
    const id = await withTx(async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (email) DO NOTHING RETURNING id`,
        [role, name, email.toLowerCase(), hash, location?.lat ?? null, location?.lng ?? null]);
      if (!rows[0]) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      if (role === 'rider') await tx.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [rows[0].id]);
      return rows[0].id;
    });
    return reply.status(201).send({ id, role, token: signToken({ id, role: role as Role }) });
  });

  app.post('/api/auth/login', {
    config: limited(config.authRateLimit),
    schema: {
      tags: ['auth'], summary: 'Get a token',
      body: Type.Object({ email: Type.String({ maxLength: 200 }), password: Type.String({ maxLength: 200 }) }),
      response: { 200: Session, '4xx': ErrorBody },
    },
  }, async (req) => {
    const { rows } = await pool.query<{ id: string; role: Role; password_hash: string | null }>(
      'SELECT id, role, password_hash FROM users WHERE email = $1', [req.body.email.toLowerCase()]);
    const u = rows[0];
    if (!u?.password_hash || !(await checkPassword(req.body.password, u.password_hash))) throw unauthorized('Wrong email or password');
    return { id: u.id, role: u.role, token: signToken(u) };
  });

  // -------------------------------------------------------------- orders

  app.post('/api/orders', {
    onRequest: allow('customer'),
    schema: {
      tags: ['orders'], summary: 'Place an order', security: secured,
      description: `Repeating a request with the same Idempotency-Key returns the first order (200, \`Idempotent-Replayed: true\`); the same key with a different body is a 409. \`price\` defaults to ${DEFAULT_ITEM_PRICE} and \`dropoff\` to the customer's saved location.`,
      headers: Type.Object({ 'idempotency-key': Type.String({ minLength: 1, maxLength: 200 }) }),
      body: Type.Object({
        restaurant_id: Uuid,
        items: Type.Array(Type.Object({
          name: Type.String({ minLength: 1, maxLength: 200 }),
          quantity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          price: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
        }), { minItems: 1, maxItems: 50 }),
        dropoff: Type.Optional(Point),
      }),
      response: { 200: OrderBody, 201: OrderBody, '4xx': ErrorBody },
    },
  }, async (req, reply) => {
    const { order, replayed } = await createOrder(req.actor!, req.headers['idempotency-key'], req.body);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(replayed ? 200 : 201).send(await present(order));
  });

  app.get('/api/orders', {
    onRequest: allow(),
    schema: { tags: ['orders'], summary: 'Your 50 most recent orders', security: secured, response: { 200: Type.Object({ orders: Type.Array(OrderBody) }), '4xx': ErrorBody } },
  }, async (req) => ({ orders: await Promise.all((await listOrders(req.actor!, 50)).map(present)) }));

  app.get('/api/orders/:id', {
    onRequest: allow(),
    schema: { tags: ['orders'], summary: 'One order with live ETA', security: secured, params: IdParams, response: { 200: OrderBody, '4xx': ErrorBody } },
  }, async (req) => present(await getVisibleOrder(req.actor!, req.params.id)));

  app.post('/api/orders/:id/status', {
    onRequest: allow(),
    schema: {
      tags: ['orders'], summary: 'Move an order to its next state', security: secured, params: IdParams,
      description: [
        'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Anything else is `409 ILLEGAL_TRANSITION`.',
        '- ACCEPTED happens automatically when payment succeeds; a restaurant repeating it is a no-op.',
        '- READY: the restaurant. This starts dispatch.',
        '- PICKED_UP, DELIVERED: the assigned rider.',
        '- CANCELLED: the customer before READY, the restaurant before PICKED_UP.',
        '- An admin may make any legal move.',
      ].join('\n'),
      body: Type.Object({ status: StatusEnum, reason: Type.Optional(Type.String({ maxLength: 500 })) }),
      response: { 200: OrderBody, '4xx': ErrorBody },
    },
  }, async (req) => present(await changeStatus(req.actor!, req.params.id, req.body.status, req.body.reason)));

  app.get('/api/orders/:id/track', {
    onRequest: allow(),
    schema: {
      tags: ['tracking'], summary: 'Live tracking (Server-Sent Events)', security: secured, params: IdParams,
      description: 'Events: `snapshot`, `status`, `assigned`, `location`, `eta`. Each has `{type, order_id, status, rider_id, rider_location, eta_seconds, eta_at, at}`. Send the token as a Bearer header or `?token=`. The stream ends when the order is delivered or cancelled.',
      querystring: Type.Object({ token: Type.Optional(Type.String()) }),
    },
  }, async (req, reply) => {
    await getVisibleOrder(req.actor!, req.params.id);
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    reply.raw.write('retry: 3000\n\n');
    await streamOrder(reply.raw, req.params.id).catch((e: Error) => { req.log.error(e); reply.raw.destroy(); });
  });

  // -------------------------------------------------------------- riders

  app.post('/api/riders/:id/location', {
    onRequest: isRider,
    schema: {
      tags: ['riders'], summary: 'Location ping, expected every 5 seconds', security: secured, params: IdParams, body: Point,
      response: { 200: Type.Object({ rider_id: Type.String(), lat: Type.Number(), lng: Type.Number(), recorded_at: Type.String() }), '4xx': ErrorBody },
    },
  }, async (req) => {
    const loc = await recordPing(req.params.id, req.body);
    return { rider_id: req.params.id, lat: loc.lat, lng: loc.lng, recorded_at: new Date(loc.at).toISOString() };
  });

  app.get('/api/riders/:id/offers', {
    onRequest: isRider,
    schema: {
      tags: ['riders'], summary: 'Open offers for this rider', security: secured, params: IdParams,
      response: { 200: Type.Object({ offers: Type.Array(Type.Object({ offer_id: Type.String(), order_id: Type.String() })) }), '4xx': ErrorBody },
    },
  }, async (req) => ({ offers: await listOffers(req.params.id) }));

  const OfferParams = Type.Object({ id: Uuid, offerId: Uuid });
  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: isRider,
    schema: {
      tags: ['riders'], summary: 'Accept an offer within 30 seconds', security: secured, params: OfferParams,
      description: 'After the deadline this is `409 OFFER_EXPIRED`. Repeating a successful accept returns the same result.',
      response: { 200: Type.Object({ offer_id: Type.String(), order_id: Type.String(), status: Type.String(), order: OrderBody }), '4xx': ErrorBody },
    },
  }, async (req) => {
    const order = await acceptOffer(req.actor!, req.params.offerId);
    return { offer_id: req.params.offerId, order_id: order.id, status: 'ACCEPTED', order: await present(order) };
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    onRequest: isRider,
    schema: {
      tags: ['riders'], summary: 'Decline an offer so it moves on at once', security: secured, params: OfferParams,
      response: { 200: Type.Object({ offer_id: Type.String(), status: Type.String() }), '4xx': ErrorBody },
    },
  }, async (req) => {
    await rejectOffer(req.actor!, req.params.offerId);
    return { offer_id: req.params.offerId, status: 'REJECTED' };
  });

  // ------------------------------------------------------------ payments

  await app.register(async (scope) => {
    // The signature covers the exact bytes, so this scope keeps the body raw.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.post('/api/payments/webhook', {
      schema: {
        tags: ['payments'], summary: 'Signed payment events',
        description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, at most 5 minutes old. Body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. A repeated event id returns `duplicate: true` and changes nothing.',
      },
    }, async (req) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const header = req.headers['x-signature'];
      verifySignature(Array.isArray(header) ? header[0] : header, raw);
      return handleWebhook(raw);
    });
  });

  if (config.mockPayments) {
    app.post('/api/payments/mock/pay', {
      onRequest: allow('customer'),
      schema: {
        tags: ['payments'], summary: 'Mock provider: pay for an order',
        description: 'Stands in for the payment provider: signs a payment.succeeded event and posts it to the webhook.', security: secured,
        body: Type.Object({ order_id: Uuid }),
      },
    }, async (req, reply) => {
      const order = await getVisibleOrder(req.actor!, req.body.order_id);
      const payload = JSON.stringify({ id: `evt_mock_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
      const res = await app.inject({
        method: 'POST', url: '/api/payments/webhook', payload,
        headers: { 'content-type': 'application/json', 'x-signature': signPayload(payload) },
      });
      return reply.status(res.statusCode).send(res.json());
    });
  }

  // ------------------------------------------------------------- support

  app.post('/api/support/ask', {
    onRequest: allow(), config: limited(config.supportRateLimit),
    schema: {
      tags: ['support'], summary: 'Ask about an order', security: secured,
      description: 'Without `order_id`, your most recent active order is used. `status` always comes from the database.',
      body: Type.Object({ question: Type.String({ minLength: 1, maxLength: 1000 }), order_id: Type.Optional(Uuid) }),
      response: { 200: Type.Object({ answer: Type.String() }, { additionalProperties: true }), '4xx': ErrorBody },
    },
  }, async (req) => askSupport(req.actor!, req.body.question, req.body.order_id));

  // ----------------------------------------------------------------- ops

  app.get('/api/ops/delays', { onRequest: allow('admin'), schema: { tags: ['ops'], summary: 'Late orders of the last 24 hours by reason', security: secured } },
    () => delayOverview());
  app.get('/api/ops/orders/:id/delay', { onRequest: allow('admin', 'restaurant'), schema: { tags: ['ops'], summary: 'Delay classification for one order', security: secured, params: IdParams } },
    async (req) => {
      const o = await getVisibleOrder(req.actor!, req.params.id);
      return { order_id: o.id, status: o.status, ...(await analyseDelay(o)) };
    });
  app.get('/api/ops/dispatch', { onRequest: allow('admin'), schema: { tags: ['ops'], summary: 'Waiting orders, open offers and riders online', security: secured } },
    async () => ({ ...(await surgeReport()), riders_online: await onlineCount() }));

  // ---------------------------------------------------------- test hooks

  if (config.evalEnabled) {
    const Count = (maximum: number) => Type.Optional(Type.Integer({ minimum: 0, maximum }));
    app.post('/api/eval/actors', {
      schema: {
        tags: ['eval'], summary: 'Create test actors with tokens (EVAL_ENABLED only)',
        description: 'Restaurants are placed within 50 m of `near`, customers within 3 km. Riders start online 1.5 to 2.5 km away and go offline after 60 seconds unless they ping.',
        body: Type.Object({
          riders: Count(1000), restaurants: Count(200), customers: Count(1000),
          near: Type.Optional(Point), rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        }),
      },
    }, async (req, reply) => {
      const { riders = 0, restaurants = 0, customers = 0, near = { lat: 12.9716, lng: 77.5946 }, rider_capacity = 2 } = req.body;
      const result = await withTx(async (tx) => {
        const make = async (role: Role, n: number, place: () => { lat: number; lng: number }) => {
          const spots = Array.from({ length: n }, place);
          const { rows } = await tx.query<{ id: string }>(
            `INSERT INTO users (role, name, lat, lng) SELECT $1, 'eval ' || $1, a, b FROM unnest($2::float8[], $3::float8[]) AS t(a, b) RETURNING id`,
            [role, spots.map((s) => s.lat), spots.map((s) => s.lng)]);
          return rows.map((r) => ({ id: r.id, token: signToken({ id: r.id, role }) }));
        };
        const out = {
          riders: (await make('rider', riders, () => near)).map((r) => ({ ...r, capacity: rider_capacity })),
          restaurants: await make('restaurant', restaurants, () => scatter(near, 50)),
          customers: await make('customer', customers, () => scatter(near, 3000)),
        };
        await tx.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [out.riders.map((r) => r.id), rider_capacity]);
        return out;
      });
      // A ring, so a rider the test positions near the restaurant is always closer than one it left alone.
      await Promise.all(result.riders.map((r) => {
        const d = 1500 + Math.random() * 1000;
        const t = Math.random() * 2 * Math.PI;
        return recordPing(r.id, {
          lat: Math.max(-85, Math.min(85, near.lat + (d * Math.cos(t)) / 111_320)),
          lng: Math.max(-180, Math.min(180, near.lng + (d * Math.sin(t)) / (111_320 * Math.max(0.05, Math.cos((near.lat * Math.PI) / 180))))),
        });
      }));
      return reply.status(201).send(result);
    });
  }

  app.addHook('preClose', async () => closeTracking());
  await app.ready();
  return app;
}

export async function seedAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  if (config.adminPassword.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)]);
}
