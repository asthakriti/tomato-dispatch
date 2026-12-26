import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startStack, until, type A, type Stack } from './helpers.js';

let s: Stack;
beforeAll(async () => { s = await startStack('dispatch', { OFFER_TTL_MS: '1500', OFFER_COOLDOWN_MS: '60000', REDISPATCH_MS: '300', SWEEP_MS: '200' }); });
afterAll(() => s.stop());

// Every test uses its own patch of the map, so leftover riders never interfere.
let patch = 0;
const place = () => ({ lat: 28.6 + patch++ * 0.5, lng: 77.2 });
const north = (p: { lat: number; lng: number }, m: number) => [p.lat + m / 111_320, p.lng] as const;
const firstOffer = (r: A, orderId?: string, ms?: number) =>
  until(async () => (await s.offers(r)).find((o) => !orderId || o.order_id === orderId), 'an offer', ms);

/** What must hold at any moment: load matches reality and never passes capacity. */
async function checkInvariants() {
  const { rows } = await s.pool.query(`
    SELECT r.id, r.capacity, r.load,
      (SELECT count(*)::int FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')) AS active,
      (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS pending FROM riders r`);
  for (const r of rows) {
    expect(r.active).toBeLessThanOrEqual(r.capacity);
    expect(r.load).toBe(r.active + r.pending);
  }
  const twice = await s.pool.query(`SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY 1 HAVING count(*) > 1`);
  expect(twice.rowCount).toBe(0);
}

describe('choosing a rider', () => {
  it('offers to the nearest rider, then to the next after the timeout; a late accept loses', async () => {
    const p = place();
    const { riders: [near, far], restaurants: [rest], customers: [cust] } = await s.actors(p, 2);
    await s.ping(far!, ...north(p, 900));
    await s.ping(near!, ...north(p, 300));
    const order = await s.ready(cust!, rest!);
    const first = await firstOffer(near!);
    expect(await s.offers(far!)).toEqual([]);
    expect(Object.keys(first).sort()).toEqual(['offer_id', 'order_id']);

    const second = await firstOffer(far!, order.id);
    const late = await s.accept(near!, first.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    expect((await s.accept(near!, second.offer_id)).status).toBe(404); // someone else's offer
    const ok = await s.accept(far!, second.offer_id);
    expect(ok.body.order).toMatchObject({ id: order.id, rider_id: far!.id, status: 'READY' });
    expect((await s.accept(far!, second.offer_id)).status).toBe(200); // retry is safe
    await checkInvariants();
  });
  it('moves on at once when a rider rejects', async () => {
    const p = place();
    const { riders: [near, far], restaurants: [rest], customers: [cust] } = await s.actors(p, 2);
    await s.ping(near!, ...north(p, 200));
    await s.ping(far!, ...north(p, 800));
    const order = await s.ready(cust!, rest!);
    const o = await firstOffer(near!);
    expect((await s.call('POST', `/api/riders/${near!.id}/offers/${o.offer_id}/reject`, near!.token)).status).toBe(200);
    await firstOffer(far!, order.id, 1000);
    await checkInvariants();
  });
  it('skips offline riders, and finds a rider who appears later', async () => {
    const p = place();
    const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(p, 1);
    await s.redis.zadd('riders:seen', Date.now() - 61_000, rider!.id);
    const order = await s.ready(cust!, rest!);
    await new Promise((r) => setTimeout(r, 700));
    expect(await s.offers(rider!)).toEqual([]);
    expect(await s.redis.zscore('riders:geo', rider!.id)).toBeNull(); // swept
    await s.ping(rider!, ...north(p, 100));
    await firstOffer(rider!, order.id);
  });
  it('recovers an order whose queue job was lost', async () => {
    const p = place();
    const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(p, 1);
    const order = (await s.place(cust!, rest!)).body;
    await s.pay(order);
    // As if the process died between committing READY and enqueueing.
    await s.pool.query(`UPDATE orders SET status = 'READY', ready_at = now(), next_dispatch_at = now() WHERE id = $1`, [order.id]);
    await firstOffer(rider!, order.id, 3000);
  });
  it('cancels and refunds a cooked order nobody could collect', async () => {
    const { restaurants: [rest], customers: [cust] } = await s.actors(place(), 0);
    const order = await s.ready(cust!, rest!);
    await s.pool.query(`UPDATE orders SET ready_at = now() - interval '16 minutes' WHERE id = $1`, [order.id]);
    const done = await until(async () => { const o = (await s.call('GET', `/api/orders/${order.id}`, cust!.token)).body; return o.status === 'CANCELLED' && o; }, 'cancellation');
    expect(done).toMatchObject({ payment_status: 'REFUND_DUE', cancel_reason: 'No rider was available' });
  });
  it('ignores riders outside the radius', async () => {
    const p = place();
    const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(p, 1);
    await s.ping(rider!, ...north(p, 12_000));
    await s.ready(cust!, rest!);
    await new Promise((r) => setTimeout(r, 700));
    expect(await s.offers(rider!)).toEqual([]);
  });
  it('batches a second order for the same route onto the same rider', async () => {
    const p = place();
    const { riders: [a, b], restaurants: [rest], customers: [cust] } = await s.actors(p, 2);
    await s.ping(a!, ...north(p, 200));
    await s.ping(b!, ...north(p, 900));
    const dropoff = { lat: p.lat + 0.02, lng: p.lng };
    const one = await s.ready(cust!, rest!, { dropoff });
    await s.accept(a!, (await firstOffer(a!, one.id)).offer_id);
    await s.ping(a!, ...north(p, 700));
    await s.ping(b!, ...north(p, 300)); // b is now nearer, a is still close enough to batch
    const two = await s.ready(cust!, rest!, { dropoff });
    await firstOffer(a!, two.id);
    expect(await s.offers(b!)).toEqual([]);
  });
});

describe('races', () => {
  it('has exactly one outcome when accept, cancel and duplicate dispatches collide', async () => {
    const p = place();
    const { riders, restaurants: [rest], customers: [cust] } = await s.actors(p, 20);
    const { dispatchOrder } = await import('../src/modules/dispatch.js');
    await Promise.all(Array.from({ length: 15 }, async () => {
      const order = await s.ready(cust!, rest!);
      await Promise.all(Array.from({ length: 5 }, () => dispatchOrder(order.id)));
      const { rows } = await until(async () => {
        const q = await s.pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]);
        return q.rowCount ? q : null;
      }, 'offer');
      expect(rows).toHaveLength(1);
      const rider = riders.find((r) => r.id === rows[0].rider_id)!;
      await Promise.all([
        ...Array.from({ length: 5 }, () => s.accept(rider, rows[0].id)),
        s.setStatus(order.id, rest!, 'CANCELLED'),
        ...Array.from({ length: 5 }, () => s.accept(rider, rows[0].id)),
      ]);
    }));
    await checkInvariants();
  });

  it('never overfills riders: 60 orders, 10 riders of capacity 2, everyone accepting', async () => {
    const p = place();
    const { riders, restaurants, customers } = await s.actors(p, 10, 3, 5);
    await Promise.all(Array.from({ length: 60 }, (_, i) => s.ready(customers[i % 5]!, restaurants[i % 3]!)));
    const accepted: string[] = [];
    const stopAt = Date.now() + 4000;
    await Promise.all(riders.map(async (r) => {
      while (Date.now() < stopAt) {
        for (const o of await s.offers(r)) if ((await s.accept(r, o.offer_id)).status === 200) accepted.push(o.order_id);
        await new Promise((ok) => setTimeout(ok, 30));
      }
    }));
    expect(accepted).toHaveLength(20); // exactly the city's capacity
    expect(new Set(accepted).size).toBe(20);
    await checkInvariants();
  });

  it('delivers everything once riders keep finishing, and frees every slot', async () => {
    const p = place();
    const { riders, restaurants, customers } = await s.actors(p, 10, 3, 5);
    const orders = await Promise.all(Array.from({ length: 40 }, (_, i) => s.ready(customers[i % 5]!, restaurants[i % 3]!)));
    const ids = orders.map((o) => o.id);
    let done = 0;
    const deadline = Date.now() + 20_000;
    await Promise.all(riders.map(async (r) => {
      while (done < ids.length && Date.now() < deadline) {
        for (const o of await s.offers(r)) {
          if ((await s.accept(r, o.offer_id)).status !== 200) continue;
          expect((await s.setStatus(o.order_id, r, 'PICKED_UP')).status).toBe(200);
          expect((await s.setStatus(o.order_id, r, 'DELIVERED')).status).toBe(200);
          done++;
        }
        await new Promise((ok) => setTimeout(ok, 30));
      }
    }));
    expect(done).toBe(40);
    const { rows } = await s.pool.query('SELECT sum(load)::int AS load FROM riders WHERE id = ANY($1)', [riders.map((r) => r.id)]);
    expect(rows[0].load).toBe(0);
    await checkInvariants();
  });
});
