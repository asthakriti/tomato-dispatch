import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { withTx } from '../db/pool.js';
import { AppError, badRequest, conflict } from '../lib/errors.js';
import { applyTransition, lockOrder, publishOrder } from './orders.js';

const mac = (t: string, raw: Buffer) => createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest();

export const signPayload = (raw: string, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${mac(String(t), Buffer.from(raw)).toString('hex')}`;

export function verifySignature(header: string | undefined, raw: Buffer): void {
  const bad = (m: string) => new AppError(401, 'INVALID_SIGNATURE', m);
  if (!header) throw bad('Missing X-Signature header');
  const parts = header.split(',').map((p) => p.trim().split('=') as [string, string | undefined]);
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k, v]) => k === 'v1' && v && /^[0-9a-f]{64}$/i.test(v)).map(([, v]) => Buffer.from(v!, 'hex'));
  if (!t || !/^\d{1,12}$/.test(t) || sigs.length === 0) throw bad('Malformed X-Signature header');
  const expected = mac(t, raw);
  if (!sigs.some((s) => timingSafeEqual(s, expected))) throw bad('Signature does not match');
  if (Math.abs(Date.now() / 1000 - Number(t)) > config.webhookToleranceSec) throw bad('Signature timestamp is outside the allowed window');
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function handleWebhook(raw: Buffer): Promise<{ received: true; duplicate?: true; ignored?: true }> {
  let evt: { id?: unknown; type?: unknown; data?: { order_id?: unknown; amount?: unknown } };
  try { evt = JSON.parse(raw.toString('utf8')); } catch { throw badRequest('INVALID_JSON', 'Body is not valid JSON'); }
  if (!evt || typeof evt.id !== 'string' || !evt.id || evt.id.length > 200 || typeof evt.type !== 'string') {
    throw badRequest('VALIDATION_ERROR', 'Event needs a string id and type');
  }
  if (evt.type !== 'payment.succeeded') return { received: true, ignored: true };
  const { order_id: orderId, amount } = evt.data ?? {};
  if (typeof orderId !== 'string' || !UUID.test(orderId) || typeof amount !== 'number' || !(amount > 0 && amount < 1e9)) {
    throw badRequest('VALIDATION_ERROR', 'data.order_id must be a UUID and data.amount a positive number');
  }
  const hash = createHash('sha256').update(JSON.stringify([evt.type, orderId, amount])).digest('hex');
  const eventId = evt.id;

  const fresh = await withTx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const inserted = await tx.query(
      'INSERT INTO payment_events (id, order_id, amount, payload_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [eventId, orderId, amount, hash]);
    if (!inserted.rowCount) {
      const seen = (await tx.query<{ payload_hash: string }>('SELECT payload_hash FROM payment_events WHERE id = $1', [eventId])).rows[0]!;
      if (seen.payload_hash !== hash) throw conflict('EVENT_ID_REUSED', 'This event id was already used with different data');
      return false;
    }
    // Throwing rolls the insert back, so a corrected event can still be processed.
    if (Math.round(amount * 100) !== Math.round(order.total * 100)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total', { expected: order.total, received: amount });
    }
    if (order.payment_status !== 'PENDING') return true; // a second payment event for a paid order: recorded, no effect
    if (order.status === 'CANCELLED') {
      await tx.query(`UPDATE orders SET payment_status = 'REFUND_DUE' WHERE id = $1`, [orderId]);
      return true;
    }
    await tx.query(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [orderId]);
    await applyTransition(tx, { ...order, payment_status: 'PAID' }, 'ACCEPTED', { id: null, role: 'payment' });
    return true;
  });
  if (!fresh) return { received: true, duplicate: true };
  publishOrder(orderId, 'status');
  return { received: true };
}
