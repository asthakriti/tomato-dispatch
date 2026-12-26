/**
 * Drives a running server the way the city would: moving riders, orders, payments, kitchens, tracking.
 *   npm run simulate -- --orders 200 --riders 100 --seconds 40 --ignore 0.03
 * Riders travel faster than life (--speed, m/s) so a full delivery fits in a short run.
 * Exits 1 on a double assignment, an overfilled rider or an undelivered order.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.SIM_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}` },
    orders: { type: 'string', default: '200' }, riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '40' }, speed: { type: 'string', default: '400' },
    ignore: { type: 'string', default: '0.03' }, ping: { type: 'string', default: '2' }, poll: { type: 'string', default: '1' }, grace: { type: 'string', default: '90' },
  },
});
const url = values.url;
const [ORDERS, RIDERS, SECONDS, SPEED, IGNORE, PING, POLL, GRACE] =
  [values.orders, values.riders, values.seconds, values.speed, values.ignore, values.ping, values.poll, values.grace].map(Number) as [number, number, number, number, number, number, number, number];
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const near = { lat: 12.9716, lng: 77.5946 };
type P = { lat: number; lng: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const metres = (a: P, b: P) => Math.hypot((a.lat - b.lat) * 111_320, (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180));
const around = (p: P, m: number): P => ({ lat: p.lat + ((Math.random() - 0.5) * 2 * m) / 111_320, lng: p.lng + ((Math.random() - 0.5) * 2 * m) / 108_000 });

const latencies: number[] = [];
let errors = 0;
async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const t = performance.now();
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const r = await fetch(url + path, { method, body: raw, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(raw && { 'content-type': 'application/json' }), ...headers } });
  latencies.push(performance.now() - t);
  const json: any = await r.json();
  if (r.status >= 500 || r.status === 429) { errors++; console.error(method, path, r.status, JSON.stringify(json)); }
  return { status: r.status, body: json };
}

const made = await call('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: 2 });
if (made.status !== 201) throw new Error(`Could not create actors (is EVAL_ENABLED=true?): ${JSON.stringify(made.body)}`);
const actors = made.body as Record<'riders' | 'restaurants' | 'customers', { id: string; token: string; capacity: number }[]>;

const readyAt = new Map<string, number>();
const winner = new Map<string, string>(); // order -> rider told "accepted"
const assignMs: number[] = [];
const problems: string[] = [];
let delivered = 0;
let ignored = 0;
let running = true;

async function rider(r: (typeof actors.riders)[number]) {
  let pos = around(near, 2000);
  let last = Date.now();
  let lastPing = 0;
  const jobs = new Map<string, { pickup: P; dropoff: P; picked: boolean }>();
  const ignoring = new Set<string>();
  await sleep(Math.random() * 500);
  while (running) {
    const target = [...jobs.entries()].sort((a, b) => Number(a[1].picked) - Number(b[1].picked))[0];
    const step = (SPEED * (Date.now() - last)) / 1000;
    last = Date.now();
    if (target) {
      const goal = target[1].picked ? target[1].dropoff : target[1].pickup;
      const d = metres(pos, goal);
      pos = d <= step ? { ...goal } : { lat: pos.lat + ((goal.lat - pos.lat) * step) / d, lng: pos.lng + ((goal.lng - pos.lng) * step) / d };
      if (d <= step) {
        const res = await call('POST', `/api/orders/${target[0]}/status`, r.token, { status: target[1].picked ? 'DELIVERED' : 'PICKED_UP' });
        if (res.status !== 200) problems.push(`status change refused: ${JSON.stringify(res.body)}`);
        if (target[1].picked) { jobs.delete(target[0]); delivered++; } else target[1].picked = true;
      }
    }
    if (Date.now() - lastPing > PING * 1000) { lastPing = Date.now(); await call('POST', `/api/riders/${r.id}/location`, r.token, pos); }
    for (const o of (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers ?? []) {
      if (ignoring.has(o.offer_id)) continue;
      if (Math.random() < IGNORE) { ignoring.add(o.offer_id); ignored++; continue; }
      const res = await call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
      if (res.status !== 200) continue;
      if (winner.has(o.order_id)) problems.push(`order ${o.order_id} was given to two riders`);
      winner.set(o.order_id, r.id);
      assignMs.push(Date.now() - (readyAt.get(o.order_id) ?? Date.now()));
      jobs.set(o.order_id, { pickup: res.body.order.pickup, dropoff: res.body.order.dropoff, picked: false });
      if (jobs.size > r.capacity) problems.push(`rider ${r.id} holds ${jobs.size} orders, capacity ${r.capacity}`);
    }
    await sleep(POLL * 1000);
  }
}

const tracked = { streams: 0, events: 0, locations: 0, finished: 0 };
async function track(id: string, token: string) {
  tracked.streams++;
  const res = await fetch(`${url}/api/orders/${id}/track`, { headers: { authorization: `Bearer ${token}` } });
  let text = '';
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) text += chunk;
  tracked.events += text.match(/^data: /gm)?.length ?? 0;
  tracked.locations += text.match(/^event: location/gm)?.length ?? 0;
  if (text.includes('"status":"DELIVERED"')) tracked.finished++;
}

async function order(i: number) {
  await sleep((i / ORDERS) * SECONDS * 1000);
  const c = actors.customers[i % actors.customers.length]!;
  const rest = actors.restaurants[i % actors.restaurants.length]!;
  const placed = await call('POST', '/api/orders', c.token,
    { restaurant_id: rest.id, items: [{ name: 'Thali', quantity: 1 + (i % 3), price: 120 }], dropoff: around(near, 3000) }, { 'idempotency-key': randomUUID() });
  const o = placed.body;
  if (i % 10 === 0) track(o.id, c.token).catch((e) => { if (running) problems.push(`tracking broke: ${e.message}`); });
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  const paid = await fetch(`${url}/api/payments/webhook`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` } });
  if (!paid.ok) problems.push(`payment refused: ${await paid.text()}`);
  readyAt.set(o.id, Date.now());
  const ready = await call('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'READY' });
  if (ready.status !== 200) problems.push(`READY refused: ${JSON.stringify(ready.body)}`);
}

const started = Date.now();
const fleet = actors.riders.map(rider);
const report = setInterval(() => console.log(`${Math.round((Date.now() - started) / 1000)}s  ready ${readyAt.size}  assigned ${winner.size}  delivered ${delivered}`), 5000);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
const deadline = Date.now() + GRACE * 1000;
while (delivered < ORDERS && Date.now() < deadline) await sleep(200);
await sleep(300);
running = false;
clearInterval(report);
await Promise.all(fleet);

if (delivered < ORDERS) problems.push(`${ORDERS - delivered} orders were not delivered in time`);
const pct = (xs: number[], p: number) => Math.round(xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0);
console.log(JSON.stringify({
  orders: ORDERS, riders: RIDERS, delivered, seconds: Math.round((Date.now() - started) / 1000),
  ready_to_accepted_ms: { p50: pct(assignMs, 0.5), p95: pct(assignMs, 0.95), max: pct(assignMs, 1) },
  offers_ignored_on_purpose: ignored,
  http: { requests: latencies.length, p50_ms: pct(latencies, 0.5), p99_ms: pct(latencies, 0.99), errors },
  tracking: tracked, problems,
}, null, 2));
process.exit(problems.length || errors ? 1 : 0);
