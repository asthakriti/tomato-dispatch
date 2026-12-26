import { config } from '../config.js';

export interface LatLng { lat: number; lng: number }

const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function distanceM(a: LatLng, b: LatLng): number {
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Streets are longer than straight lines; 1.3 is a common urban detour factor. */
export const travelSec = (a: LatLng, b: LatLng) => (distanceM(a, b) * 1.3) / config.riderSpeedMps;

/** Random point within `radiusM` of `p`, uniform over the disc. */
export function scatter(p: LatLng, radiusM: number): LatLng {
  const r = radiusM * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return {
    lat: Math.max(-85, Math.min(85, p.lat + (r * Math.cos(t)) / 111_320)),
    lng: Math.max(-180, Math.min(180, p.lng + (r * Math.sin(t)) / (111_320 * Math.max(0.05, Math.cos(rad(p.lat)))))),
  };
}
