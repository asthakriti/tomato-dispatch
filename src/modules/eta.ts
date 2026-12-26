import { config } from '../config.js';
import { travelSec, type LatLng } from '../lib/geo.js';
import type { OrderRow } from './orders.js';

const PICKUP_SEC = 90;
const HANDOVER_SEC = 60;
/** Assumed until a rider is known: time to win a rider plus a 1.5 km approach. */
const FIND_RIDER_SEC = 45;
const APPROACH_SEC = (1500 * 1.3) / config.riderSpeedMps;

export const pickupOf = (o: OrderRow): LatLng => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropoffOf = (o: OrderRow): LatLng => ({ lat: o.dropoff_lat, lng: o.dropoff_lng });
const since = (d: Date | null, now: number) => (d ? (now - d.getTime()) / 1000 : 0);

/** Seconds until delivery, or null when the order is finished. */
export function etaSeconds(o: OrderRow, rider: LatLng | null, now = Date.now()): number | null {
  const lastLeg = travelSec(pickupOf(o), dropoffOf(o)) + HANDOVER_SEC;
  switch (o.status) {
    case 'PLACED':
      return Math.round(config.prepSec + FIND_RIDER_SEC + APPROACH_SEC + PICKUP_SEC + lastLeg);
    case 'ACCEPTED': {
      const prepLeft = Math.max(60, config.prepSec - since(o.accepted_at, now));
      return Math.round(prepLeft + FIND_RIDER_SEC + APPROACH_SEC + PICKUP_SEC + lastLeg);
    }
    case 'READY': {
      if (!o.rider_id) return Math.round(FIND_RIDER_SEC + APPROACH_SEC + PICKUP_SEC + lastLeg);
      return Math.round((rider ? travelSec(rider, pickupOf(o)) : APPROACH_SEC) + PICKUP_SEC + lastLeg);
    }
    case 'PICKED_UP': {
      if (rider) return Math.round(travelSec(rider, dropoffOf(o)) + HANDOVER_SEC);
      return Math.round(Math.max(HANDOVER_SEC, lastLeg - since(o.picked_up_at, now)));
    }
    default:
      return null;
  }
}

/** The delivery promise, fixed when the order is accepted. */
export const promisedSeconds = (o: OrderRow) => etaSeconds({ ...o, status: 'PLACED' }, null)! + 300;
