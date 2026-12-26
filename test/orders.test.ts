import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, type Actors, type Stack } from './helpers.js';

let s: Stack;
let a: Actors;
const near = { lat: 12.97, lng: 77.59 };
beforeAll(async () => { s = await startStack('orders'); a = await s.actors(near, 1, 2, 2); });
afterAll(() => s.stop());
const [c1, c2] = [() => a.customers[0]!, () => a.customers[1]!];
const [r1, r2] = [() => a.restaurants[0]!, () => a.restaurants[1]!];

describe('auth and validation', () => {
  it('registers, logs in and refuses bad credentials', async () => {
    const u = { role: 'customer', name: 'Ada', email: 'Ada@example.com', password: 'correct horse' };
    expect((await s.call('POST', '/api/auth/register', undefined, u)).status).toBe(201);
    expect((await s.call('POST', '/api/auth/register', undefined, u)).status).toBe(409);
    expect((await s.call('POST', '/api/auth/login', undefined, { email: 'ada@example.com', password: 'correct horse' })).body.token).toBeTruthy();
    expect((await s.call('POST', '/api/auth/login', undefined, { email: 'ada@example.com', password: 'wrong' })).status).toBe(401);
    expect((await s.call('POST', '/api/auth/register', undefined, { ...u, email: 'x@example.com', role: 'admin' })).status).toBe(400);
  });
  it('uses one error format everywhere', async () => {
    const o = (await s.place(c1(), r1())).body;
    const results = [
      [401, await s.call('GET', `/api/orders/${o.id}`)],
      [401, await s.call('GET', `/api/orders/${o.id}`, 'not.a.token')],
      [403, await s.call('GET', `/api/orders/${o.id}`, c2().token)],
      [403, await s.place(r1(), r1())],
      [403, await s.ping(c1(), 1, 1)],
      [403, await s.call('GET', '/api/ops/delays', c1().token)],
      [404, await s.call('GET', `/api/orders/${randomUUID()}`, c1().token)],
      [404, await s.call('GET', '/api/nope')],
      [400, await s.call('GET', '/api/orders/123', c1().token)],
      [400, await s.call('POST', '/api/orders', c1().token, { restaurant_id: r1().id, items: [{ name: 'x' }] })],
      [400, await s.place(c1(), r1(), undefined, { items: [] })],
      [400, await s.place(c1(), r1(), undefined, { items: [{ name: 'x', quantity: -1 }] })],
      [400, await s.call('POST', '/api/orders', c1().token, '{bad', { 'idempotency-key': 'k' })],
      [400, await s.call('POST', `/api/riders/${a.riders[0]!.id}/location`, a.riders[0]!.token, { lat: 200, lng: 0 })],
      [400, await s.call('POST', `/api/riders/${a.riders[0]!.id}/location`, a.riders[0]!.token, { lat: '1', lng: 0 })],
    ] as const;
    for (const [status, res] of results) {
      expect(res.status, JSON.stringify(res.body)).toBe(status);
      expect(res.body).toEqual({ error: expect.objectContaining({ code: expect.any(String), message: expect.any(String), request_id: expect.any(String) }) });
    }
  });
  it('serves OpenAPI docs', async () => {
    expect((await fetch(`${s.url}/docs`)).status).toBe(200);
    const paths = Object.keys((await s.call('GET', '/docs/json')).body.paths);
    expect(paths).toEqual(expect.arrayContaining(['/api/orders', '/api/orders/{id}/track', '/api/payments/webhook', '/api/riders/{id}/offers/{offerId}/accept']));
  });
});

describe('idempotent creation', () => {
  it('creates one order for 20 concurrent requests with one key', async () => {
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 20 }, () => s.place(c1(), r1(), key)));
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    expect(all[0]!.body).toMatchObject({ status: 'PLACED', total: 160 });
  });
  it('rejects a reused key with a different body, and scopes keys per customer', async () => {
    const key = randomUUID();
    const first = await s.place(c1(), r1(), key);
    expect((await s.place(c1(), r2(), key)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await s.place(c2(), r1(), key)).body.id).not.toBe(first.body.id);
  });
});

describe('state machine', () => {
  it('rejects every illegal jump and leaves the order alone', async () => {
    const o = (await s.place(c1(), r1())).body;
    const admin = { id: randomUUID(), token: s.signToken({ id: randomUUID(), role: 'admin' }) };
    for (const to of ['PLACED', 'READY', 'PICKED_UP', 'DELIVERED']) expect((await s.setStatus(o.id, admin, to)).body.error.code).toBe('ILLEGAL_TRANSITION');
    expect((await s.setStatus(o.id, r1(), 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    await s.pay(o);
    for (const to of ['PLACED', 'PICKED_UP', 'DELIVERED']) expect((await s.setStatus(o.id, admin, to)).status).toBe(409);
    expect((await s.call('GET', `/api/orders/${o.id}`, c1().token)).body.status).toBe('ACCEPTED');
    expect((await s.setStatus(o.id, c1(), 'READY')).status).toBe(403);
    expect((await s.setStatus(o.id, r2(), 'READY')).status).toBe(403);
  });
  it('lets a customer cancel before READY only, and marks the refund', async () => {
    const o = (await s.place(c1(), r1())).body;
    await s.pay(o);
    const done = await s.setStatus(o.id, c1(), 'CANCELLED');
    expect(done.body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
    expect((await s.setStatus(o.id, r1(), 'READY')).status).toBe(409);
    const late = await s.ready(c1(), r1());
    expect((await s.setStatus(late.id, c1(), 'CANCELLED')).status).toBe(409);
    expect((await s.setStatus(late.id, r1(), 'CANCELLED')).status).toBe(200);
  });
});

describe('payment webhook', () => {
  const event = (o: { id: string; total: number }, id: string = randomUUID()) => ({ id, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const status = async (id: string) => (await s.call('GET', `/api/orders/${id}`, c1().token)).body.status;

  it('rejects forged, tampered, stale and unsigned events', async () => {
    const o = (await s.place(c1(), r1())).body;
    const raw = JSON.stringify(event(o));
    const good = s.signPayload(raw);
    const old = s.signPayload(raw, Math.floor(Date.now() / 1000) - 3600);
    for (const sig of ['', 'garbage', 't=1', good.replace(/v1=./, 'v1=x'), `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`, old]) {
      expect((await s.call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sig })).status, sig).toBe(401);
    }
    expect((await s.call('POST', '/api/payments/webhook', undefined, raw)).status).toBe(401);
    expect((await s.call('POST', '/api/payments/webhook', undefined, raw.replace(':160', ':161'), { 'x-signature': good })).status).toBe(401);
    expect(await status(o.id)).toBe('PLACED');
  });
  it('applies one event once, even when delivered 10 times at once', async () => {
    const o = (await s.place(c1(), r1())).body;
    const e = event(o);
    const all = await Promise.all(Array.from({ length: 10 }, () => s.webhook(e)));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(all.filter((r) => !r.body.duplicate)).toHaveLength(1);
    expect(await status(o.id)).toBe('ACCEPTED');
    const { rows } = await s.pool.query(`SELECT count(*)::int n FROM order_events WHERE order_id = $1 AND to_status = 'ACCEPTED'`, [o.id]);
    expect(rows[0].n).toBe(1);
  });
  it('refuses a wrong amount and still accepts the corrected event', async () => {
    const o = (await s.place(c1(), r1())).body;
    const e = event(o);
    expect((await s.webhook({ ...e, data: { ...e.data, amount: 1 } })).status).toBe(422);
    expect(await status(o.id)).toBe('PLACED');
    expect((await s.webhook(e)).status).toBe(200);
    expect(await status(o.id)).toBe('ACCEPTED');
  });
  it('marks a payment for a cancelled order as refundable', async () => {
    const o = (await s.place(c1(), r1())).body;
    await s.setStatus(o.id, c1(), 'CANCELLED');
    expect((await s.pay(o)).status).toBe(200);
    expect((await s.call('GET', `/api/orders/${o.id}`, c1().token)).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  });
  it('works through the mock provider', async () => {
    const o = (await s.place(c1(), r1())).body;
    expect((await s.call('POST', '/api/payments/mock/pay', c1().token, { order_id: o.id })).status).toBe(200);
    expect(await status(o.id)).toBe('ACCEPTED');
  });
});
