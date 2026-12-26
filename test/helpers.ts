import { randomUUID } from 'node:crypto';
import pg from 'pg';

export interface A { id: string; token: string; capacity?: number }
export interface Actors { riders: A[]; restaurants: A[]; customers: A[] }
export interface Res { status: number; body: any; headers: Headers }

/** Starts the real server and worker on a throwaway database. Settings must be set before the app is imported. */
export async function startStack(name: string, env: Record<string, string> = {}) {
  const base = new URL(process.env.DATABASE_URL!);
  const db = `test_${name}_${randomUUID().slice(0, 8)}`;
  const admin = new pg.Client({ connectionString: base.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${db}`);
  base.pathname = `/${db}`;
  Object.assign(process.env, { DATABASE_URL: base.href, QUEUE_PREFIX: db }, env);

  const { migrate, pool } = await import('../src/db/pool.js');
  const { buildApp } = await import('../src/app.js');
  const { startWorker } = await import('../src/modules/dispatch.js');
  const { closeQueue, queue } = await import('../src/modules/queue.js');
  const { redis } = await import('../src/lib/redis.js');
  const { signPayload } = await import('../src/modules/payments.js');
  const { signToken } = await import('../src/lib/auth.js');
  await migrate();
  // Two workers, so dispatch is contended the way it is with several instances.
  const stops = [startWorker(), startWorker()];
  const app = await buildApp();
  const url = await app.listen({ port: 0, host: '127.0.0.1' });

  const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const r = await fetch(url + path, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
  };
  const ping = (r: A, lat: number, lng: number) => call('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng });
  const setStatus = (id: string, a: A, status: string) => call('POST', `/api/orders/${id}/status`, a.token, { status });
  const webhook = (event: unknown, signature?: string) => {
    const raw = JSON.stringify(event);
    return call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': signature ?? signPayload(raw) });
  };
  const place = (c: A, r: A, key: string = randomUUID(), extra: object = {}) =>
    call('POST', '/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'Dosa', quantity: 2, price: 80 }], ...extra }, { 'idempotency-key': key });
  const pay = (o: { id: string; total: number }) =>
    webhook({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const ready = async (c: A, r: A, extra: object = {}) => {
    const o = (await place(c, r, undefined, extra)).body;
    await pay(o);
    const res = await setStatus(o.id, r, 'READY');
    if (res.status !== 200) throw new Error(JSON.stringify(res.body));
    return o as { id: string; total: number };
  };
  const offers = async (r: A) => (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers as { offer_id: string; order_id: string }[];
  const accept = (r: A, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
  const actors = async (near: { lat: number; lng: number }, riders: number, restaurants = 1, customers = 1, rider_capacity = 2) =>
    (await call('POST', '/api/eval/actors', undefined, { riders, restaurants, customers, near, rider_capacity })).body as Actors;

  const stop = async () => {
    await app.close();
    await Promise.all(stops.map((s) => s()));
    await queue.obliterate({ force: true });
    await closeQueue();
    redis.disconnect();
    await pool.end();
    await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);
    await admin.end();
  };
  return { url, call, ping, setStatus, webhook, place, pay, ready, offers, accept, actors, pool, redis, signToken, signPayload, stop };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;

export async function until<T>(fn: () => Promise<T | false | null | undefined>, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}
