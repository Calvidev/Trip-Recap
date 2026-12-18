import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTimeline, countersAt, partialPath, stateAt } from "../src/lib/replay.ts";
import type { Place, Trip } from "../src/lib/types.ts";

const P = (city: string, country: string, lat: number, lon: number): Place => ({ name: city, city, country, lat, lon, code: null });
const MTY = P("Monterrey", "MX", 25.69, -100.32), CDG = P("Paris", "FR", 49.0, 2.55), LHR = P("London", "GB", 51.47, -0.45);
let id = 0;
const T = (origin: Place, dest: Place, departDate: string, mode: Trip["mode"], distanceKm: number) =>
  ({ id: ++id, mode, origin, dest, departDate, arriveDate: departDate, departTime: null, arriveTime: null, distanceKm, durationMin: null, flightNumber: null, airline: null, notes: null, source: "manual", externalId: null, groupId: null }) as unknown as Trip;

test("replay plays trips in date order and ends at the destination", () => {
  const tl = buildTimeline([T(CDG, LHR, "2025-03-02", "train", 340), T(MTY, CDG, "2025-03-01", "flight", 9000)]);
  assert.equal(tl.legs[0].trip.dest.city, "Paris");
  assert.ok(tl.legs[1].start >= tl.legs[0].start + tl.legs[0].move + tl.legs[0].hold - 1);
  const end = partialPath(tl.legs[0], 1).head;
  assert.deepEqual(end.map(Math.round), [3, 49]);
  const mid = stateAt(tl, tl.legs[1].start + 1);
  assert.equal(mid.index, 1);
  assert.equal(stateAt(tl, tl.total).f, 1);
  const c = countersAt(tl, 1, 1);
  assert.equal(c.trips, 2);
  assert.equal(c.countries, 3);
  assert.equal(Math.round(c.km), 9340);
});
