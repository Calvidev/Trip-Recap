"use client";
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import { C, offlineStyle, sphericalCenter, vectorStyle } from "./MapView";
import { cityLabel } from "./PlacesPanel";
import { MODE_META, fmtDate } from "@/lib/format";
import { buildTimeline, countersAt, partialPath, stateAt, type Timeline } from "@/lib/replay";
import type { Mode, Trip } from "@/lib/types";

interface Props {
  trips: Trip[]; // past trips to replay, any order
  title: string; // "2025" or "All time"
  onClose: () => void;
}

const EARTH_KM = 40075;
const EMPTY: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };
const PLANE = new Path2D("M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z");

/** Vehicle icons drawn once on a canvas: a plane that turns with its route, and round badges for the ground. */
function addIcons(map: maplibregl.Map) {
  const make = (name: string, draw: (ctx: CanvasRenderingContext2D) => void) => {
    if (map.hasImage(name)) return;
    const c = document.createElement("canvas");
    c.width = c.height = 72;
    const ctx = c.getContext("2d")!;
    draw(ctx);
    map.addImage(name, ctx.getImageData(0, 0, 72, 72), { pixelRatio: 2 });
  };
  make("v-flight", (ctx) => {
    ctx.translate(36, 36);
    ctx.scale(2.4, 2.4);
    ctx.translate(-11.5, -12);
    ctx.shadowColor = "rgba(0,0,0,0.6)";
    ctx.shadowBlur = 4;
    ctx.fillStyle = "#fff";
    ctx.fill(PLANE);
  });
  for (const mode of ["train", "drive", "bus", "ferry"] as Mode[]) {
    make(`v-${mode}`, (ctx) => {
      ctx.beginPath();
      ctx.arc(36, 36, 30, 0, Math.PI * 2);
      ctx.fillStyle = "#fff";
      ctx.fill();
      ctx.lineWidth = 5;
      ctx.strokeStyle = MODE_META[mode].color;
      ctx.stroke();
      ctx.font = "34px 'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji',sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(MODE_META[mode].icon, 36, 38);
    });
  }
}

function addLayers(map: maplibregl.Map) {
  if (map.getSource("done")) return;
  for (const s of ["done", "active", "visited", "head"]) map.addSource(s, { type: "geojson", data: EMPTY });
  map.addLayer({ id: "done-glow", type: "line", source: "done", layout: { "line-cap": "round" }, paint: { "line-color": ["get", "color"], "line-width": 6, "line-blur": 5, "line-opacity": 0.25 } });
  map.addLayer({ id: "done-air", type: "line", source: "done", filter: ["!", ["get", "ground"]], layout: { "line-cap": "round" }, paint: { "line-color": ["get", "color"], "line-width": 2, "line-opacity": 0.75 } });
  map.addLayer({ id: "done-ground", type: "line", source: "done", filter: ["get", "ground"], layout: { "line-cap": "round" }, paint: { "line-color": ["get", "color"], "line-width": 2, "line-dasharray": [1.5, 2], "line-opacity": 0.75 } });
  map.addLayer({ id: "active-glow", type: "line", source: "active", layout: { "line-cap": "round" }, paint: { "line-color": ["get", "color"], "line-width": 14, "line-blur": 8, "line-opacity": 0.55 } });
  map.addLayer({ id: "active", type: "line", source: "active", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": 3.5 } });
  map.addLayer({ id: "visited", type: "circle", source: "visited",
    paint: { "circle-radius": ["case", ["get", "latest"], 6, 3.5], "circle-color": "#e8ecf3", "circle-stroke-color": "#4f8cff", "circle-stroke-width": ["case", ["get", "latest"], 3, 1.5] } });
  map.addLayer({ id: "visited-label", type: "symbol", source: "visited", filter: ["get", "latest"],
    layout: { "text-field": ["get", "label"], "text-font": ["Noto Sans Regular"], "text-size": 15, "text-offset": [0, 1.1], "text-anchor": "top", "text-allow-overlap": true },
    paint: { "text-color": "#fff", "text-halo-color": C.ocean, "text-halo-width": 1.6 } });
  map.addLayer({ id: "head", type: "symbol", source: "head",
    layout: { "icon-image": ["get", "icon"], "icon-rotate": ["get", "bearing"], "icon-rotation-alignment": "map", "icon-allow-overlap": true, "icon-ignore-placement": true } });
}

const wrap = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;
const legZoom = (km: number, room: number) => Math.max(1, Math.min(5.2, Math.log2(28000 / Math.max(km * 0.65, 220)) - 1.6 + Math.log2(Math.max(0.6, room / 340))));

interface Hud {
  date: string;
  leg: string;
  trips: number;
  km: number;
  countries: number;
  cities: number;
  done: boolean;
  progress: number;
}

/** HUD text for time `ms`, shared by the on-screen overlay and the recorded video. */
function hudAt(tl: Timeline, ms: number): Hud {
  const s = stateAt(tl, ms);
  const leg = tl.legs[Math.max(0, s.index)];
  const c = countersAt(tl, s.index, s.f);
  const t = leg?.trip;
  const last = tl.legs[tl.legs.length - 1];
  return {
    date: t ? fmtDate(t.departDate, { month: "long", year: "numeric" }) : "",
    leg: t && s.index >= 0 ? `${MODE_META[t.mode].icon}  ${cityLabel(t.origin.city).name} → ${cityLabel(t.dest.city).name}` : "",
    trips: c.trips,
    km: c.km,
    countries: c.countries,
    cities: c.cities,
    done: !!last && ms >= last.start + last.move + last.hold,
    progress: tl.total ? Math.min(1, ms / tl.total) : 0,
  };
}

/** Draws the HUD onto the video frame (the on-screen HTML overlay isn't part of the map canvas). */
function drawHud(ctx: CanvasRenderingContext2D, h: Hud, title: string, W: number, H: number) {
  const u = Math.min(W, H) / 400; // 1 unit ≈ 1 CSS px on a phone
  ctx.save();
  const top = ctx.createLinearGradient(0, 0, 0, 130 * u);
  top.addColorStop(0, "rgba(4,6,11,0.85)");
  top.addColorStop(1, "rgba(4,6,11,0)");
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, W, 130 * u);
  const bot = ctx.createLinearGradient(0, H - 120 * u, 0, H);
  bot.addColorStop(0, "rgba(4,6,11,0)");
  bot.addColorStop(1, "rgba(4,6,11,0.9)");
  ctx.fillStyle = bot;
  ctx.fillRect(0, H - 120 * u, W, 120 * u);

  const font = (px: number, weight = 600) => `${weight} ${px * u}px -apple-system, 'Segoe UI', Roboto, sans-serif`;
  ctx.textBaseline = "top";
  ctx.fillStyle = "#8b95a7";
  ctx.font = font(12, 600);
  ctx.fillText(`TRIP RECAP · ${title.toUpperCase()}`, 20 * u, 22 * u);
  ctx.fillStyle = "#fff";
  ctx.font = font(26, 700);
  ctx.fillText(h.date, 20 * u, 40 * u);
  ctx.font = font(15, 500);
  ctx.fillStyle = "#d5dbe6";
  ctx.fillText(h.leg, 20 * u, 74 * u, W - 40 * u);

  const stats: [string, string][] = [
    [h.trips.toLocaleString(), h.trips === 1 ? "trip" : "trips"],
    [Math.round(h.km).toLocaleString(), "km"],
    [String(h.countries), h.countries === 1 ? "country" : "countries"],
    [String(h.cities), h.cities === 1 ? "city" : "cities"],
  ];
  const colW = (W - 40 * u) / stats.length;
  stats.forEach(([v, l], i) => {
    const x = 20 * u + colW * i;
    ctx.fillStyle = "#fff";
    ctx.font = font(22, 700);
    ctx.fillText(v, x, H - 70 * u);
    ctx.fillStyle = "#8b95a7";
    ctx.font = font(12, 500);
    ctx.fillText(l, x, H - 42 * u);
  });

  if (h.done) {
    ctx.fillStyle = "rgba(4,6,11,0.55)";
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = "center";
    ctx.fillStyle = "#8b95a7";
    ctx.font = font(14, 600);
    ctx.fillText(title.toUpperCase(), W / 2, H / 2 - 90 * u);
    ctx.fillStyle = "#fff";
    ctx.font = font(44, 800);
    ctx.fillText(`${Math.round(h.km).toLocaleString()} km`, W / 2, H / 2 - 66 * u);
    ctx.font = font(16, 500);
    ctx.fillStyle = "#d5dbe6";
    ctx.fillText(`${(h.km / EARTH_KM).toFixed(1)}× around the Earth`, W / 2, H / 2 - 10 * u);
    ctx.fillText(`${h.trips} trips · ${h.countries} countries · ${h.cities} cities`, W / 2, H / 2 + 16 * u);
  }
  ctx.restore();
}

/** One video frame: the map (on the dark background the transparent globe edge needs) plus the HUD. */
function drawFrame(ctx: CanvasRenderingContext2D, src: HTMLCanvasElement, h: Hud, title: string) {
  const { width: W, height: H } = ctx.canvas;
  ctx.fillStyle = C.space;
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(src, 0, 0, W, H);
  drawHud(ctx, h, title, W, H);
}

/** An H.264 profile this browser can encode with WebCodecs, if any (Safari 16.4+, Chrome 94+). */
async function pickCodec(): Promise<string | null> {
  if (typeof VideoEncoder === "undefined") return null;
  for (const codec of ["avc1.640033", "avc1.640028", "avc1.4d0033", "avc1.42003e"]) {
    try {
      const r = await VideoEncoder.isConfigSupported({ codec, width: 1080, height: 1920, bitrate: 10_000_000, framerate: 30 });
      if (r.supported) return codec;
    } catch { /* try the next one */ }
  }
  return null;
}

function pickMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return ["video/mp4;codecs=avc1.42E01E", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find((m) => MediaRecorder.isTypeSupported(m));
}

export default function TripReplay({ trips, title, onClose }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const tl = useMemo(() => buildTimeline(trips), [trips]);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [hud, setHud] = useState<Hud>(() => hudAt(tl, 0));
  const [rec, setRec] = useState<"idle" | "recording" | "exporting" | "ready">("idle");
  const [video, setVideo] = useState<{ url: string; file: File } | null>(null);
  const canRecord = useMemo(() => typeof VideoEncoder !== "undefined" || !!pickMime(), []);

  // Mutable animation state, read inside requestAnimationFrame.
  const clock = useRef({ ms: 0, last: 0, playing: true, speed: 1 });
  clock.current.playing = playing;
  clock.current.speed = speed;
  const cam = useRef<{ lon: number; lat: number; zoom: number } | null>(null);
  const shown = useRef(-2); // last leg index whose "done" layers were drawn
  const recorder = useRef<{ mr: MediaRecorder; canvas: HTMLCanvasElement; chunks: Blob[] } | null>(null);
  const hudRef = useRef(hud);
  // Advances the scene to `ms` (camera smoothed over `dt`); set by the animation effect.
  const step = useRef<((ms: number, dt: number) => Hud) | null>(null);
  const exporting = useRef<{ cancelled: boolean } | null>(null);
  const [exportPct, setExportPct] = useState(0);

  useEffect(() => {
    if (!el.current) return;
    const first = tl.legs[0]?.trip.origin;
    const map = new maplibregl.Map({
      container: el.current,
      style: vectorStyle,
      center: first ? [first.lon, first.lat] : [0, 20],
      zoom: 2.5,
      interactive: false,
      attributionControl: { compact: true },
      canvasContextAttributes: { preserveDrawingBuffer: true }, // lets us copy frames into the video
      fadeDuration: 0,
    });
    mapRef.current = map;
    let fellBack = false;
    map.on("error", (e) => {
      if (!fellBack && (e as { sourceId?: string }).sourceId === "omt") {
        fellBack = true;
        map.setStyle(offlineStyle);
      }
    });
    map.on("style.load", () => {
      try { map.setProjection({ type: "globe" }); } catch { /* flat is fine */ }
      addIcons(map);
      addLayers(map);
      shown.current = -2;
      setReady(true);
    });
    return () => map.remove();
  }, [tl]);

  const restart = useCallback(() => {
    clock.current.ms = 0;
    cam.current = null;
    shown.current = -2;
    setPlaying(true);
  }, []);

  // The animation loop.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || !tl.legs.length) return;
    let raf = 0;
    let lastHud = 0;
    const allPts = tl.legs.flatMap((l) => [[l.trip.origin.lon, l.trip.origin.lat], [l.trip.dest.lon, l.trip.dest.lat]] as [number, number][]);
    const overview = sphericalCenter(allPts);

    step.current = (ms: number, dt: number) => {
      const s = stateAt(tl, ms);
      const h = hudAt(tl, ms);

      // Finished legs and the cities reached so far: only redrawn when a leg completes.
      const doneUpTo = s.f >= 1 ? s.index : s.index - 1;
      if (doneUpTo !== shown.current) {
        shown.current = doneUpTo;
        const legs = tl.legs.slice(0, doneUpTo + 1);
        (map.getSource("done") as GeoJSONSource).setData({
          type: "FeatureCollection",
          features: legs.map((l) => ({ type: "Feature", properties: { color: MODE_META[l.trip.mode].color, ground: l.trip.mode !== "flight" }, geometry: { type: "LineString", coordinates: l.path } })),
        });
        const places = new Map<string, { lon: number; lat: number; label: string }>();
        const startAt = tl.legs[0].trip.origin;
        places.set(`${startAt.city}|${startAt.country}`, { lon: startAt.lon, lat: startAt.lat, label: cityLabel(startAt.city).name });
        legs.forEach((l) => places.set(`${l.trip.dest.city}|${l.trip.dest.country}`, { lon: l.trip.dest.lon, lat: l.trip.dest.lat, label: cityLabel(l.trip.dest.city).name }));
        const latest = legs.length ? legs[legs.length - 1].trip.dest : startAt;
        (map.getSource("visited") as GeoJSONSource).setData({
          type: "FeatureCollection",
          features: [...places.entries()].map(([k, p]) => ({ type: "Feature", properties: { label: p.label, latest: k === `${latest.city}|${latest.country}` }, geometry: { type: "Point", coordinates: [p.lon, p.lat] } })),
        });
      }

      // The leg being travelled: a growing line with the vehicle at its tip.
      const leg = s.index >= 0 ? tl.legs[s.index] : null;
      let focus: [number, number];
      let zoom: number;
      const w = map.getContainer().clientWidth, hgt = map.getContainer().clientHeight;
      const room = Math.min(w, hgt - 220);
      if (leg && s.moving) {
        const p = partialPath(leg, s.f);
        const color = MODE_META[leg.trip.mode].color;
        (map.getSource("active") as GeoJSONSource).setData({ type: "Feature", properties: { color }, geometry: { type: "LineString", coordinates: p.line } });
        (map.getSource("head") as GeoJSONSource).setData({
          type: "Feature",
          properties: { icon: `v-${leg.trip.mode}`, bearing: leg.trip.mode === "flight" ? p.bearing : 0 },
          geometry: { type: "Point", coordinates: p.head },
        });
        focus = p.head;
        zoom = legZoom(leg.trip.distanceKm, room);
      } else {
        (map.getSource("active") as GeoJSONSource).setData(EMPTY);
        (map.getSource("head") as GeoJSONSource).setData(EMPTY);
        if (h.done) {
          focus = overview.center;
          zoom = Math.max(0.3, Math.min(4.5, Math.log2(28000 / Math.max(overview.radiusKm, 50)) - 2 + Math.log2(Math.max(0.6, room / 340))));
        } else {
          const next = tl.legs[s.index + 1] ?? leg;
          const at = leg ? leg.trip.dest : tl.legs[0].trip.origin;
          focus = [at.lon, at.lat];
          zoom = legZoom((next ?? leg)?.trip.distanceKm ?? 500, room);
        }
      }

      // Camera glides after the vehicle instead of jumping.
      const k = 1 - Math.exp(-dt / (h.done ? 700 : 380));
      const cm = cam.current ?? { lon: focus[0], lat: focus[1], zoom };
      cm.lon = wrap(cm.lon + wrap(focus[0] - cm.lon) * k);
      cm.lat += (focus[1] - cm.lat) * k;
      cm.zoom += (zoom - cm.zoom) * k * 0.7;
      cam.current = cm;
      map.jumpTo({ center: [cm.lon, cm.lat], zoom: cm.zoom, padding: { top: 120, bottom: 110, left: 0, right: 0 } });
      return h;
    };

    const frame = (now: number) => {
      const c = clock.current;
      const dt = c.last ? Math.min(100, now - c.last) : 16;
      c.last = now;
      if (exporting.current) {
        // The export drives the scene frame by frame; just keep the loop alive.
        raf = requestAnimationFrame(frame);
        return;
      }
      if (c.playing) c.ms = Math.min(tl.total, c.ms + dt * c.speed);
      const h = step.current!(c.ms, dt);

      if (now - lastHud > 90 || h.done !== hudRef.current.done) {
        lastHud = now;
        hudRef.current = h;
        setHud(h);
      }

      // Recording: copy the map frame plus the HUD into the video canvas.
      const r = recorder.current;
      if (r) {
        const ctx = r.canvas.getContext("2d")!;
        drawFrame(ctx, map.getCanvas(), h, title);
        if (c.ms >= tl.total && r.mr.state === "recording") r.mr.stop();
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [ready, tl, title]);

  /**
   * Renders the replay frame by frame at exactly 30 fps and encodes it to MP4 with
   * WebCodecs. Slower than real time on a phone, but the video is always smooth,
   * unlike recording the screen live (Safari drops most frames doing that).
   */
  async function exportVideo() {
    const map = mapRef.current;
    const codec = await pickCodec();
    if (!map || !codec || !step.current) return startRecording(); // older browsers: live recording
    const fps = 30;
    const src = map.getCanvas();
    const scale = Math.min(1, 1920 / Math.max(src.width, src.height));
    const width = Math.floor((src.width * scale) / 2) * 2, height = Math.floor((src.height * scale) / 2) * 2;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: "avc", width, height, frameRate: fps }, fastStart: "in-memory" });
    let failed: unknown = null;
    const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (failed = e) });
    encoder.configure({ codec, width, height, bitrate: 10_000_000, framerate: fps });

    const job = { cancelled: false };
    exporting.current = job;
    setRec("exporting");
    setExportPct(0);
    setPlaying(false);
    cam.current = null;
    shown.current = -2;
    const perFrame = (1000 / fps) * speed; // replay ms covered by one video frame
    const frames = Math.ceil(tl.total / perFrame);
    try {
      for (let i = 0; i <= frames && !job.cancelled && !failed; i++) {
        const ms = Math.min(tl.total, i * perFrame);
        const h = step.current(ms, perFrame);
        // Wait until the map has drawn this frame (new line data and tiles included).
        map.triggerRepaint();
        await new Promise<void>((done) => {
          const t = setTimeout(done, 300);
          map.once("idle", () => { clearTimeout(t); done(); });
        });
        drawFrame(ctx, src, h, title);
        const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
        encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
        frame.close();
        while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
        if (i % 10 === 0) {
          setExportPct(i / frames);
          setHud(h);
        }
      }
      if (job.cancelled || failed) {
        encoder.close();
        if (failed) console.error(failed);
        setRec("idle");
        return;
      }
      await encoder.flush();
      muxer.finalize();
      const blob = new Blob([muxer.target.buffer], { type: "video/mp4" });
      const file = new File([blob], `trip-recap-${title.toLowerCase().replace(/\s+/g, "-")}.mp4`, { type: "video/mp4" });
      setVideo((v) => {
        if (v) URL.revokeObjectURL(v.url);
        return { url: URL.createObjectURL(blob), file };
      });
      clock.current.ms = tl.total;
      setHud(hudAt(tl, tl.total));
      setRec("ready");
    } finally {
      exporting.current = null;
    }
  }

  function startRecording() {
    const map = mapRef.current;
    const mime = pickMime();
    if (!map || !mime) return;
    const src = map.getCanvas();
    const canvas = document.createElement("canvas");
    // Even dimensions keep H.264 encoders happy; cap the size so phones keep up.
    const scale = Math.min(1, 1920 / Math.max(src.width, src.height));
    canvas.width = Math.floor((src.width * scale) / 2) * 2;
    canvas.height = Math.floor((src.height * scale) / 2) * 2;
    const mr = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    const chunks: Blob[] = [];
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mr.onstop = () => {
      recorder.current = null;
      const type = mime.split(";")[0];
      const blob = new Blob(chunks, { type });
      const file = new File([blob], `trip-recap-${title.toLowerCase().replace(/\s+/g, "-")}.${type === "video/mp4" ? "mp4" : "webm"}`, { type });
      setVideo((v) => {
        if (v) URL.revokeObjectURL(v.url);
        return { url: URL.createObjectURL(blob), file };
      });
      setRec("ready");
    };
    recorder.current = { mr, canvas, chunks };
    restart();
    mr.start(1000);
    setRec("recording");
  }

  function cancelRecording() {
    if (exporting.current) exporting.current.cancelled = true;
    const r = recorder.current;
    recorder.current = null;
    if (r && r.mr.state === "recording") {
      r.mr.onstop = null;
      r.mr.stop();
    }
    setRec("idle");
  }

  async function share() {
    if (!video) return;
    if (navigator.canShare?.({ files: [video.file] })) {
      try {
        await navigator.share({ files: [video.file], title: `Trip Recap ${title}` });
        return;
      } catch { /* cancelled, or not allowed: fall back to a download */ }
    }
    const a = document.createElement("a");
    a.href = video.url;
    a.download = video.file.name;
    a.click();
  }

  useEffect(() => () => { recorder.current?.mr.stop(); }, []);
  useEffect(() => () => { if (video) URL.revokeObjectURL(video.url); }, [video]);

  const recording = rec === "recording" || rec === "exporting";

  return (
    <div className="fixed inset-0 z-[70] bg-[#04060b] text-fg">
      <div className="absolute inset-0">
        <div ref={el} className="h-full w-full" />
      </div>

      {/* Top: when and where */}
      <div className="pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-[#04060b]/90 to-transparent px-5 pb-10" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 12px) + 10px)" }}>
        <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">Trip Recap · {title}</div>
        <div className="mt-1 text-[26px] font-bold leading-tight">{hud.date || " "}</div>
        <div className="mt-0.5 truncate pr-12 text-[15px] text-[#d5dbe6]">{hud.leg}</div>
      </div>

      {!recording && (
        <button onClick={onClose} className="absolute right-4 z-10 grid h-10 w-10 place-items-center rounded-full bg-panel/80 text-2xl text-muted backdrop-blur" style={{ top: "calc(max(env(safe-area-inset-top), 12px) + 8px)" }} aria-label="Close">×</button>
      )}

      {/* Bottom: running totals and controls */}
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#04060b] via-[#04060b]/85 to-transparent px-5 pt-12" style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 16px)" }}>
        <div className="grid grid-cols-4 gap-2">
          {([[hud.trips.toLocaleString(), hud.trips === 1 ? "trip" : "trips"], [Math.round(hud.km).toLocaleString(), "km"], [hud.countries, hud.countries === 1 ? "country" : "countries"], [hud.cities, hud.cities === 1 ? "city" : "cities"]] as const).map(([v, l]) => (
            <div key={l}>
              <div className="text-[22px] font-bold tabular-nums leading-tight">{v}</div>
              <div className="text-xs text-muted">{l}</div>
            </div>
          ))}
        </div>
        <div className="mt-4 h-1 overflow-hidden rounded-full bg-white/10">
          <div className="h-full rounded-full bg-accent" style={{ width: `${hud.progress * 100}%` }} />
        </div>
        {recording ? (
          <div className="mt-4 flex items-center gap-3">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
            <span className="flex-1 text-sm">{rec === "exporting" ? `Making video… ${Math.round(exportPct * 100)}%` : "Recording video…"} keep this screen open</span>
            <button onClick={cancelRecording} className="chip">Cancel</button>
          </div>
        ) : (
          <div className="mt-4 flex items-center gap-2">
            <button
              onClick={() => (hud.done ? restart() : setPlaying(!playing))}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-fg text-lg text-bg"
              aria-label={hud.done ? "Replay" : playing ? "Pause" : "Play"}
            >
              {hud.done ? "↺" : playing ? "❚❚" : "▶"}
            </button>
            {[1, 2, 4].map((x) => (
              <button key={x} onClick={() => setSpeed(x)} className={`chip ${speed === x ? "chip-on" : ""}`}>{x}×</button>
            ))}
            <div className="flex-1" />
            {canRecord && (
              <button onClick={exportVideo} className="flex h-10 shrink-0 items-center whitespace-nowrap gap-1.5 rounded-full bg-accent px-4 text-sm font-semibold text-white">🎥 Save video</button>
            )}
          </div>
        )}
      </div>

      {/* Summary at the end */}
      {hud.done && !recording && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center px-6">
          <div className="pointer-events-auto w-full max-w-xs rounded-3xl border border-line bg-panel/85 p-6 text-center shadow-2xl backdrop-blur-xl">
            <div className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">{title}</div>
            <div className="mt-2 text-4xl font-extrabold tabular-nums">{Math.round(hud.km).toLocaleString()} km</div>
            <div className="mt-1 text-sm text-muted">{(hud.km / EARTH_KM).toFixed(1)}× around the Earth</div>
            <div className="mt-3 text-sm">{hud.trips} trips · {hud.countries} countries · {hud.cities} cities</div>
            {rec === "ready" && video ? (
              <div className="mt-5 space-y-2">
                <button onClick={share} className="btn-primary w-full">⬆️ Share or save video</button>
                <a href={video.url} download={video.file.name} className="block text-xs text-muted underline">Download {video.file.name}</a>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {!tl.legs.length && (
        <div className="absolute inset-0 grid place-items-center px-8 text-center text-muted">No past trips to replay yet.</div>
      )}
    </div>
  );
}
