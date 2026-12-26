import { Worker } from 'bullmq';
import { config } from '../config.js';
import { pool, withTx } from '../db/pool.js';
import { newRedis } from '../lib/redis.js';
import { distanceM, type LatLng } from '../lib/geo.js';
import { conflict, notFound } from '../lib/errors.js';
import type { Actor } from '../lib/auth.js';
import { nearbyRiders, sweepOffline } from './locations.js';
import { dropoffOf, pickupOf } from './eta.js';
import { applyTransition, findOrder, lockOrder, logEvent, publishOrder, releaseSlot, type OrderRow } from './orders.js';
import { enqueueDispatch, enqueueDispatchMany, enqueueExpiry, QUEUE, type JobData } from './queue.js';

const SYSTEM = { id: null, role: 'system' };
/** Two drops this close together count as one route. */
const SAME_ROUTE_M = 2_000;

/**
 * Free slots among these riders, and demand over supply around a point (waiting orders per free slot).
 * Above 1 there are not enough riders, so the search widens at once and batching gets more generous.
 */
async function supplyAt(p: LatLng, riderIds: string[]): Promise<{ slots: number; surge: number }> {
  if (riderIds.length === 0) return { slots: 0, surge: Infinity };
  const deg = config.maxRadiusM / 111_320;
  const { rows } = await pool.query<{ waiting: number; slots: number }>(
    `SELECT (SELECT count(*)::int FROM orders
              WHERE status = 'READY' AND rider_id IS NULL
                AND pickup_lat BETWEEN $1::float8 - $3::float8 AND $1::float8 + $3::float8
                AND pickup_lng BETWEEN $2::float8 - $4::float8 AND $2::float8 + $4::float8) AS waiting,
            (SELECT coalesce(sum(capacity - load), 0)::int FROM riders WHERE id = ANY($5)) AS slots`,
    [p.lat, p.lng, deg, deg / Math.max(0.05, Math.cos((p.lat * Math.PI) / 180)), riderIds]);
  return { slots: rows[0]!.slots, surge: rows[0]!.waiting / Math.max(1, rows[0]!.slots) };
}

/** Offers a READY order to the best rider. Safe to run any number of times, in parallel, for the same order. */
export async function dispatchOrder(orderId: string): Promise<{ offerId: string; riderId: string } | null> {
  const snapshot = await findOrder(orderId);
  if (!snapshot || snapshot.status !== 'READY' || snapshot.rider_id) return null;

  const all = await nearbyRiders(pickupOf(snapshot), config.maxRadiusM);
  const { slots, surge } = await supplyAt(pickupOf(snapshot), all.map((r) => r.id));
  const waitedSec = (Date.now() - snapshot.ready_at!.getTime()) / 1000;
  // Nobody can take it: stay due and let the sweep, which checks supply per area, bring it back.
  if (slots === 0) return null;
  const widen = (surge > 1 ? 1.5 : 1) + 0.25 * Math.floor(Math.max(0, waitedSec) / 30);
  const radius = Math.min(config.maxRadiusM, config.radiusM * widen);
  const inRange = all.filter((r) => r.distanceM <= radius);
  const batchDetourM = surge > 1 ? 2_500 : 1_000;

  const offer = await withTx(async (tx) => {
    // The order row lock serialises every dispatch, accept, expiry and cancel for this order.
    const order = await lockOrder(tx, orderId);
    if (order.status !== 'READY' || order.rider_id) return null;
    if ((await tx.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId])).rowCount) return null;

    const ids = inRange.map((r) => r.id);
    const free = new Set((await tx.query<{ id: string }>(
      `SELECT id FROM riders r WHERE id = ANY($1) AND load < capacity AND NOT EXISTS (
         SELECT 1 FROM offers o WHERE o.order_id = $2 AND o.rider_id = r.id AND (o.status = 'REJECTED'
           OR (o.status = 'EXPIRED' AND o.created_at > clock_timestamp() - make_interval(secs => $3))))`,
      [ids, orderId, config.offerCooldownMs / 1000])).rows.map((r) => r.id));
    const candidates = inRange.filter((r) => free.has(r.id));

    if (candidates.length > 0) {
      // Batching: a rider already collecting from this restaurant for a nearby drop goes first,
      // provided they are not much further away than the nearest rider.
      const sharing = await tx.query<{ rider_id: string; dropoff_lat: number; dropoff_lng: number }>(
        `SELECT rider_id, dropoff_lat, dropoff_lng FROM orders WHERE restaurant_id = $1 AND status = 'READY' AND rider_id = ANY($2)`,
        [order.restaurant_id, [...free]]);
      const batchable = new Set(sharing.rows
        .filter((s) => distanceM({ lat: s.dropoff_lat, lng: s.dropoff_lng }, dropoffOf(order)) <= SAME_ROUTE_M)
        .map((s) => s.rider_id));
      const limit = candidates[0]!.distanceM + batchDetourM;
      const isBatch = (r: { id: string; distanceM: number }) => batchable.has(r.id) && r.distanceM <= limit;
      const ranked = [...candidates.filter(isBatch), ...candidates.filter((r) => !isBatch(r))];

      for (const rider of ranked) {
        // Reserving the slot is one conditional write, so parallel dispatches cannot overfill a rider.
        const reserved = await tx.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [rider.id]);
        if (!reserved.rowCount) continue;
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO offers (order_id, rider_id, distance_m, batched, expires_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5)) RETURNING id`,
          [orderId, rider.id, Math.round(rider.distanceM), isBatch(rider), config.offerTtlMs / 1000]);
        await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1',
          [orderId, config.offerTtlMs / 1000 + 2]);
        await logEvent(tx, orderId, 'offered', null, null, { id: rider.id, role: 'system' });
        return { offerId: rows[0]!.id, riderId: rider.id };
      }
    }
    await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() + make_interval(secs => $2) WHERE id = $1',
      [orderId, (config.redispatchMs / 1000) * (1 + Math.min(4, Math.max(0, waitedSec) / 60))]);
    return null;
  });

  // Losing this job is fine: the sweeper also expires overdue offers.
  if (offer) await enqueueExpiry(offer.offerId, config.offerTtlMs);
  return offer;
}

/** Closes an offer whose time is up and frees the rider's slot. */
export async function expireOffer(offerId: string): Promise<void> {
  const orderId = await orderOfOffer(offerId);
  if (!orderId) return;
  const expired = await withTx(async (tx) => {
    await lockOrder(tx, orderId);
    const { rows } = await tx.query<{ rider_id: string }>(
      `UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
        WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp() RETURNING rider_id`, [offerId]);
    if (!rows[0]) return false;
    await releaseSlot(tx, rows[0].rider_id);
    await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [orderId]);
    await logEvent(tx, orderId, 'offer_expired', null, null, SYSTEM);
    return true;
  });
  if (expired) await enqueueDispatch(orderId);
}

const orderOfOffer = async (offerId: string) =>
  (await pool.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id = $1', [offerId])).rows[0]?.order_id;

interface LockedOffer { id: string; rider_id: string; status: string; expired: boolean }

async function answerOffer<T>(rider: Actor, offerId: string, fn: (tx: Parameters<Parameters<typeof withTx>[0]>[0], order: OrderRow, offer: LockedOffer) => Promise<T>) {
  const orderId = await orderOfOffer(offerId);
  if (!orderId) throw notFound('Offer');
  return withTx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const offer = (await tx.query<LockedOffer>(
      'SELECT id, rider_id, status, expires_at <= clock_timestamp() AS expired FROM offers WHERE id = $1', [offerId])).rows[0]!;
    if (offer.rider_id !== rider.id) throw notFound('Offer');
    return fn(tx, order, offer);
  });
}

function assertOpen(offer: LockedOffer) {
  // The deadline is judged here by the database clock, whether or not the expiry job has run yet.
  if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expired)) {
    throw conflict('OFFER_EXPIRED', 'This offer has expired and the order has moved on');
  }
  if (offer.status !== 'PENDING') throw conflict(`OFFER_${offer.status}`, `This offer is already ${offer.status.toLowerCase()}`);
}

export async function acceptOffer(rider: Actor, offerId: string): Promise<OrderRow> {
  const { order, changed } = await answerOffer(rider, offerId, async (tx, order, offer) => {
    if (offer.status === 'ACCEPTED') return { order, changed: false }; // retried request
    assertOpen(offer);
    if (order.status !== 'READY' || order.rider_id) throw conflict('ORDER_UNAVAILABLE', 'This order is no longer available');
    await tx.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    // The slot reserved by the offer is simply kept, so accepting can never exceed capacity.
    const { rows } = await tx.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp(), next_dispatch_at = NULL
        WHERE id = $1 AND rider_id IS NULL RETURNING *`, [order.id, rider.id]);
    await logEvent(tx, order.id, 'assigned', null, null, rider);
    return { order: rows[0]!, changed: true };
  });
  if (changed) publishOrder(order.id, 'assigned');
  return order;
}

export async function rejectOffer(rider: Actor, offerId: string): Promise<void> {
  const orderId = await answerOffer(rider, offerId, async (tx, order, offer) => {
    if (offer.status === 'REJECTED') return null;
    assertOpen(offer);
    await tx.query(`UPDATE offers SET status = 'REJECTED', responded_at = clock_timestamp() WHERE id = $1`, [offerId]);
    await releaseSlot(tx, rider.id);
    await tx.query('UPDATE orders SET next_dispatch_at = clock_timestamp() WHERE id = $1', [order.id]);
    await logEvent(tx, order.id, 'offer_rejected', null, null, rider);
    return order.id;
  });
  if (orderId) await enqueueDispatch(orderId);
}

export async function listOffers(riderId: string): Promise<{ offer_id: string; order_id: string }[]> {
  return (await pool.query(
    `SELECT id AS offer_id, order_id FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
    [riderId])).rows;
}

/** About 1 km. Orders this close together share one supply check. */
const CELL = 0.01;

/**
 * Matches waiting orders to free riders, and doubles as the safety net for lost jobs.
 * Cost follows areas and free slots, not the length of the backlog: each area gets one supply
 * check, and only as many orders as it has free slots are sent to dispatch, oldest first.
 */
export async function sweep(): Promise<void> {
  await sweepOffline();
  const overdue = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() - interval '500 milliseconds' ORDER BY expires_at LIMIT 200`);
  for (const { id } of overdue.rows) await expireOffer(id);

  const { rows } = await pool.query<{ id: string; pickup_lat: number; pickup_lng: number; ready_at: Date }>(
    `SELECT id, pickup_lat, pickup_lng, ready_at FROM orders
      WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= clock_timestamp() ORDER BY next_dispatch_at LIMIT 1000`);
  const areas = new Map<string, typeof rows>();
  for (const o of rows) {
    if (Date.now() - o.ready_at.getTime() > config.giveUpMs) { await giveUp(o.id); continue; }
    const cell = `${Math.floor(o.pickup_lat / CELL)}:${Math.floor(o.pickup_lng / CELL)}`;
    areas.set(cell, [...(areas.get(cell) ?? []), o]);
  }
  const later: string[] = [];
  for (const orders of areas.values()) {
    orders.sort((a, b) => a.ready_at.getTime() - b.ready_at.getTime());
    const centre = { lat: orders[0]!.pickup_lat, lng: orders[0]!.pickup_lng };
    const { slots } = await supplyAt(centre, (await nearbyRiders(centre, config.maxRadiusM)).map((r) => r.id));
    if (slots > 0) await enqueueDispatchMany(orders.slice(0, slots).map((o) => o.id));
    later.push(...orders.slice(slots).map((o) => o.id));
  }
  // Rotates the rest to the back of the queue, so one starved area cannot hide the others.
  if (later.length) {
    await pool.query(
      `UPDATE orders SET next_dispatch_at = clock_timestamp() + make_interval(secs => $2)
        WHERE id = ANY($1) AND status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= clock_timestamp()`,
      [later, config.sweepMs / 2000]);
  }
}

async function giveUp(orderId: string): Promise<void> {
  const cancelled = await withTx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== 'READY' || order.rider_id) return false;
    await applyTransition(tx, order, 'CANCELLED', SYSTEM, 'No rider was available');
    return true;
  });
  if (cancelled) publishOrder(orderId, 'status');
}

export async function surgeReport() {
  const { rows } = await pool.query<{ waiting: number; oldest_wait_seconds: number | null; pending_offers: number }>(
    `SELECT (SELECT count(*)::int FROM orders WHERE status='READY' AND rider_id IS NULL) AS waiting,
            (SELECT extract(epoch FROM now() - min(ready_at))::int FROM orders WHERE status='READY' AND rider_id IS NULL) AS oldest_wait_seconds,
            (SELECT count(*)::int FROM offers WHERE status='PENDING') AS pending_offers`);
  return rows[0]!;
}

/** Starts the queue consumer and a sweep timer. Every worker sweeps; the row locks make overlap harmless. */
export function startWorker() {
  const connection = newRedis();
  const worker = new Worker<JobData>(QUEUE, async (job) => {
    if (job.name === 'dispatch') await dispatchOrder(job.data.orderId!);
    else if (job.name === 'expire') await expireOffer(job.data.offerId!);
  }, { connection, prefix: config.queuePrefix, concurrency: config.dispatchConcurrency });
  worker.on('failed', (job, err) => console.error(`job ${job?.name} failed`, err.message));
  worker.on('error', (err) => console.error('worker error', err.message));

  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout;
  const tick = () => {
    running = sweep().catch((e: Error) => console.error('sweep failed', e.message)).then(() => {
      if (!stopped) timer = setTimeout(tick, config.sweepMs);
    });
  };
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
    await worker.close();
    connection.disconnect();
  };
}
