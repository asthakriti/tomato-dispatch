import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, until, type Actors, type Stack } from './helpers.js';

let s: Stack;
let a: Actors;
const near = { lat: 19.07, lng: 72.87 };
const dropoff = { lat: 19.1, lng: 72.87 };
beforeAll(async () => { s = await startStack('tracking', { SUPPORT_RATE_LIMIT_PER_MIN: '25' }); a = await s.actors(near, 1, 1, 3); });
afterAll(() => s.stop());

function track(id: string, token: string, inQuery = false) {
  const events: any[] = [];
  const ctl = new AbortController();
  const state = { events, ended: false, status: 0, close: () => ctl.abort() };
  void (async () => {
    const res = await fetch(`${s.url}/api/orders/${id}/track${inQuery ? `?token=${token}` : ''}`, {
      signal: ctl.signal, headers: inQuery ? {} : { authorization: `Bearer ${token}` },
    });
    state.status = res.status;
    if (res.status !== 200) return;
    let buf = '';
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      const parts = buf.split('\n\n');
      buf = parts.pop()!;
      for (const part of parts) {
        const data = part.split('\n').find((l) => l.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
    state.ended = true;
  })().catch(() => {});
  return state;
}
const ask = (c: { token: string }, question: string, order_id?: string) => s.call('POST', '/api/support/ask', c.token, { question, order_id });

describe('live tracking', () => {
  it('streams assignment, movement and a falling ETA, then ends on delivery', async () => {
    const [rider, rest, cust] = [a.riders[0]!, a.restaurants[0]!, a.customers[0]!];
    const order = (await s.place(cust, rest, undefined, { dropoff })).body;
    const t = track(order.id, cust.token);
    const q = track(order.id, cust.token, true);
    await until(async () => t.events.length > 0 && q.events.length > 0, 'snapshot');
    expect(t.events[0]).toMatchObject({ type: 'snapshot', status: 'PLACED', rider_location: null });

    await s.pay(order);
    await s.setStatus(order.id, rest, 'READY');
    const offer = await until(async () => (await s.offers(rider))[0], 'offer');
    await s.accept(rider, offer.offer_id);
    await until(async () => t.events.some((e) => e.type === 'assigned' && e.rider_id === rider.id), 'assigned');
    await s.setStatus(order.id, rider, 'PICKED_UP');
    await until(async () => t.events.some((e) => e.status === 'PICKED_UP'), 'picked up');

    for (let i = 0; i <= 4; i++) await s.ping(rider, near.lat + (i / 4) * (dropoff.lat - near.lat), near.lng);
    const moves = await until(async () => { const m = t.events.filter((e) => e.type === 'location' && e.status === 'PICKED_UP'); return m.length >= 5 && m; }, 'locations');
    const etas = moves.map((e) => e.eta_seconds);
    expect(etas).toEqual([...etas].sort((x, y) => y - x));
    expect(etas[0]).toBeGreaterThan(400); // 3.3 km of streets
    expect(etas.at(-1)).toBeLessThanOrEqual(90);

    await s.setStatus(order.id, rider, 'DELIVERED');
    await until(async () => t.ended && q.ended, 'stream end');
    expect(t.events.at(-1)).toMatchObject({ status: 'DELIVERED', eta_seconds: null, rider_location: null });
    const statuses = [...new Set(t.events.map((e) => e.status))];
    expect(statuses).toEqual(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
  });
  it('is closed to strangers', async () => {
    const order = (await s.place(a.customers[0]!, a.restaurants[0]!)).body;
    const t = track(order.id, a.customers[1]!.token);
    await until(async () => t.status, 'response');
    expect(t.status).toBe(403);
  });
});

describe('support', () => {
  it('answers from the real order at every stage', async () => {
    const [cust, rest] = [a.customers[1]!, a.restaurants[0]!];
    const order = (await s.place(cust, rest)).body;
    let r = (await ask(cust, 'Where is my order?', order.id)).body;
    expect(r).toMatchObject({ order_id: order.id, status: 'PLACED' });
    expect(r.answer).toMatch(/payment/);
    await s.pay(order);
    r = (await ask(cust, 'Why is it late?')).body; // no id: finds the active order itself
    expect(r).toMatchObject({ order_id: order.id, status: 'ACCEPTED', delay: { late: false, reason: 'ON_TIME' } });
    expect(r.answer).toMatch(/not running late/);
    expect(r.tool_calls.map((c: any) => c.tool)).toContain('get_delay_analysis');
  });
  it('explains a real delay and reports it to ops', async () => {
    const [cust, rest] = [a.customers[1]!, a.restaurants[0]!];
    const order = (await s.place(cust, rest)).body;
    await s.pay(order);
    await s.pool.query(`UPDATE orders SET accepted_at = now() - interval '70 minutes', promised_at = now() - interval '30 minutes' WHERE id = $1`, [order.id]);
    const r = (await ask(cust, `why is ${order.id} late`)).body;
    expect(r.delay).toMatchObject({ late: true, reason: 'KITCHEN_SLOW' });
    expect(r.delay.late_by_minutes).toBeGreaterThan(30);
    const admin = s.signToken({ id: '00000000-0000-4000-8000-000000000000', role: 'admin' });
    const ops = (await s.call('GET', '/api/ops/delays', admin)).body;
    expect(ops.by_reason.KITCHEN_SLOW).toBe(1);
    expect(ops.orders[0]).toMatchObject({ order_id: order.id, reason: 'KITCHEN_SLOW' });
  });
  it('invents nothing for unknown or foreign orders', async () => {
    const theirs = (await s.place(a.customers[0]!, a.restaurants[0]!)).body;
    for (const id of [theirs.id, '11111111-1111-4111-8111-111111111111']) {
      const r = (await ask(a.customers[1]!, 'Where is my order?', id)).body;
      expect(r).toMatchObject({ order_id: null, status: null });
      expect(r.answer).toMatch(/could not find/);
    }
    expect((await ask(a.customers[2]!, 'where is my order')).body).toMatchObject({ status: null, answer: expect.stringMatching(/could not find any/) });
  });
  it('rejects model replies that the tools do not back', async () => {
    const { isGrounded } = await import('../src/modules/support.js');
    const facts = new Map([['o1', { status: 'READY' as const }]]);
    expect(isGrounded({ answer: 'Your food is ready.', order_id: 'o1', claimed_status: 'READY' }, facts)).toBe(true);
    expect(isGrounded({ answer: "It hasn't been delivered yet.", order_id: 'o1', claimed_status: 'READY' }, facts)).toBe(true);
    expect(isGrounded({ answer: 'It is on its way.', order_id: 'o1', claimed_status: 'PICKED_UP' }, facts)).toBe(false);
    expect(isGrounded({ answer: 'It has been delivered.', order_id: 'o1', claimed_status: 'READY' }, facts)).toBe(false);
    expect(isGrounded({ answer: 'Ready.', order_id: 'other', claimed_status: 'READY' }, facts)).toBe(false);
    expect(isGrounded({ answer: 'It was delivered.', order_id: null, claimed_status: null }, facts)).toBe(false);
  });
  it('is rate limited', async () => {
    const all = await Promise.all(Array.from({ length: 30 }, () => ask(a.customers[2]!, 'where is my order')));
    const blocked = all.filter((r) => r.status === 429);
    expect(blocked.length).toBeGreaterThanOrEqual(5);
    expect(blocked[0]!.body.error.code).toBe('RATE_LIMITED');
  });
});
