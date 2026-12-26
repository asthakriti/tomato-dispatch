import type { ServerResponse } from 'node:http';
import { newRedis } from '../lib/redis.js';
import { riderChannel, type RiderLocation } from './locations.js';
import { findOrder, locationFor, orderChannel, orderJson, type OrderRow } from './orders.js';

type Listener = (message: string) => void;

/** One Redis subscriber per process, fanned out in memory to any number of open streams. */
class Hub {
  private readonly sub = newRedis();
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor() {
    this.sub.on('message', (ch: string, msg: string) => this.listeners.get(ch)?.forEach((fn) => fn(msg)));
  }
  async on(channel: string, fn: Listener): Promise<() => void> {
    let set = this.listeners.get(channel);
    if (!set) this.listeners.set(channel, (set = new Set()));
    set.add(fn);
    // Sent every time: Redis treats it as a no-op, and awaiting it guarantees the subscription is live.
    await this.sub.subscribe(channel);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.listeners.get(channel) === set) {
        this.listeners.delete(channel);
        this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }
  close() { this.sub.disconnect(); }
}

export const hub = new Hub();
const open = new Set<ServerResponse>();
const TICK_MS = 10_000;
const isFinal = (o: OrderRow) => o.status === 'DELIVERED' || o.status === 'CANCELLED';

/** Every event carries the full picture, so a client can render from any single message. */
function payload(type: string, o: OrderRow, loc: RiderLocation | null) {
  const j = orderJson(o, loc);
  return {
    type, order_id: o.id, status: j.status, rider_id: j.rider_id,
    rider_location: j.rider_location, eta_seconds: j.eta_seconds, eta_at: j.eta_at, at: new Date().toISOString(),
  };
}

export async function streamOrder(res: ServerResponse, orderId: string): Promise<void> {
  let order: OrderRow;
  let loc: RiderLocation | null = null;
  let seq = 0;
  let closed = false;
  let offOrder = () => {};
  let offRider = () => {};
  let watched: string | null = null;
  let tick: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(tick);
    offOrder();
    offRider();
    open.delete(res);
  };
  res.on('close', cleanup);
  open.add(res);

  const send = (type: string) => {
    if (closed) return;
    // A client that stopped reading must not grow our memory; it can reconnect.
    if (res.writableLength > 256 * 1024) { res.destroy(); return; }
    res.write(`id: ${++seq}\nevent: ${type}\ndata: ${JSON.stringify(payload(type, order, loc))}\n\n`);
  };

  const refresh = async (type: string) => {
    if (closed) return;
    order = (await findOrder(orderId))!;
    const rider = isFinal(order) ? null : order.rider_id;
    if (rider !== watched) {
      offRider();
      offRider = () => {};
      watched = rider;
      if (rider) {
        const off = await hub.on(riderChannel(rider), (msg) => {
          // Location events are served from memory: no database work per ping.
          loc = JSON.parse(msg) as RiderLocation;
          send('location');
        });
        if (closed) { off(); return; }
        offRider = off;
      }
    }
    loc = await locationFor(order);
    send(type);
    if (isFinal(order)) { res.end(); cleanup(); }
  };

  // Refreshes run one at a time so events cannot overtake each other.
  let chain: Promise<void> = Promise.resolve();
  const schedule = (type: string) => {
    chain = chain.then(() => refresh(type)).catch((e: Error) => {
      console.error('tracking refresh failed', e.message);
      res.destroy();
    });
    return chain;
  };

  const off = await hub.on(orderChannel(orderId), (type) => { void schedule(type); }); // subscribe first, then read: no gap
  if (closed) { off(); return; }
  offOrder = off;
  await schedule('snapshot');
  if (!closed) tick = setInterval(() => { void schedule('eta'); }, TICK_MS);
}

export function closeTracking() {
  for (const res of open) res.end();
  hub.close();
}
