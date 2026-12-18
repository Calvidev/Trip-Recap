import { greatCircle, haversineKm } from "./geo.ts";
import type { Mode, Trip } from "./types";

/** One animated leg: its path (lon/lat), when it starts and how long it draws. */
export interface Leg {
  trip: Trip;
  path: [number, number][];
  cum: number[]; // cumulative km along the path, cum[last] = total
  start: number; // ms from the start of the replay
  move: number; // ms spent drawing the line
  hold: number; // ms paused at the destination afterwards
}

export interface Timeline {
  legs: Leg[];
  total: number; // ms
}

/** Path for a trip: a great circle for flights, a straight (but finely sampled) line on the ground. */
export function tripPath(t: Trip): [number, number][] {
  if (t.mode === "flight") return greatCircle(t.origin.lat, t.origin.lon, t.dest.lat, t.dest.lon, 96).map(([la, lo]) => [lo, la]);
  let lon2 = t.dest.lon;
  if (lon2 - t.origin.lon > 180) lon2 -= 360;
  if (lon2 - t.origin.lon < -180) lon2 += 360;
  const n = 24;
  return Array.from({ length: n + 1 }, (_, i) => [t.origin.lon + ((lon2 - t.origin.lon) * i) / n, t.origin.lat + ((t.dest.lat - t.origin.lat) * i) / n]);
}

const sortKey = (t: Trip) => `${t.departDate} ${t.departTime ?? "12:00"}`;

/**
 * Lays trips out one after another. Longer trips take a bit longer, but the whole
 * replay stays watchable: roughly `targetMs` however many trips there are.
 */
export function buildTimeline(trips: Trip[], targetMs = 45000): Timeline {
  const sorted = [...trips].filter((t) => t.origin && t.dest).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  if (!sorted.length) return { legs: [], total: 0 };
  // Weight by distance, compressed so a 10,000 km flight isn't 100× a 100 km drive.
  const weight = (t: Trip) => 1 + Math.log10(1 + Math.max(t.distanceKm, 1) / 50);
  const sum = sorted.reduce((s, t) => s + weight(t), 0);
  const unit = Math.min(1600, Math.max(320, targetMs / sum));
  let at = 600; // a beat before the first leg
  const legs = sorted.map((trip) => {
    const path = tripPath(trip);
    const cum = [0];
    for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + haversineKm(path[i - 1][1], path[i - 1][0], path[i][1], path[i][0]));
    const span = unit * weight(trip);
    const leg = { trip, path, cum, start: at, move: span * 0.75, hold: span * 0.25 };
    at += span;
    return leg;
  });
  return { legs, total: at + 2500 }; // and a pause on the finished map
}

/** Ease in and out so vehicles accelerate off the origin and settle at the destination. */
export const ease = (f: number) => (f < 0.5 ? 4 * f * f * f : 1 - (-2 * f + 2) ** 3 / 2);

/** The part of the path drawn at fraction `f` (by distance), ending exactly at the head. */
export function partialPath(leg: Leg, f: number): { line: [number, number][]; head: [number, number]; bearing: number } {
  const { path, cum } = leg;
  const total = cum[cum.length - 1];
  if (f >= 1 || total === 0) return { line: path, head: path[path.length - 1], bearing: bearingOf(path[Math.max(0, path.length - 2)], path[path.length - 1]) };
  const d = Math.max(0, f) * total;
  let i = 1;
  while (i < cum.length - 1 && cum[i] < d) i++;
  const seg = cum[i] - cum[i - 1] || 1;
  const k = (d - cum[i - 1]) / seg;
  const a = path[i - 1], b = path[i];
  const head: [number, number] = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
  return { line: [...path.slice(0, i), head], head, bearing: bearingOf(a, b) };
}

/** Compass bearing in degrees from a to b (lon/lat). */
export function bearingOf(a: [number, number], b: [number, number]): number {
  const φ1 = (a[1] * Math.PI) / 180, φ2 = (b[1] * Math.PI) / 180, Δλ = ((b[0] - a[0]) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Where the replay is at time `ms`: the active leg (if any) and how far along it is. */
export function stateAt(tl: Timeline, ms: number): { index: number; f: number; moving: boolean } {
  const { legs } = tl;
  if (!legs.length || ms < legs[0].start) return { index: -1, f: 0, moving: false };
  let lo = 0, hi = legs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (legs[mid].start <= ms) lo = mid;
    else hi = mid - 1;
  }
  const leg = legs[lo];
  const into = ms - leg.start;
  return into < leg.move ? { index: lo, f: ease(into / leg.move), moving: true } : { index: lo, f: 1, moving: false };
}

/** Running totals up to and including leg `index` at fraction `f`. */
export function countersAt(tl: Timeline, index: number, f: number) {
  let km = 0;
  const countries = new Set<string>();
  const cities = new Set<string>();
  const byMode: Partial<Record<Mode, number>> = {};
  for (let i = 0; i <= index && i < tl.legs.length; i++) {
    const t = tl.legs[i].trip;
    const done = i < index || f >= 1;
    km += t.distanceKm * (done ? 1 : f);
    countries.add(t.origin.country);
    cities.add(`${t.origin.city}|${t.origin.country}`);
    if (done) {
      countries.add(t.dest.country);
      cities.add(`${t.dest.city}|${t.dest.country}`);
      byMode[t.mode] = (byMode[t.mode] ?? 0) + 1;
    }
  }
  return { km, countries: countries.size, cities: cities.size, trips: index + (f >= 1 ? 1 : 0), byMode };
}
