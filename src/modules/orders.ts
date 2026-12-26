import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pool, withTx, type Db } from '../db/pool.js';
import { redis } from '../lib/redis.js';
import type { Actor, Role } from '../lib/auth.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import type { LatLng } from '../lib/geo.js';
import { enqueueDispatch } from './queue.js';
import { getLocation, isOnline, type RiderLocation } from './locations.js';
import { etaSeconds, promisedSeconds } from './eta.js';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export interface Item { name: string; quantity: number; price: number }

export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: Status; payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE';
  items: Item[]; total: number;
  pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number;
  request_hash: string; cancel_reason: string | null; promised_at: Date | null;
  placed_at: Date; accepted_at: Date | null; ready_at: Date | null; assigned_at: Date | null;
  picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null;
}

export const orderChannel = (id: string) => `order:${id}`;

/** Fire-and-forget: subscribers also re-read the database periodically, so a lost message heals itself. */
export const publishOrder = (id: string, type: string) =>
  redis.publish(orderChannel(id), type).catch((e: Error) => console.error('publish failed', e.message));

export function orderJson(o: OrderRow, loc: RiderLocation | null) {
  const eta = etaSeconds(o, loc);
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    rider_location:
      o.rider_id && loc ? { lat: loc.lat, lng: loc.lng, updated_at: new Date(loc.at).toISOString(), online: isOnline(loc) } : null,
    eta_seconds: eta,
    eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
    promised_at: o.promised_at,
    cancel_reason: o.cancel_reason,
    placed_at: o.placed_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
  };
}

/** Rider position is only relevant, and only shown, while that rider holds the order. */
export const locationFor = (o: OrderRow) =>
  o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP') ? getLocation(o.rider_id) : Promise.resolve(null);

export const present = async (o: OrderRow) => orderJson(o, await locationFor(o));

export async function findOrder(id: string, db: Db = pool): Promise<OrderRow | null> {
  return (await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id])).rows[0] ?? null;
}

export async function lockOrder(tx: PoolClient, id: string): Promise<OrderRow> {
  const row = (await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!row) throw notFound('Order');
  return row;
}

const ownsOrder = (a: Actor, o: OrderRow) =>
  a.role === 'admin' ||
  (a.role === 'customer' && o.customer_id === a.id) ||
  (a.role === 'restaurant' && o.restaurant_id === a.id) ||
  (a.role === 'rider' && o.rider_id === a.id);

export async function getVisibleOrder(actor: Actor, id: string): Promise<OrderRow> {
  const o = await findOrder(id);
  if (!o) throw notFound('Order');
  if (ownsOrder(actor, o)) return o;
  if (actor.role === 'rider') {
    // A rider deciding on an offer may look at the order.
    const { rowCount } = await pool.query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > now()`, [id, actor.id]);
    if (rowCount) return o;
  }
  throw forbidden('This order belongs to someone else');
}

export async function logEvent(
  tx: PoolClient, orderId: string, type: string, from: Status | null, to: Status | null, actor: { id: string | null; role: string },
) {
  await tx.query(
    'INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role) VALUES ($1,$2,$3,$4,$5,$6)',
    [orderId, type, from, to, actor.id, actor.role]);
}

// ---------------------------------------------------------------- creation

export interface CreateOrder {
  restaurant_id: string;
  items: { name: string; quantity?: number; price?: number }[];
  dropoff?: LatLng;
}
/** There is no menu service in scope; items sent without a price use this one. */
export const DEFAULT_ITEM_PRICE = 100;

export async function createOrder(customer: Actor, key: string, input: CreateOrder): Promise<{ order: OrderRow; replayed: boolean }> {
  const items: Item[] = input.items.map((i) => ({ name: i.name, quantity: i.quantity ?? 1, price: i.price ?? DEFAULT_ITEM_PRICE }));
  const total = items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0) / 100;
  if (total <= 0) throw badRequest('INVALID_TOTAL', 'Order total must be greater than zero');
  if (total > 1_000_000) throw badRequest('INVALID_TOTAL', 'Order total is too large');
  const requested = input.dropoff ? { lat: input.dropoff.lat, lng: input.dropoff.lng } : null;
  const hash = createHash('sha256').update(JSON.stringify([input.restaurant_id, items, requested])).digest('hex');

  const result = await withTx(async (tx) => {
    const { rows } = await tx.query<{ id: string; role: Role; lat: number | null; lng: number | null }>(
      'SELECT id, role, lat, lng FROM users WHERE id = ANY($1)', [[input.restaurant_id, customer.id]]);
    const restaurant = rows.find((r) => r.id === input.restaurant_id && r.role === 'restaurant');
    if (!restaurant || restaurant.lat === null || restaurant.lng === null) throw notFound('Restaurant');
    const me = rows.find((r) => r.id === customer.id);
    if (!me) throw notFound('Customer');
    const drop = requested ?? (me.lat !== null && me.lng !== null ? { lat: me.lat, lng: me.lng } : null);
    if (!drop) throw badRequest('DROPOFF_REQUIRED', 'Send dropoff {lat, lng}; this account has no default address');

    // The unique (customer_id, idempotency_key) constraint decides concurrent duplicates.
    const inserted = await tx.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customer.id, restaurant.id, JSON.stringify(items), total, restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash]);
    if (inserted.rows[0]) {
      await logEvent(tx, inserted.rows[0].id, 'created', null, 'PLACED', customer);
      return { order: inserted.rows[0], replayed: false };
    }
    const existing = (await tx.query<OrderRow>(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customer.id, key])).rows[0]!;
    return { order: existing, replayed: true };
  });
  if (result.replayed && result.order.request_hash !== hash) {
    throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
  }
  return result;
}

// ----------------------------------------------------------- state machine

/** from -> to -> roles allowed to make that move. Anything absent is illegal. */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};
const STAMP: Record<Exclude<Status, 'PLACED'>, string> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};
const roleMayEverSet = (role: Role, to: Status) =>
  Object.values(TRANSITIONS).some((targets) => targets[to]?.includes(role));

/** Moves a locked order. The caller has already checked who is asking. */
export async function applyTransition(
  tx: PoolClient, o: OrderRow, to: Exclude<Status, 'PLACED'>, actor: { id: string | null; role: string }, reason?: string,
): Promise<OrderRow> {
  if (!TRANSITIONS[o.status][to]) {
    throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${o.status} to ${to}`, { from: o.status, to, allowed: Object.keys(TRANSITIONS[o.status]) });
  }
  if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
    throw conflict('PAYMENT_REQUIRED', 'The order cannot be accepted before payment succeeds');
  }
  if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

  const { rows } = await tx.query<OrderRow>(
    `UPDATE orders SET status = $2::text, ${STAMP[to]} = clock_timestamp(),
       cancel_reason    = CASE WHEN $2::text = 'CANCELLED' THEN $3 ELSE cancel_reason END,
       payment_status   = CASE WHEN $2::text = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_DUE' ELSE payment_status END,
       promised_at      = CASE WHEN $2::text = 'ACCEPTED' THEN clock_timestamp() + make_interval(secs => $4) ELSE promised_at END,
       next_dispatch_at = CASE WHEN $2::text = 'READY' THEN clock_timestamp() ELSE NULL END
     WHERE id = $1 RETURNING *`,
    [o.id, to, reason ?? null, promisedSeconds(o)]);

  if (to === 'CANCELLED') {
    const withdrawn = await tx.query<{ rider_id: string }>(
      `UPDATE offers SET status = 'WITHDRAWN', responded_at = clock_timestamp() WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`, [o.id]);
    for (const r of withdrawn.rows) await releaseSlot(tx, r.rider_id);
  }
  if ((to === 'CANCELLED' || to === 'DELIVERED') && o.rider_id) await releaseSlot(tx, o.rider_id);
  await logEvent(tx, o.id, 'status', o.status, to, actor);
  return rows[0]!;
}

export const releaseSlot = (tx: PoolClient, riderId: string) =>
  tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);

export async function changeStatus(actor: Actor, id: string, to: Status, reason?: string): Promise<OrderRow> {
  const { order, changed } = await withTx(async (tx) => {
    const o = await lockOrder(tx, id);
    if (!ownsOrder(actor, o)) throw forbidden('This order belongs to someone else');
    if (to !== 'PLACED' && !roleMayEverSet(actor.role, to)) throw forbidden(`A ${actor.role} cannot set an order to ${to}`);
    // Payment already accepted the order; a restaurant confirming it is a harmless no-op.
    if (to === 'ACCEPTED' && o.status === 'ACCEPTED') return { order: o, changed: false };
    const roles = TRANSITIONS[o.status][to];
    if (roles && !roles.includes(actor.role)) {
      throw conflict('ILLEGAL_TRANSITION', `A ${actor.role} cannot move an order from ${o.status} to ${to}`, { from: o.status, to });
    }
    return { order: await applyTransition(tx, o, to as Exclude<Status, 'PLACED'>, actor, reason), changed: true };
  });
  if (changed) {
    publishOrder(id, 'status');
    // If this enqueue is lost, the sweeper finds the order through next_dispatch_at.
    if (to === 'READY') await enqueueDispatch(id).catch((e: Error) => console.error('enqueue failed', e.message));
  }
  return order;
}

export async function listOrders(actor: Actor, limit: number): Promise<OrderRow[]> {
  const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[actor.role];
  const { rows } = column
    ? await pool.query<OrderRow>(`SELECT * FROM orders WHERE ${column} = $1 ORDER BY placed_at DESC LIMIT $2`, [actor.id, limit])
    : await pool.query<OrderRow>('SELECT * FROM orders ORDER BY placed_at DESC LIMIT $1', [limit]);
  return rows;
}
