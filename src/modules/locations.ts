import { redis } from '../lib/redis.js';
import { config } from '../config.js';
import type { LatLng } from '../lib/geo.js';

/**
 * Rider locations live only in Redis. A ping is one pipelined round trip of four
 * O(log N) commands and never touches Postgres.
 */
const GEO = 'riders:geo'; //   GEO set: rider id -> position
const SEEN = 'riders:seen'; // sorted set: rider id -> last ping, ms
const lastKey = (id: string) => `rider:${id}:loc`;
export const riderChannel = (id: string) => `rider:${id}`;

export interface RiderLocation extends LatLng { at: number }

export async function recordPing(riderId: string, p: LatLng): Promise<RiderLocation> {
  const loc = { lat: p.lat, lng: p.lng, at: Date.now() };
  const json = JSON.stringify(loc);
  const results = await redis
    .pipeline()
    .geoadd(GEO, p.lng, p.lat, riderId)
    .zadd(SEEN, loc.at, riderId)
    .set(lastKey(riderId), json, 'EX', 86_400)
    .publish(riderChannel(riderId), json)
    .exec();
  const failed = results?.find(([err]) => err);
  if (failed) throw failed[0]!;
  return loc;
}

export async function getLocation(riderId: string): Promise<RiderLocation | null> {
  const raw = await redis.get(lastKey(riderId));
  return raw ? (JSON.parse(raw) as RiderLocation) : null;
}

export const isOnline = (loc: RiderLocation | null) => loc !== null && Date.now() - loc.at < config.riderOfflineMs;

/** Online riders within the radius, nearest first. Staleness is checked here, not left to the sweeper. */
export async function nearbyRiders(p: LatLng, radiusM: number, limit = 500): Promise<{ id: string; distanceM: number }[]> {
  const hits = (await redis.geosearch(
    GEO, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
  )) as [string, string][];
  if (hits.length === 0) return [];
  const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
  const cutoff = Date.now() - config.riderOfflineMs;
  return hits
    .filter((_, i) => Number(seen[i] ?? 0) > cutoff)
    .map(([id, d]) => ({ id, distanceM: Number(d) }));
}

/** Atomic, so a ping landing during the sweep is never thrown away. */
const SWEEP = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #ids > 0 then
  redis.call('ZREM', KEYS[1], unpack(ids))
  redis.call('ZREM', KEYS[2], unpack(ids))
end
return ids`;

export async function sweepOffline(): Promise<string[]> {
  return (await redis.eval(SWEEP, 2, SEEN, GEO, Date.now() - config.riderOfflineMs)) as string[];
}

export const onlineCount = () => redis.zcount(SEEN, Date.now() - config.riderOfflineMs, '+inf');
