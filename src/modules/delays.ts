import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { travelSec } from '../lib/geo.js';
import { isOnline } from './locations.js';
import { dropoffOf, etaSeconds, pickupOf } from './eta.js';
import { locationFor, type OrderRow } from './orders.js';

export type DelayReason =
  | 'ON_TIME' | 'AWAITING_PAYMENT' | 'CANCELLED' | 'KITCHEN_SLOW' | 'NO_RIDER_AVAILABLE' | 'RIDERS_NOT_RESPONDING'
  | 'RIDER_OFFLINE' | 'RIDER_SLOW_TO_PICKUP' | 'SLOW_TRANSIT' | 'MULTIPLE_SMALL_DELAYS';

export const EXPLAIN: Record<DelayReason, string> = {
  ON_TIME: 'it is on schedule',
  AWAITING_PAYMENT: 'we have not received the payment yet, so the restaurant has not started',
  CANCELLED: 'it was cancelled',
  KITCHEN_SLOW: 'the restaurant took longer than usual to prepare it',
  NO_RIDER_AVAILABLE: 'no rider was free nearby when the food was ready',
  RIDERS_NOT_RESPONDING: 'riders who were offered it did not take it in time, so it had to move on to others',
  RIDER_OFFLINE: "we have stopped receiving the rider's location",
  RIDER_SLOW_TO_PICKUP: 'the rider took longer than expected to collect it from the restaurant',
  SLOW_TRANSIT: 'the trip from the restaurant to you is taking longer than expected',
  MULTIPLE_SMALL_DELAYS: 'several steps each ran slightly over',
};

export interface DelayReport {
  late: boolean;
  late_by_minutes: number;
  reason: DelayReason;
  explanation: string;
  stages: { stage: string; seconds: number; expected_seconds: number }[];
  offers: { lapsed: number; rejected: number };
}

/** Rule-based on recorded timestamps: the slowest stage relative to its budget is the reason. */
export function classify(o: OrderRow, offers: { lapsed: number; rejected: number }, riderOnline: boolean, eta: number | null, now = Date.now()): DelayReport {
  const secs = (from: Date | null, to: Date | null) => (from ? Math.max(0, ((to?.getTime() ?? now) - from.getTime()) / 1000) : 0);
  const end = o.delivered_at?.getTime() ?? now + (eta ?? 0) * 1000;
  const overMs = o.promised_at ? end - o.promised_at.getTime() : 0;
  const late = o.status !== 'CANCELLED' && overMs > 60_000;

  const stages = [
    { stage: 'preparation', reason: 'KITCHEN_SLOW' as DelayReason, seconds: secs(o.accepted_at, o.ready_at), expected_seconds: config.prepSec },
    {
      stage: 'finding_rider', reason: (offers.lapsed + offers.rejected > 0 ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE') as DelayReason,
      seconds: secs(o.ready_at, o.assigned_at), expected_seconds: 60,
    },
    { stage: 'pickup', reason: 'RIDER_SLOW_TO_PICKUP' as DelayReason, seconds: secs(o.assigned_at, o.picked_up_at), expected_seconds: 480 },
    {
      stage: 'transit', reason: 'SLOW_TRANSIT' as DelayReason,
      seconds: secs(o.picked_up_at, o.delivered_at), expected_seconds: Math.round(travelSec(pickupOf(o), dropoffOf(o)) + 120),
    },
  ].map((s) => ({ ...s, seconds: Math.round(s.seconds) }));

  let reason: DelayReason = 'ON_TIME';
  if (o.status === 'CANCELLED') reason = 'CANCELLED';
  else if (o.status === 'PLACED') reason = 'AWAITING_PAYMENT';
  else if (late) {
    const worst = stages.reduce((a, b) => (b.seconds - b.expected_seconds > a.seconds - a.expected_seconds ? b : a));
    if (o.rider_id && !o.delivered_at && !riderOnline) reason = 'RIDER_OFFLINE';
    else reason = worst.seconds - worst.expected_seconds > 60 ? worst.reason : 'MULTIPLE_SMALL_DELAYS';
  }
  return {
    late, late_by_minutes: late ? Math.round(overMs / 60_000) : 0, reason, explanation: EXPLAIN[reason],
    stages: stages.map(({ stage, seconds, expected_seconds }) => ({ stage, seconds, expected_seconds })), offers,
  };
}

export async function analyseDelay(o: OrderRow): Promise<DelayReport> {
  const [{ rows }, loc] = await Promise.all([
    pool.query<{ lapsed: number; rejected: number }>(
      `SELECT count(*) FILTER (WHERE status='EXPIRED')::int AS lapsed, count(*) FILTER (WHERE status='REJECTED')::int AS rejected FROM offers WHERE order_id = $1`, [o.id]),
    locationFor(o),
  ]);
  return classify(o, rows[0]!, isOnline(loc), etaSeconds(o, loc));
}

/** Ops view: late orders of the last 24 hours grouped by reason. */
export async function delayOverview() {
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders WHERE placed_at > now() - interval '24 hours' AND status <> 'CANCELLED'
        AND promised_at IS NOT NULL AND coalesce(delivered_at, now() + interval '1 hour') > promised_at ORDER BY promised_at LIMIT 200`);
  const by_reason: Partial<Record<DelayReason, number>> = {};
  const orders = [];
  for (const o of rows) {
    const d = await analyseDelay(o);
    if (!d.late) continue;
    by_reason[d.reason] = (by_reason[d.reason] ?? 0) + 1;
    orders.push({ order_id: o.id, status: o.status, reason: d.reason, late_by_minutes: d.late_by_minutes });
  }
  return { window_hours: 24, late_orders: orders.length, by_reason, orders };
}
