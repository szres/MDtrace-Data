import uPlot from "../vendor/uplot/uPlot.esm.js";
import {
  HOUR,
  buildModel,
  compareEvent,
  dayPresets,
  fromWallClock,
  missionDayEnd,
  missionDayStart,
  offsetLabel,
  parseCSV,
  resample,
  runStatus,
  summarize,
  toCSV,
  tzOffset,
} from "./data.js";
import { describeCondition, translator } from "./i18n.js";

// Files of one event, relative to its folder events/<slug>/.
const DATA_FILES = {
  runs: "data/runs.csv",
  snapshots: "data/snapshots.csv",
  failures: "data/failures.csv",
  weatherHours: "data/weather_hours.csv",
  weatherCurrent: "data/weather_current.csv",
  missions: "data/missions.json",
  detail: "event.json",
};
const GEO_FILES = { routes: "geo/routes.json", coastline: "geo/coastline.json" };
const MAX_FOCUS = 3;
// The comparison has one categorical colour per event, so it shows at most three.
const MAX_COMPARE = 3;
const DAY_SECONDS = 24 * HOUR;
// The comparison reads every event on one 5-minute grid, in seconds from its Mission Day start.
const COMPARE_STEP = 300;
const SYNC_KEY = "mdtrace";
const MIN_RANGE = 30 * 60;
const zhDateNames = {
  MMMM: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
  MMM: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
  WWWW: ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"],
  WWW: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
};

const state = {
  view: "event", // "event" or "compare"
  lang: "en",
  from: 0,
  to: 0,
  // Each focused mission keeps the colour slot it was given, so removing one never repaints the others.
  focus: [], // [{ k, slot }]
  mapView: "all",
  sort: { key: "order", dir: 1 },
  // Each compared event keeps its colour slot, like focused missions. from/to are seconds from the
  // Mission Day start.
  // measure: "total", "perMission" (divided by the event's missions) or "share" (of its final total).
  compare: { slots: [], from: 0, to: 0, measure: "total" }, // slots: [{ slug, slot }]
};
let events = []; // the published events from events.json, newest first
let current; // the event on screen: { entry, detail, model, geo, snapshotRows, missionDay }
let comparing = []; // the compared events: [{ slug, slot, entry, data, start, summary }]
let model;
const loaded = new Map(); // slug -> promise of a loaded event
let t = translator("en");
let cleanups = [];
let hoveredPlot = null;

// ---------- small helpers ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "style") Object.assign(node.style, value);
    else if (key === "vars") for (const [name, v] of Object.entries(value)) node.style.setProperty(name, v);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

const locale = () => (state.lang === "zh" ? "zh-CN" : "en-GB");
const formatters = new Map();
function dateFormat(options) {
  const key = state.lang + model.timeZone + JSON.stringify(options);
  if (!formatters.has(key)) {
    formatters.set(key, new Intl.DateTimeFormat(locale(), { timeZone: model.timeZone, hourCycle: "h23", ...options }));
  }
  return formatters.get(key);
}
const fmtClock = (s) => dateFormat({ hour: "2-digit", minute: "2-digit" }).format(s * 1000);
const fmtDay = (s) => dateFormat({ weekday: "short", day: "numeric", month: "short" }).format(s * 1000);
const fmtDayTime = (s) => `${fmtDay(s)} ${fmtClock(s)}`;
const fmtHour = (h) => `${fmtDay(h)} ${fmtClock(h)}–${fmtClock(h + HOUR)}`;
function fmtNum(n, digits = 0) {
  if (n === null || n === undefined || Number.isNaN(n)) return t("none");
  return new Intl.NumberFormat(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
}
const fmtPct = (p, digits = 1) => (p === null || p === undefined ? t("none") : `${fmtNum(p, digits)}%`);
function fmtSigned(n, digits = 0) {
  if (n === null || n === undefined) return t("none");
  return (n > 0 ? "+" : n < 0 ? "−" : "±") + fmtNum(Math.abs(n), digits);
}
function fmtDuration(ms) {
  if (!ms) return t("none");
  const minutes = Math.round(ms / 60000);
  return minutes >= 60 ? t("hoursMinutes", { h: Math.floor(minutes / 60), m: minutes % 60 }) : t("minutes", { m: minutes });
}
// The event's UTC offset, or both offsets when daylight saving changed during it.
function offsetText() {
  const offsets = [model.extent.from, model.extent.to].map((s) => offsetLabel(tzOffset(model.timeZone, s)));
  return offsets[0] === offsets[1] ? offsets[0] : offsets.join(" / ");
}
// Chinese sentences follow each other without a space.
const sentenceGap = () => (state.lang === "zh" ? "" : " ");
const localized = (text) => text[state.lang] ?? text.en;
// Weather is shown for events that name a weather point and collected some readings.
const hasWeather = () => Boolean(current.detail.weather) && model.weatherHours.length > 0;
const missionLabel = (m) => `#${String(m.order).padStart(2, "0")} ${m.name}`;

function palette() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name) => cs.getPropertyValue(name).trim();
  return {
    ink: v("--ink"), ink2: v("--ink-2"), muted: v("--muted"), grid: v("--grid"), axis: v("--axis"),
    surface: v("--surface"), context: v("--context"), band: v("--band"),
    series: [v("--series-1"), v("--series-2"), v("--series-3")],
    seq: ["--seq-100", "--seq-200", "--seq-300", "--seq-400", "--seq-500", "--seq-600", "--seq-700"].map(v),
    good: v("--good"), warning: v("--warning"), critical: v("--critical"),
    font: v("--font"),
  };
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
// One-hue sequential ramp: f in [0, 1] maps from the lightest to the darkest step.
function ramp(colors, f) {
  const steps = colors.seq;
  const x = Math.min(1, Math.max(0, f)) * (steps.length - 1);
  const i = Math.min(steps.length - 2, Math.floor(x));
  const a = hexToRgb(steps[i]);
  const b = hexToRgb(steps[i + 1]);
  const mix = a.map((c, j) => Math.round(c + (b[j] - c) * (x - i)));
  return `rgb(${mix.join(",")})`;
}

const focusSlot = (k) => state.focus.find((f) => f.k === k)?.slot;

// ---------- URL state ----------

// hashEvent names the event the URL asks for, falling back to the newest one.
function hashEvent() {
  const slug = new URLSearchParams(location.hash.slice(1)).get("event");
  return events.find((e) => e.slug === slug) ?? events[0];
}

const hashParams = () => new URLSearchParams(location.hash.slice(1));
const hashWantsCompare = () => hashParams().get("view") === "compare";
// Events with a Mission Day date can be compared; events.json lists them newest first.
const comparableEvents = () => events.filter((e) => e.missionDay);

function readLang(params) {
  const lang = params.get("lang");
  state.lang = lang === "zh" || lang === "en" ? lang : navigator.language?.startsWith("zh") ? "zh" : "en";
}

function readHash() {
  const params = hashParams();
  readLang(params);
  const from = Number(params.get("from"));
  const to = Number(params.get("to"));
  state.from = model.extent.from;
  state.to = model.extent.to;
  if (Number.isFinite(from) && Number.isFinite(to) && from && to) clampRange(from, to);
  state.mapView = params.get("map") === "cluster" && current.detail.mapFocus ? "cluster" : "all";
  const orders = (params.get("focus") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const byOrder = new Map(model.missions.map((m, k) => [m.order, k]));
  const picked = params.has("focus")
    ? orders.map((o) => byOrder.get(o)).filter((k) => k !== undefined)
    : model.missions.map((_, k) => k).sort((a, b) => (model.counts[b].at(-1) ?? 0) - (model.counts[a].at(-1) ?? 0));
  state.focus = [...new Set(picked)].slice(0, MAX_FOCUS).map((k, slot) => ({ k, slot }));
}

function writeHash() {
  const params = new URLSearchParams();
  params.set("event", current.entry.slug);
  params.set("from", String(Math.round(state.from)));
  params.set("to", String(Math.round(state.to)));
  params.set("focus", state.focus.map((f) => model.missions[f.k].order).join(","));
  params.set("lang", state.lang);
  if (state.mapView === "cluster") params.set("map", "cluster");
  history.replaceState(null, "", `#${params}`);
}

// readCompareHash picks the compared events and the zoom; the range is clamped once the events are
// loaded. `events` lists slugs by colour slot ("a,,c" leaves the second colour unused), so an event
// keeps its colour when another is removed. By default the newest three are coloured oldest first.
function readCompareHash() {
  const params = hashParams();
  readLang(params);
  const available = comparableEvents();
  const asked = params.has("events")
    ? params.get("events").split(",").slice(0, MAX_COMPARE).map((slug, slot) => ({ entry: available.find((e) => e.slug === slug), slot }))
    : available.slice(0, MAX_COMPARE).sort((a, b) => a.missionDay.localeCompare(b.missionDay)).map((entry, slot) => ({ entry, slot }));
  const seen = new Set();
  state.compare.slots = asked
    .filter((s) => s.entry && !seen.has(s.entry.slug) && seen.add(s.entry.slug))
    .map((s) => ({ slug: s.entry.slug, slot: s.slot }));
  state.compare.from = params.has("from") ? Number(params.get("from")) : NaN;
  state.compare.to = params.has("to") ? Number(params.get("to")) : NaN;
  state.compare.measure = { mission: "perMission", share: "share" }[params.get("per")] ?? "total";
}

function writeCompareHash() {
  const params = new URLSearchParams();
  params.set("view", "compare");
  const bySlot = new Array(Math.max(...state.compare.slots.map((s) => s.slot)) + 1).fill("");
  for (const s of state.compare.slots) bySlot[s.slot] = s.slug;
  params.set("events", bySlot.join(","));
  if (Number.isFinite(state.compare.from) && Number.isFinite(state.compare.to)) {
    params.set("from", String(Math.round(state.compare.from)));
    params.set("to", String(Math.round(state.compare.to)));
  }
  if (state.compare.measure !== "total") params.set("per", state.compare.measure === "share" ? "share" : "mission");
  params.set("lang", state.lang);
  history.replaceState(null, "", `#${params}`);
}

// compareExtent spans the readings of every compared event, in seconds from its Mission Day.
function compareExtent() {
  return {
    from: Math.min(...comparing.map((c) => c.data.model.times[0] - c.start)),
    to: Math.max(...comparing.map((c) => c.data.model.times.at(-1) - c.start)),
  };
}

function clampCompareRange(from, to) {
  const extent = compareExtent();
  const valid = Number.isFinite(from) && Number.isFinite(to) && from !== to;
  let a = valid ? Math.max(extent.from, Math.min(from, to)) : extent.from;
  let b = valid ? Math.min(extent.to, Math.max(from, to)) : extent.to;
  if (b - a < MIN_RANGE) {
    const mid = (a + b) / 2;
    a = Math.max(extent.from, mid - MIN_RANGE / 2);
    b = Math.min(extent.to, a + MIN_RANGE);
  }
  state.compare.from = a;
  state.compare.to = b;
}

function setCompareRange(from, to) {
  clampCompareRange(from, to);
  update();
}

// toggleCompare adds or removes an event; a fourth replaces the oldest choice and takes its colour.
function toggleCompare(slug) {
  const slots = state.compare.slots;
  const existing = slots.findIndex((s) => s.slug === slug);
  if (existing >= 0) {
    if (slots.length > 1) slots.splice(existing, 1);
  } else if (slots.length < MAX_COMPARE) {
    const used = new Set(slots.map((s) => s.slot));
    slots.push({ slug, slot: [0, 1, 2].find((n) => !used.has(n)) });
  } else {
    const [oldest] = slots.splice(0, 1);
    slots.push({ slug, slot: oldest.slot });
  }
  state.compare.from = NaN;
  state.compare.to = NaN;
  writeCompareHash();
  showCompare().catch(showError);
}

function clampRange(from, to) {
  const { extent } = model;
  let a = Math.max(extent.from, Math.min(from, to));
  let b = Math.min(extent.to, Math.max(from, to));
  if (b - a < MIN_RANGE) {
    const mid = (a + b) / 2;
    a = Math.max(extent.from, mid - MIN_RANGE / 2);
    b = Math.min(extent.to, a + MIN_RANGE);
  }
  state.from = a;
  state.to = b;
}

function setRange(from, to) {
  clampRange(from, to);
  update();
}

function toggleFocus(k) {
  const existing = state.focus.findIndex((f) => f.k === k);
  if (existing >= 0) {
    state.focus.splice(existing, 1);
  } else if (state.focus.length < MAX_FOCUS) {
    const used = new Set(state.focus.map((f) => f.slot));
    const slot = [0, 1, 2].find((s) => !used.has(s));
    state.focus.push({ k, slot });
  } else {
    // The oldest focus makes way; its colour passes to the newcomer so the others keep theirs.
    const [oldest] = state.focus.splice(0, 1);
    state.focus.push({ k, slot: oldest.slot });
  }
  update();
}

// ---------- tooltip ----------

const tooltip = () => document.getElementById("tooltip");

function showTooltip(x, y, title, rows) {
  const tip = tooltip();
  tip.replaceChildren(el("div", { class: "tt-title" }, title));
  for (const row of rows) {
    tip.append(el("div", { class: `tt-row${row.dim ? " dim" : ""}` },
      row.color ? el("span", { class: "tt-key", style: { color: row.color } }) : el("span"),
      el("b", {}, row.value),
      el("span", { class: "name" }, row.name ?? "")));
  }
  tip.hidden = false;
  const { width, height } = tip.getBoundingClientRect();
  const left = x + 14 + width > window.innerWidth - 8 ? x - 14 - width : x + 14;
  const top = Math.min(y + 14, window.innerHeight - height - 8);
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, top)}px`;
}

function hideTooltip() {
  tooltip().hidden = true;
}

// ---------- inspect (table view of a panel) ----------

function openInspect(title, { header, rows }) {
  const dialog = document.getElementById("inspect");
  document.getElementById("inspect-title").textContent = t("inspectTitle", { panel: title });
  const table = document.getElementById("inspect-table");
  table.replaceChildren(
    el("thead", {}, el("tr", {}, header.map((h) => el("th", {}, h)))),
    el("tbody", {}, rows.map((r) => el("tr", {}, r.map((cell) => el("td", { class: typeof cell === "number" ? "num" : undefined }, cell ?? t("none")))))));
  const download = document.getElementById("inspect-download");
  download.textContent = t("downloadCSV");
  download.onclick = () => {
    const url = URL.createObjectURL(new Blob([toCSV(header, rows)], { type: "text/csv;charset=utf-8" }));
    const a = el("a", { href: url, download: `${title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "")}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const close = document.getElementById("inspect-close");
  close.textContent = t("close");
  close.onclick = () => dialog.close();
  dialog.showModal();
}

// ---------- panel shell ----------

function panel({ title, info, span = 24, cls = "", inspect, actions = [] }) {
  const body = el("div", { class: "body" });
  const legend = el("div", { class: "legend" });
  const header = el("header", {},
    el("h2", {}, title),
    info ? el("span", { class: "info", title: info, "aria-label": info, tabindex: "0" }, "i") : null,
    el("div", { class: "actions" }, actions,
      inspect ? el("button", { class: "btn", type: "button", onclick: () => openInspect(title, inspect()) }, t("inspect")) : null));
  const root = el("section", { class: `panel ${cls}`, vars: { "--span": String(span) } }, header, body, legend);
  return { root, body, legend };
}

function contentWidth(node) {
  const style = getComputedStyle(node);
  return Math.max(0, node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
}

// Re-render a panel's content when its width changes (uPlot and SVG sizes depend on it).
function onResize(target, callback) {
  let width = contentWidth(target);
  const observer = new ResizeObserver(() => {
    const next = contentWidth(target);
    if (next !== width) {
      width = next;
      callback(width);
    }
  });
  observer.observe(target);
  cleanups.push(() => observer.disconnect());
}

// ---------- time-series panels (uPlot) ----------

// dayLabelPositions marks where an axis prints the day under the clock time: wherever the day
// changes, and on the first tick unless the next change is too close (in pixels) to fit both.
const DAY_LABEL_PX = 90;
function dayLabelPositions(days, xs) {
  const changes = days.map((d, i) => i > 0 && d !== days[i - 1]);
  const firstChange = changes.indexOf(true);
  return changes.map((changed, i) => changed || (i === 0 && (firstChange < 0 || xs[firstChange] - xs[0] >= DAY_LABEL_PX)));
}

function timeAxis(colors) {
  return {
    stroke: colors.muted,
    font: `11px ${colors.font}`,
    grid: { stroke: colors.grid, width: 1 },
    ticks: { stroke: colors.grid, width: 1, size: 4 },
    size: 44,
    // Clock time on every tick, plus the day wherever it changes.
    values: (u, splits) => {
      const days = splits.map(fmtDay);
      const shown = dayLabelPositions(days, splits.map((s) => u.valToPos(s, "x")));
      return splits.map((s, i) => (shown[i] ? `${fmtClock(s)}\n${days[i]}` : fmtClock(s)));
    },
  };
}

// axisLabel names an axis in the muted ink; without a label the axis keeps its compact size.
const axisLabel = (colors, label) => (label ? { label, labelSize: 18, labelFont: `11px ${colors.font}` } : {});

function valueAxis(colors, format) {
  return {
    stroke: colors.muted,
    font: `11px ${colors.font}`,
    grid: { stroke: colors.grid, width: 1 },
    ticks: { show: false },
    size: 52,
    values: (u, splits) => splits.map(format),
  };
}

// The event's Mission Day on the time charts, or null when the event names none.
const eventBand = () => (state.view === "event" && current?.missionDay ? [current.missionDay.start, current.missionDay.end] : null);

// shadeMissionDay fills the Mission Day behind a plot's series and names it at the top.
function shadeMissionDay(u, colors, from, to) {
  const left = Math.max(u.bbox.left, u.valToPos(from, "x", true));
  const right = Math.min(u.bbox.left + u.bbox.width, u.valToPos(to, "x", true));
  if (right <= left) return;
  const ctx = u.ctx;
  ctx.save();
  ctx.fillStyle = colors.band;
  ctx.fillRect(left, u.bbox.top, right - left, u.bbox.height);
  if (right - left > 70 * uPlot.pxRatio) {
    ctx.font = `${11 * uPlot.pxRatio}px ${colors.font}`;
    ctx.fillStyle = colors.muted;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(t("mdBand"), left + 6 * uPlot.pxRatio, u.bbox.top + 4 * uPlot.pxRatio);
  }
  ctx.restore();
}

// timePlot mounts a uPlot chart synced with the others: shared crosshair, drag to zoom every panel.
// The comparison passes its own x scale and axis (seconds from the Mission Day) and zoom handler.
function timePlot(body, { height, x, series, yRange, yFormat, yLabel, tooltipFor, draw, band = eventBand(), xScale, xAxis, onSelect = setRange, drag = true }) {
  const colors = palette();
  const opts = {
    width: Math.max(200, contentWidth(body)),
    height,
    tzDate: (ts) => uPlot.tzDate(new Date(ts * 1e3), model.timeZone),
    fmtDate: (tpl) => uPlot.fmtDate(tpl, state.lang === "zh" ? zhDateNames : undefined),
    scales: { x: xScale ?? { time: true, min: state.from, max: state.to }, y: yRange ? { range: yRange } : {} },
    axes: [xAxis ?? timeAxis(colors), { ...valueAxis(colors, yFormat), ...axisLabel(colors, yLabel) }],
    series: [{}, ...series.map(({ data, ...seriesOpts }) => seriesOpts)],
    legend: { show: false },
    cursor: {
      sync: { key: SYNC_KEY },
      drag: { x: drag, y: false, setScale: false },
      points: { size: 7, fill: colors.surface, width: 2 },
    },
    hooks: {
      setSelect: [(u) => {
        if (u.select.width < 4) return;
        const from = u.posToVal(u.select.left, "x");
        const to = u.posToVal(u.select.left + u.select.width, "x");
        u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
        onSelect(from, to);
      }],
      setCursor: [(u) => {
        if (hoveredPlot !== u) return;
        const i = u.cursor.idx;
        if (i === null || i === undefined || u.cursor.left < 0) {
          hideTooltip();
          return;
        }
        const rect = u.over.getBoundingClientRect();
        const content = tooltipFor(i);
        showTooltip(rect.left + u.cursor.left, rect.top + u.cursor.top, content.title, content.rows);
      }],
      drawClear: band ? [(u) => shadeMissionDay(u, colors, band[0], band[1])] : [],
      draw: draw ? [(u) => draw(u, colors)] : [],
    },
  };
  const plot = new uPlot(opts, [x, ...series.map((s) => s.data)], body);
  plot.over.addEventListener("mouseenter", () => { hoveredPlot = plot; });
  plot.over.addEventListener("mouseleave", () => {
    hoveredPlot = null;
    hideTooltip();
  });
  onResize(body, (width) => plot.setSize({ width: Math.max(200, width), height }));
  cleanups.push(() => plot.destroy());
  return plot;
}

// Lines through Intel's refresh points have nulls between the points, which spanGaps joins.
const lineSeries = (label, data, color, width = 2, spanGaps = false, dash = undefined) => ({
  label, data, stroke: color, width, spanGaps, dash, points: { show: false },
});
const barSeries = (label, data, color) => ({
  label, data, fill: color, stroke: color, width: 0, points: { show: false },
  paths: uPlot.paths.bars({ size: [0.82, 64], align: 0, radius: 0.12 }),
});

// Text drawn on the canvas uses the text inks, never the series colour.
function canvasLabel(u, colors, text, x, y, align = "right") {
  const ctx = u.ctx;
  ctx.save();
  ctx.font = `600 ${12 * uPlot.pxRatio}px ${colors.font}`;
  ctx.fillStyle = colors.ink;
  ctx.textAlign = align;
  ctx.textBaseline = "bottom";
  ctx.fillText(text, x, y);
  ctx.restore();
}

// Direct labels that would collide are pushed apart vertically, keeping their order.
function separateLabels(labels, gap) {
  const sorted = [...labels].sort((a, b) => a.y - b.y);
  sorted.forEach((label, i) => {
    if (i > 0) label.y = Math.max(label.y, sorted[i - 1].y + gap);
  });
  return sorted;
}

function lastIndexIn(times, values, to) {
  for (let i = times.length - 1; i >= 0; i--) {
    if (times[i] <= to && values[i] !== null) return i;
  }
  return -1;
}

function totalPanel() {
  const p = panel({
    title: t("panelTotal"), info: t("panelTotalInfo", { n: model.missions.length }), span: 12,
    inspect: () => ({
      header: [t("colTime", { offset: offsetText() }), t("colTotal")],
      rows: model.times.map((s, i) => [s, i]).filter(([s]) => s >= state.from && s <= state.to)
        .map(([s, i]) => [fmtDayTime(s), model.total[i]]),
    }),
  });
  const colors = palette();
  return {
    root: p.root,
    mount: () => timePlot(p.body, {
      height: 260,
      x: model.times,
      series: [lineSeries(t("panelTotal"), model.totalLine, colors.series[0], 2)],
      yRange: (u, min, max) => [0, Math.max(10, max * 1.12)],
      yFormat: (v) => fmtNum(v),
      tooltipFor: (i) => ({ title: fmtDayTime(model.times[i]), rows: [{ color: colors.series[0], value: fmtNum(model.totalLine[i]), name: t("panelTotal") }] }),
      draw: (u, c) => {
        const i = lastIndexIn(model.times, model.totalLine, state.to);
        if (i < 0) return;
        canvasLabel(u, c, fmtNum(model.totalLine[i]), u.valToPos(model.times[i], "x", true) - 6 * uPlot.pxRatio,
          u.valToPos(model.totalLine[i], "y", true) - 6 * uPlot.pxRatio);
      },
    }),
  };
}

function hourlyPanel(summary) {
  const centers = model.hours.starts.map((h) => h + HOUR / 2);
  const p = panel({
    title: t("panelHourly"), info: t("panelHourlyInfo"), span: 12,
    inspect: () => ({ header: [t("colHour", { offset: offsetText() }), t("colTotal")], rows: summary.hours.map((h) => [fmtHour(h.t), h.added]) }),
  });
  const colors = palette();
  return {
    root: p.root,
    mount: () => timePlot(p.body, {
      height: 260,
      x: centers,
      series: [barSeries(t("panelHourly"), model.hours.total, colors.series[0])],
      yRange: (u, min, max) => [0, Math.max(10, max * 1.15)],
      yFormat: (v) => fmtNum(v),
      tooltipFor: (i) => ({ title: fmtHour(model.hours.starts[i]), rows: [{ color: colors.series[0], value: fmtNum(model.hours.total[i]), name: t("perHour") }] }),
      draw: (u, c) => {
        if (!summary.peak) return;
        const j = model.hours.starts.indexOf(summary.peak.t);
        canvasLabel(u, c, fmtNum(summary.peak.added), u.valToPos(centers[j], "x", true),
          u.valToPos(summary.peak.added, "y", true) - 4 * uPlot.pxRatio, "center");
      },
    }),
  };
}

// Per-mission charts: every mission in grey for context, focused missions in their colour on top.
// The lines join Intel's refresh points; the tooltip and the table show the reading at each run.
function missionSeriesPanel(summary, { title, info, values, lines, yRange, format, inspectHeader }) {
  const p = panel({
    title, info, span: 12,
    inspect: () => {
      const idx = model.times.map((s, i) => [s, i]).filter(([s]) => s >= state.from && s <= state.to);
      return {
        header: [t("colTime", { offset: offsetText() }), ...model.missions.map(missionLabel)],
        rows: idx.map(([s, i]) => [fmtDayTime(s), ...model.missions.map((_, k) => values[k][i])]),
      };
    },
  });
  const colors = palette();
  const order = model.missions.map((_, k) => k).sort((a, b) => (focusSlot(a) !== undefined) - (focusSlot(b) !== undefined));
  const series = order.map((k) => {
    const slot = focusSlot(k);
    return lineSeries(missionLabel(model.missions[k]), lines[k], slot === undefined ? colors.context : colors.series[slot], slot === undefined ? 1 : 2, true);
  });
  for (const f of [...state.focus].sort((a, b) => a.slot - b.slot)) {
    p.legend.append(el("span", {}, el("span", { class: "line", style: { color: colors.series[f.slot] } }), missionLabel(model.missions[f.k])));
  }
  p.legend.append(el("span", {}, el("span", { class: "line", style: { color: colors.context } }), t("otherMissions")));
  return {
    root: p.root,
    mount: () => timePlot(p.body, {
      height: 300,
      x: model.times,
      series,
      yRange,
      yFormat: format,
      tooltipFor: (i) => ({
        title: fmtDayTime(model.times[i]),
        rows: order.map((k) => ({ k, v: values[k][i] })).filter((r) => r.v !== null)
          .sort((a, b) => (focusSlot(b.k) !== undefined) - (focusSlot(a.k) !== undefined) || b.v - a.v)
          .map(({ k, v }) => {
            const slot = focusSlot(k);
            return { color: slot === undefined ? colors.context : colors.series[slot], value: format(v), name: missionLabel(model.missions[k]), dim: slot === undefined };
          }),
      }),
      draw: (u, c) => {
        const labels = state.focus.flatMap((f) => {
          const i = lastIndexIn(model.times, lines[f.k], state.to);
          if (i < 0) return [];
          return [{
            text: `#${String(model.missions[f.k].order).padStart(2, "0")} ${format(lines[f.k][i])}`,
            x: u.valToPos(model.times[i], "x", true) - 6 * uPlot.pxRatio,
            y: u.valToPos(lines[f.k][i], "y", true) - 4 * uPlot.pxRatio,
          }];
        });
        for (const label of separateLabels(labels, 15 * uPlot.pxRatio)) canvasLabel(u, c, label.text, label.x, label.y);
      },
    }),
  };
}

function weatherPanels(summary) {
  if (!hasWeather()) return [];
  const hours = model.weatherHours;
  const area = localized(current.detail.weather.area);
  const x = hours.map((h) => h.t + HOUR / 2);
  const colors = palette();
  const inRange = () => hours.filter((h) => h.t + HOUR > state.from && h.t <= state.to);
  const temp = panel({
    title: t("panelTemp"), info: t("panelTempInfo", { area }), span: 12,
    inspect: () => ({
      header: [t("colHour", { offset: offsetText() }), t("colTemp"), t("colCondition"), t("colRain")],
      rows: inRange().map((h) => [fmtHour(h.t), h.temperature, describeCondition(h.condition, state.lang), h.amount]),
    }),
  });
  const rain = panel({
    title: t("panelRain"), info: t("panelRainInfo", { area }), span: 12,
    inspect: () => ({ header: [t("colHour", { offset: offsetText() }), t("colRain")], rows: inRange().map((h) => [fmtHour(h.t), h.amount]) }),
  });
  const weatherRows = (i) => [
    { color: colors.series[0], value: `${fmtNum(hours[i].temperature, 1)} °C`, name: describeCondition(hours[i].condition, state.lang) },
    { value: `${fmtNum(hours[i].amount, 1)} mm`, name: t("panelRain") },
  ];
  return [
    {
      root: temp.root,
      mount: () => timePlot(temp.body, {
        height: 200, x,
        series: [lineSeries(t("panelTemp"), hours.map((h) => h.temperature), colors.series[0], 2)],
        yRange: (u, min, max) => [Math.floor(min - 1), Math.ceil(max + 1)],
        yFormat: (v) => `${fmtNum(v)}°`,
        tooltipFor: (i) => ({ title: fmtHour(hours[i].t), rows: weatherRows(i) }),
      }),
    },
    {
      root: rain.root,
      mount: () => timePlot(rain.body, {
        height: 200, x,
        series: [barSeries(t("panelRain"), hours.map((h) => h.amount), colors.series[0])],
        yRange: (u, min, max) => [0, Math.max(1, max * 1.15)],
        yFormat: (v) => fmtNum(v, Number.isInteger(v) ? 0 : 2),
        tooltipFor: (i) => ({ title: fmtHour(hours[i].t), rows: weatherRows(i) }),
      }),
    },
  ];
}

// ---------- stat tiles ----------

function statTile(title, value, sub, span) {
  const p = panel({ title, span, cls: "stat" });
  p.body.append(el("div", { class: "value" }, value), el("div", { class: "sub" }, sub));
  return { root: p.root };
}

function statTiles(summary) {
  const leader = [...summary.missions].sort((a, b) => b.added - a.added)[0];
  const rated = summary.missions.filter((m) => m.ratingEnd !== null).length;
  const w = summary.weather;
  const tiles = [
    [t("statTotal"), fmtNum(summary.totalEnd), t("statTotalSub", { added: fmtSigned(summary.added) })],
    [t("statPeak"), summary.peak ? fmtHour(summary.peak.t) : t("none"),
      summary.peak ? t("statPeakSub", { count: fmtNum(summary.peak.added) }) : t("noData")],
    [t("statRating"), fmtPct(summary.meanRating), t("statRatingSub", { n: rated })],
    [t("statLeader"), leader && leader.added > 0 ? missionLabel(leader) : t("none"),
      leader && leader.added > 0 ? t("statLeaderSub", { count: fmtNum(leader.added) }) : t("noData")],
    [t("statRuns"), fmtNum(summary.runs.total), t("statRunsSub", { complete: fmtNum(summary.runs.complete), failed: fmtNum(summary.runs.failed) })],
  ];
  if (hasWeather()) {
    tiles.push([t("statWeather"), w ? `${fmtNum(w.min)}–${fmtNum(w.max)} °C` : t("none"),
      w ? t("statWeatherSub", { rain: fmtNum(w.rain, 1), hours: w.rainyHours }) : t("noData")]);
  }
  // The tiles share the 24-column row; any remainder widens the first ones.
  const base = Math.floor(24 / tiles.length);
  return tiles.map(([title, value, sub], i) => statTile(title, value, sub, base + (i < 24 % tiles.length ? 1 : 0)));
}

// ---------- pace heat map (canvas) ----------

function pacePanel(summary, span) {
  const p = panel({
    title: t("panelPace"), info: t("panelPaceInfo"), span,
    inspect: () => ({
      header: [t("colHour", { offset: offsetText() }), ...model.missions.map(missionLabel)],
      rows: summary.hours.map((h) => [fmtHour(h.t), ...h.byMission]),
    }),
  });
  const colors = palette();
  const max = Math.max(1, ...summary.hours.flatMap((h) => h.byMission));
  p.legend.append(el("span", {}, t("low"), el("span", { class: "ramp", style: { background: `linear-gradient(90deg, ${colors.seq.join(",")})` } }),
    `${t("high")} (${fmtNum(max)} ${t("perHour")})`));
  const draw = () => {
    p.body.replaceChildren();
    if (summary.hours.length === 0) {
      p.body.append(el("div", { class: "empty" }, t("noData")));
      return;
    }
    const width = contentWidth(p.body);
    const labelWidth = Math.min(170, width * 0.32);
    const rowH = 18;
    const axisH = 34;
    const height = model.missions.length * rowH + axisH;
    const ratio = window.devicePixelRatio || 1;
    const canvas = el("canvas", { width: Math.round(width * ratio), height: Math.round(height * ratio), role: "img", "aria-label": t("panelPace") });
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    p.body.append(canvas);
    const ctx = canvas.getContext("2d");
    ctx.scale(ratio, ratio);
    const cols = summary.hours.length;
    const cellW = (width - labelWidth) / cols;
    ctx.font = `12px ${colors.font}`;
    ctx.textBaseline = "middle";
    model.missions.forEach((m, k) => {
      ctx.fillStyle = colors.ink2;
      ctx.textAlign = "right";
      ctx.fillText(missionLabel(m), labelWidth - 8, k * rowH + rowH / 2, labelWidth - 12);
      summary.hours.forEach((h, j) => {
        const v = h.byMission[k];
        ctx.fillStyle = v > 0 ? ramp(colors, v / max) : colors.grid;
        // A 2px surface gap separates the cells.
        ctx.fillRect(labelWidth + j * cellW + 1, k * rowH + 1, Math.max(1, cellW - 2), rowH - 2);
      });
    });
    // The Mission Day's first and last hour are bounded by vertical rules.
    const band = eventBand();
    if (band) {
      ctx.fillStyle = colors.ink2;
      summary.hours.forEach((h, j) => {
        if (h.t === band[0]) ctx.fillRect(labelWidth + j * cellW - 1, 0, 2, model.missions.length * rowH);
        if (h.t + HOUR === band[1]) ctx.fillRect(labelWidth + (j + 1) * cellW - 1, 0, 2, model.missions.length * rowH);
      });
    }
    ctx.fillStyle = colors.muted;
    ctx.font = `11px ${colors.font}`;
    ctx.textAlign = "center";
    // Label whole local hours that are a multiple of `every`, keeping at least 64px between labels.
    const every = [1, 2, 3, 4, 6, 8, 12, 24].find((n) => n * cellW >= 64) ?? 24;
    const ticks = summary.hours.map((h, j) => j)
      .filter((j) => {
        const h = summary.hours[j].t;
        return (Math.floor((h + tzOffset(model.timeZone, h)) / HOUR) % 24) % every === 0;
      });
    if (ticks.length === 0 || ticks[0] >= every) ticks.unshift(0);
    const days = ticks.map((j) => fmtDay(summary.hours[j].t));
    const showDay = dayLabelPositions(days, ticks.map((j) => j * cellW));
    ticks.forEach((j, n) => {
      const x = labelWidth + j * cellW;
      ctx.textAlign = n === 0 ? "left" : "center";
      ctx.fillText(fmtClock(summary.hours[j].t), x, model.missions.length * rowH + 10);
      if (showDay[n]) ctx.fillText(days[n], x, model.missions.length * rowH + 25);
    });
    canvas.addEventListener("mousemove", (event) => {
      const rect = canvas.getBoundingClientRect();
      const j = Math.floor((event.clientX - rect.left - labelWidth) / cellW);
      const k = Math.floor((event.clientY - rect.top) / rowH);
      if (j < 0 || j >= cols || k < 0 || k >= model.missions.length) {
        hideTooltip();
        return;
      }
      const h = summary.hours[j];
      showTooltip(event.clientX, event.clientY, fmtHour(h.t), [{ value: fmtNum(h.byMission[k]), name: missionLabel(model.missions[k]) }]);
    });
    canvas.addEventListener("mouseleave", hideTooltip);
  };
  return { root: p.root, mount: () => { draw(); onResize(p.body, draw); } };
}

// ---------- map (SVG) ----------

function mapPanel(summary) {
  const { geo, detail } = current;
  const focus = detail.mapFocus;
  const views = [["all", t("mapAll", { n: model.missions.length })]];
  if (focus) views.push(["cluster", localized(focus.label)]);
  const seg = views.length > 1
    ? el("div", { class: "seg", role: "group" }, views.map(([view, label]) => el("button", {
      type: "button", "aria-pressed": String(state.mapView === view),
      onclick: () => { state.mapView = view; update(); },
    }, label)))
    : null;
  const focusOrders = new Set(focus?.orders ?? []);
  const p = panel({
    title: t("panelMap"), info: t("panelMapInfo"), span: 10, cls: "map", actions: [seg],
    inspect: () => ({
      header: [t("colMission"), t("colAdded"), t("colCompleted")],
      rows: summary.missions.map((m) => [missionLabel(m), m.added, m.countEnd]),
    }),
  });
  const colors = palette();
  const routes = geo.routes.filter((r) => state.mapView === "all" || focusOrders.has(r.order));
  const byGuid = new Map(summary.missions.map((m) => [m.guid, m]));
  const max = Math.max(1, ...routes.map((r) => byGuid.get(r.missionGuid)?.added ?? 0));
  p.legend.append(el("span", {}, t("low"), el("span", { class: "ramp", style: { background: `linear-gradient(90deg, ${colors.seq.slice(2).join(",")})` } }),
    `${t("high")} (+${fmtNum(max)})`), el("a", { href: "https://www.openstreetmap.org/copyright", rel: "noopener" }, "© OpenStreetMap contributors"));

  const points = routes.flatMap((r) => r.points);
  const lats = points.map((q) => q[0]);
  const lngs = points.map((q) => q[1]);
  const pad = state.mapView === "all" ? 0.012 : 0.003;
  const box = { s: Math.min(...lats) - pad, n: Math.max(...lats) + pad, w: Math.min(...lngs) - pad, e: Math.max(...lngs) + pad };
  const kx = Math.cos(((box.s + box.n) / 2) * Math.PI / 180);
  const scale = 10000;
  const project = ([lat, lng]) => [((lng - box.w) * kx * scale).toFixed(1), ((box.n - lat) * scale).toFixed(1)];
  const vbW = (box.e - box.w) * kx * scale;
  const vbH = (box.n - box.s) * scale;

  const draw = () => {
    p.body.replaceChildren();
    const root = svg("svg", { viewBox: `0 0 ${vbW.toFixed(1)} ${vbH.toFixed(1)}`, preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": t("panelMap") });
    // Text and strokes are sized in screen pixels whatever the zoom of the view box.
    const unitsPerPx = Math.max(vbW / Math.max(1, contentWidth(p.body)), vbH / 360);
    for (const way of geo.coastline.ways) {
      root.append(svg("polyline", { points: way.map(project).map((q) => q.join(",")).join(" "), fill: "none", stroke: colors.axis, "stroke-width": String(unitsPerPx), "stroke-linejoin": "round" }));
    }
    const sorted = [...routes].sort((a, b) => (byGuid.get(a.missionGuid)?.added ?? 0) - (byGuid.get(b.missionGuid)?.added ?? 0));
    for (const route of sorted) {
      const m = byGuid.get(route.missionGuid);
      if (!m) continue;
      const pts = route.points.map(project).map((q) => q.join(",")).join(" ");
      const color = m.added > 0 ? ramp({ seq: colors.seq.slice(2) }, m.added / max) : colors.context;
      const group = svg("g", { tabindex: "0", role: "img", "aria-label": `${missionLabel(m)}: +${m.added}` });
      group.append(
        svg("polyline", { points: pts, fill: "none", stroke: "transparent", "stroke-width": String(14 * unitsPerPx), "stroke-linecap": "round" }),
        svg("polyline", { points: pts, fill: "none", stroke: colors.surface, "stroke-width": String(6 * unitsPerPx), "stroke-linecap": "round", "stroke-linejoin": "round" }),
        svg("polyline", { points: pts, fill: "none", stroke: color, "stroke-width": String(4 * unitsPerPx), "stroke-linecap": "round", "stroke-linejoin": "round" }));
      const [lx, ly] = project(route.points[0]);
      const label = svg("text", { x: lx, y: ly, dx: String(7 * unitsPerPx), dy: String(4 * unitsPerPx), "font-size": String(11 * unitsPerPx), fill: colors.ink, "font-family": colors.font, "font-weight": focusSlot(m.index) !== undefined ? "700" : "500" });
      label.textContent = String(m.order).padStart(2, "0");
      group.append(label);
      const show = (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const x = event.clientX ?? rect.right;
        const y = event.clientY ?? rect.top;
        showTooltip(x, y, missionLabel(m), [
          { color, value: fmtSigned(m.added), name: t("colAdded") },
          { value: fmtNum(m.countEnd), name: t("colCompleted") },
        ]);
      };
      group.addEventListener("mousemove", show);
      group.addEventListener("focus", show);
      group.addEventListener("mouseleave", hideTooltip);
      group.addEventListener("blur", hideTooltip);
      group.addEventListener("click", () => toggleFocus(m.index));
      root.append(group);
    }
    p.body.append(root);
  };
  return { root: p.root, mount: () => { draw(); onResize(p.body, draw); } };
}

// ---------- collection health (state timeline) ----------

function healthPanel() {
  const runs = model.runs.filter((r) => r.t >= state.from && r.t <= state.to);
  const colors = palette();
  const statusColor = { complete: colors.good, partial: colors.warning, failed: colors.critical };
  const statusIcon = { complete: "✓", partial: "◐", failed: "✕" };
  const p = panel({
    title: t("panelHealth"), info: t("panelHealthInfo"),
    inspect: () => ({
      header: [t("colRun"), t("colTime", { offset: offsetText() }), t("colStatus"), t("colMissionsOk"), t("colError")],
      rows: runs.map((r) => [r.id, fmtDayTime(r.t), t(runStatus(r)), `${r.ok}/${r.total}`, r.error || (r.skipped ? t("skippedReadings", { n: r.skipped }) : "")]),
    }),
  });
  const counts = { complete: 0, partial: 0, failed: 0 };
  runs.forEach((r) => counts[runStatus(r)]++);
  for (const status of ["complete", "partial", "failed"]) {
    p.legend.append(el("span", { class: "status" },
      el("span", { class: "swatch", style: { background: statusColor[status] } }),
      `${statusIcon[status]} ${t(status)} · ${fmtNum(counts[status])}`));
  }
  const draw = () => {
    p.body.replaceChildren();
    const width = contentWidth(p.body);
    const height = 30;
    const root = svg("svg", { width: String(width), height: String(height), role: "img", "aria-label": t("panelHealth") });
    const span = state.to - state.from || 1;
    const runWidth = Math.max(2, (5 * 60 / span) * width - 1);
    for (const r of runs) {
      const status = runStatus(r);
      const x = ((r.t - state.from) / span) * (width - runWidth);
      const rect = svg("rect", { x: x.toFixed(1), y: "2", width: runWidth.toFixed(1), height: String(height - 4), rx: "1", fill: statusColor[status] });
      rect.addEventListener("mousemove", (event) => showTooltip(event.clientX, event.clientY, fmtDayTime(r.t), [
        { color: statusColor[status], value: `${statusIcon[status]} ${t(status)}`, name: `${r.ok}/${r.total}` },
        ...(r.error ? [{ value: t("colError"), name: r.error }] : []),
      ]));
      rect.addEventListener("mouseleave", hideTooltip);
      root.append(rect);
    }
    p.body.append(root);
  };
  return { root: p.root, mount: () => { draw(); onResize(p.body, draw); } };
}

// ---------- missions table ----------

function tablePanel(summary) {
  const colors = palette();
  const columns = [
    { key: "order", label: t("colOrder"), num: true, value: (m) => m.order, show: (m) => String(m.order).padStart(2, "0") },
    { key: "name", label: t("colMission"), value: (m) => m.name, show: (m) => m.name },
    { key: "countEnd", label: t("colCompleted"), num: true, value: (m) => m.countEnd, show: (m) => fmtNum(m.countEnd) },
    { key: "added", label: t("colAdded"), num: true, value: (m) => m.added, show: (m) => fmtSigned(m.added) },
    { key: "ratingEnd", label: t("colRating"), num: true, value: (m) => m.ratingEnd ?? -1, show: (m) => fmtPct(m.ratingEnd) },
    {
      key: "ratingChange", label: t("colRatingChange"), num: true,
      value: (m) => (m.ratingEnd !== null && m.ratingStart !== null ? m.ratingEnd - m.ratingStart : -1e9),
      show: (m) => (m.ratingEnd !== null && m.ratingStart !== null ? fmtSigned(m.ratingEnd - m.ratingStart, 1) : t("none")),
    },
    { key: "duration", label: t("colDuration"), num: true, value: (m) => m.duration ?? 0, show: (m) => fmtDuration(m.duration) },
    { key: "author", label: t("colAuthor"), value: (m) => m.author, show: (m) => m.author },
    { key: "faction", label: t("colFaction"), value: (m) => m.faction, show: (m) => m.faction },
  ];
  const p = panel({
    title: t("panelTable"), info: t("panelTableInfo"),
    inspect: () => ({ header: columns.map((c) => c.label), rows: summary.missions.map((m) => columns.map((c) => c.value(m))) }),
  });
  const { key, dir } = state.sort;
  const column = columns.find((c) => c.key === key) ?? columns[0];
  const rows = [...summary.missions].sort((a, b) => {
    const va = column.value(a);
    const vb = column.value(b);
    return (typeof va === "string" ? va.localeCompare(vb) : va - vb) * dir || a.order - b.order;
  });
  const head = el("tr", {}, columns.map((c) => el("th", { class: c.num ? "num" : undefined, "aria-sort": c.key === key ? (dir > 0 ? "ascending" : "descending") : undefined },
    el("button", {
      type: "button",
      onclick: () => {
        state.sort = { key: c.key, dir: c.key === key ? -dir : c.num ? -1 : 1 };
        update();
      },
    }, c.label, c.key === key ? (dir > 0 ? " ↑" : " ↓") : ""))));
  const body = rows.map((m) => {
    const slot = focusSlot(m.index);
    return el("tr", {
      tabindex: "0",
      class: slot !== undefined ? "focused" : undefined,
      vars: slot !== undefined ? { "--row-key": colors.series[slot] } : undefined,
      "aria-pressed": String(slot !== undefined),
      onclick: () => toggleFocus(m.index),
      onkeydown: (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggleFocus(m.index);
        }
      },
    }, columns.map((c) => {
      const cell = el("td", { class: [c.num ? "num" : "", c.key === "added" && m.added > 0 ? "up" : ""].join(" ").trim() || undefined }, c.show(m));
      if (c.key === "name" && m.url) {
        cell.append(" ", el("a", { href: m.url, target: "_blank", rel: "noopener", onclick: (e) => e.stopPropagation(), "aria-label": t("openMission", { name: m.name }) }, "↗"));
      }
      return cell;
    }));
  });
  p.body.append(el("div", { class: "table-wrap" }, el("table", {}, el("thead", {}, head), el("tbody", {}, body))));
  return { root: p.root };
}

function downloadsPanel() {
  const p = panel({ title: t("panelDownloads"), cls: "downloads" });
  const dir = eventDir(current.entry.slug);
  const files = [
    ["data/snapshots.csv", t("fileSnapshots", { rows: fmtNum(current.snapshotRows) })],
    ["data/runs.csv", t("fileRuns")], ["data/failures.csv", t("fileFailures")],
    ["data/weather_hours.csv", t("fileWeatherHours")], ["data/weather_current.csv", t("fileWeatherCurrent")],
    ["data/mdtrace.sqlite", t("fileSqlite")], ["data/missions.json", t("fileMissions")], ["event.json", t("fileEvent")],
  ];
  if (current.geo) files.push(["geo/routes.json", t("fileRoutes")]);
  const credits = [t("downloadsIntro")];
  if (hasWeather()) credits.push(t("creditWeather"));
  if (current.geo) credits.push(t("creditCoastline"));
  p.body.append(el("p", {}, credits.join(sentenceGap())),
    el("ul", {}, files.map(([path, label]) => el("li", {}, el("a", { href: dir + path }, dir + path), ` — ${label}`))));
  return { root: p.root };
}

// ---------- Mission Day comparison ----------

// Times in the comparison are seconds from each event's Mission Day start, read on that day's clock.
function mdDayName(rel) {
  const day = Math.floor(rel / DAY_SECONDS);
  if (day === 0) return t("mdDay");
  return day < 0 ? t("mdDaysBefore", { n: -day }) : t("mdDaysAfter", { n: day });
}
function relClock(rel) {
  const s = ((rel % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
  return `${String(Math.floor(s / HOUR)).padStart(2, "0")}:${String(Math.floor((s % HOUR) / 60)).padStart(2, "0")}`;
}
const fmtRel = (rel) => `${mdDayName(rel)} ${relClock(rel)}`;
const fmtRelHour = (hour) => `${mdDayName(hour * HOUR)} ${relClock(hour * HOUR)}–${relClock((hour + 1) * HOUR)}`;
const eventName = (c) => localized(c.entry.name);
// "MD 2026 Guangzhou" -> "Guangzhou", for labels beside the lines.
const eventShortName = (c) => eventName(c).replace(/^MD\s*\d{4}\s*/, "");
function fmtEventDate(s, timeZone) {
  return new Intl.DateTimeFormat(locale(), { timeZone, weekday: "short", year: "numeric", month: "short", day: "numeric" }).format(s * 1000);
}

function relAxis(colors) {
  return {
    stroke: colors.muted,
    font: `11px ${colors.font}`,
    grid: { stroke: colors.grid, width: 1 },
    ticks: { stroke: colors.grid, width: 1, size: 4 },
    size: 44,
    space: 56,
    incrs: [HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY_SECONDS],
    values: (u, splits) => {
      const days = splits.map(mdDayName);
      const shown = dayLabelPositions(days, splits.map((s) => u.valToPos(s, "x")));
      return splits.map((s, i) => (shown[i] ? `${relClock(s)}\n${days[i]}` : relClock(s)));
    },
  };
}

// comparePlot is a timePlot on the comparison's clock, with the Mission Day shaded.
function comparePlot(body, opts) {
  return timePlot(body, {
    height: 280,
    ...opts,
    band: [0, DAY_SECONDS],
    xScale: { time: false, min: state.compare.from, max: state.compare.to },
    xAxis: relAxis(palette()),
    onSelect: setCompareRange,
  });
}

// endLabels names each line at its last point inside the zoom (label(value) gives the text), pushed
// apart so none overlap.
function endLabels(u, c, x, lines) {
  const labels = lines.flatMap((line) => {
    for (let i = x.length - 1; i >= 0; i--) {
      if (x[i] <= state.compare.to && line.data[i] !== null) {
        return [{ text: line.label(line.data[i]), x: u.valToPos(x[i], "x", true) - 6 * uPlot.pxRatio, y: u.valToPos(line.data[i], "y", true) - 4 * uPlot.pxRatio }];
      }
    }
    return [];
  });
  for (const label of separateLabels(labels, 15 * uPlot.pxRatio)) canvasLabel(u, c, label.text, label.x, label.y);
}

function compareGrid() {
  const extent = compareExtent();
  const first = Math.ceil(extent.from / COMPARE_STEP) * COMPARE_STEP;
  return Array.from({ length: Math.floor((extent.to - first) / COMPARE_STEP) + 1 }, (_, i) => first + i * COMPARE_STEP);
}

function compareLegend(p, entries) {
  for (const { color, name, dashed, dot } of entries) {
    const key = dot ? el("span", { class: "dot", style: { background: color } }) : el("span", { class: dashed ? "line dashed" : "line", style: { color } });
    p.legend.append(el("span", {}, key, name));
  }
}

// measureControl switches the completion charts between totals, per-mission averages and the
// share of each event's final total.
function measureControl() {
  const measures = [["total", t("measureTotal")], ["perMission", t("perMission")], ["share", t("measureShare")]];
  return el("div", { class: "seg", role: "group", "aria-label": t("measure") }, measures.map(([measure, label]) => el("button", {
    type: "button", "aria-pressed": String(state.compare.measure === measure),
    onclick: () => {
      state.compare.measure = measure;
      update();
    },
  }, label)));
}

// measured turns an event's completions into the chosen measure; cumulative shares are whole
// percentages, hourly shares keep a decimal.
function measured(c, hourly) {
  const n = c.data.model.missions.length;
  switch (state.compare.measure) {
    case "perMission": return { value: (v) => v / n, format: (v) => fmtNum(v, 1), digits: 2 };
    case "share": return { value: (v) => (v / c.summary.total) * 100, format: (v) => fmtPct(v, hourly ? 1 : 0), digits: 2 };
    default: return { value: (v) => v, format: (v) => fmtNum(v), digits: 0 };
  }
}

function compareTablePanel() {
  const colors = palette();
  const share = (c, v) => (v === null ? t("none") : `${fmtNum(v)} (${fmtPct((v / c.summary.total) * 100, 0)})`);
  const mission = (m, value) => (m ? `${missionLabel(m)} · ${value}` : t("none"));
  const minutes = (v) => (v === null || v === undefined ? t("none") : t("minutes", { m: fmtNum(v, 1) }));
  const km = (v) => (v === null || v === undefined ? t("none") : `${fmtNum(v, 2)} km`);
  const rows = [
    { section: t("cmpScale") },
    [t("cmpDay"), (c) => fmtEventDate(c.start, c.data.model.timeZone)],
    [t("cmpMissions"), (c) => fmtNum(c.data.model.missions.length)],
    [t("cmpTotal"), (c) => fmtNum(c.summary.total)],
    [t("cmpPerMission"), (c) => fmtNum(c.summary.total / c.data.model.missions.length, 1)],
    [t("cmpFullSet"), (c) => t("atMost", { n: fmtNum(c.summary.counts.min) })],
    [t("cmpCountRange"), (c) => `${fmtNum(c.summary.counts.min)} / ${fmtNum(c.summary.counts.median, 1)} / ${fmtNum(c.summary.counts.max)}`],
    [t("cmpSpread"), (c) => fmtPct(c.summary.counts.cv === null ? null : c.summary.counts.cv * 100, 0)],
    [t("cmpTop"), (c) => mission(c.summary.top, fmtNum(c.summary.top?.count))],
    { section: t("cmpRhythm") },
    [t("cmpBefore"), (c) => share(c, c.summary.before)],
    [t("cmpOnDay"), (c) => share(c, c.summary.onDay)],
    [t("cmpAfter"), (c) => share(c, c.summary.after)],
    [t("cmpHalf"), (c) => (c.summary.reach.half === null ? t("none") : fmtRel(c.summary.reach.half))],
    [t("cmpMost"), (c) => (c.summary.reach.most === null ? t("none") : fmtRel(c.summary.reach.most))],
    [t("cmpPeak"), (c) => (c.summary.peak ? `${fmtRelHour(c.summary.peak.hour)} · ${fmtNum(c.summary.peak.added)}` : t("none"))],
    [t("cmpActive"), (c) => t("hoursValue", { n: fmtNum(c.summary.activeHours) })],
    { section: t("cmpEffort") },
    [t("cmpDuration"), (c) => `${minutes(c.summary.duration.mean)} / ${minutes(c.summary.duration.median)}`],
    [t("cmpLongest"), (c) => mission(c.summary.duration.longest, minutes(c.summary.duration.longest?.minutes))],
    [t("cmpRouteTotal"), (c) => (c.summary.route ? `${fmtNum(c.summary.route.total, 1)} km` : t("none"))],
    [t("cmpRouteMean"), (c) => km(c.summary.route?.mean)],
    [t("cmpPace"), (c) => (c.summary.route?.kmh ? `${fmtNum(c.summary.route.kmh, 1)} km/h` : t("none"))],
    { section: t("cmpRatings") },
    [t("cmpRating"), (c) => fmtPct(c.summary.meanRating)],
    [t("cmpRatingMedian"), (c) => fmtPct(c.summary.rating.median)],
    [t("cmpRatingRange"), (c) => (c.summary.rating.min === null ? t("none") : `${fmtPct(c.summary.rating.min, 0)} – ${fmtPct(c.summary.rating.max, 0)}`)],
    [t("cmpLowest"), (c) => mission(c.summary.lowest[0], fmtPct(c.summary.lowest[0]?.rating, 0))],
    [t("cmpSecondLowest"), (c) => mission(c.summary.lowest[1], fmtPct(c.summary.lowest[1]?.rating, 0))],
    [t("cmpRatingVsCount"), (c) => fmtNum(c.summary.rating.vsCount, 2)],
    { section: t("cmpWeather") },
    [t("cmpTemperature"), (c) => (c.summary.weather ? `${fmtNum(c.summary.weather.min)}–${fmtNum(c.summary.weather.max)} °C` : t("none"))],
    [t("cmpRain"), (c) => (c.summary.weather ? t("rainValue", { mm: fmtNum(c.summary.weather.rain, 1), hours: c.summary.weather.rainyHours }) : t("none"))],
  ];
  const ordered = [...comparing].sort((a, b) => a.slot - b.slot);
  const metrics = rows.filter((r) => !r.section);
  const p = panel({
    title: t("compareSummary"), info: t("compareSummaryInfo"),
    inspect: () => ({ header: [t("cmpMetric"), ...ordered.map(eventName)], rows: metrics.map(([label, value]) => [label, ...ordered.map(value)]) }),
  });
  const head = el("tr", {}, el("th", {}, t("cmpMetric")),
    ordered.map((c) => el("th", {}, el("span", { class: "key-line", style: { color: colors.series[c.slot] } }), eventName(c))));
  const body = rows.map((row) => (row.section
    ? el("tr", { class: "section" }, el("th", { scope: "rowgroup", colspan: String(ordered.length + 1) }, row.section))
    : el("tr", {}, el("th", { scope: "row" }, row[0]), ordered.map((c) => el("td", {}, row[1](c))))));
  p.body.append(el("div", { class: "table-wrap full" }, el("table", { class: "compare" }, el("thead", {}, head), el("tbody", {}, body))));
  return { root: p.root };
}

function compareTotalPanel(grid) {
  const colors = palette();
  const share = state.compare.measure === "share";
  const lines = comparing.map((c) => {
    const m = measured(c, false);
    const values = resample(c.data.model.times, c.data.model.totalLine, grid.map((r) => c.start + r));
    return { c, m, data: values.map((v) => (v === null ? null : m.value(v))) };
  });
  const p = panel({
    title: { total: t("compareTotal"), perMission: t("compareTotalPer"), share: t("compareTotalShare") }[state.compare.measure], info: t("compareTotalInfo"), actions: [measureControl()],
    inspect: () => ({
      header: [t("colMdTime"), ...lines.map((l) => eventName(l.c))],
      rows: grid.map((r, i) => [r, i]).filter(([r]) => r >= state.compare.from && r <= state.compare.to)
        .map(([r, i]) => [fmtRel(r), ...lines.map((l) => (l.data[i] === null ? null : Number(l.data[i].toFixed(l.m.digits))))]),
    }),
  });
  compareLegend(p, lines.map((l) => ({ color: colors.series[l.c.slot], name: eventName(l.c) })));
  return {
    root: p.root,
    mount: () => comparePlot(p.body, {
      x: grid,
      series: lines.map((l) => lineSeries(eventName(l.c), l.data, colors.series[l.c.slot], 2)),
      yRange: share ? () => [0, 105] : (u, min, max) => [0, Math.max(state.compare.measure === "total" ? 10 : 1, max * 1.12)],
      yFormat: (v) => lines[0].m.format(v),
      tooltipFor: (i) => ({
        title: fmtRel(grid[i]),
        rows: lines.filter((l) => l.data[i] !== null).map((l) => ({ color: colors.series[l.c.slot], value: l.m.format(l.data[i]), name: eventName(l.c) })),
      }),
      draw: (u, c) => endLabels(u, c, grid, lines.map((l) => ({ data: l.data, label: (v) => `${eventShortName(l.c)} ${l.m.format(v)}` }))),
    }),
  };
}

function compareHourlyPanel() {
  const colors = palette();
  const hours = comparing.flatMap((c) => c.summary.hours.map((h) => h.hour));
  const first = Math.min(...hours);
  const grid = Array.from({ length: Math.max(...hours) - first + 1 }, (_, i) => first + i);
  const x = grid.map((h) => h * HOUR + HOUR / 2);
  const lines = comparing.map((c) => {
    const m = measured(c, true);
    const byHour = new Map(c.summary.hours.map((h) => [h.hour, h.added]));
    return { c, m, data: grid.map((h) => (byHour.has(h) ? m.value(byHour.get(h)) : null)) };
  });
  const p = panel({
    title: { total: t("compareHourly"), perMission: t("compareHourlyPer"), share: t("compareHourlyShare") }[state.compare.measure], info: t("compareHourlyInfo"), actions: [measureControl()],
    inspect: () => ({
      header: [t("colMdHour"), ...lines.map((l) => eventName(l.c))],
      rows: grid.map((h, i) => [h, i]).filter(([h]) => (h + 1) * HOUR > state.compare.from && h * HOUR <= state.compare.to)
        .map(([h, i]) => [fmtRelHour(h), ...lines.map((l) => (l.data[i] === null ? null : Number(l.data[i].toFixed(l.m.digits))))]),
    }),
  });
  compareLegend(p, lines.map((l) => ({ color: colors.series[l.c.slot], name: eventName(l.c) })));
  return {
    root: p.root,
    mount: () => comparePlot(p.body, {
      x,
      series: lines.map((l) => lineSeries(eventName(l.c), l.data, colors.series[l.c.slot], 2)),
      yRange: (u, min, max) => [0, Math.max(state.compare.measure === "total" ? 10 : 1, max * 1.12)],
      yFormat: (v) => lines[0].m.format(v),
      tooltipFor: (i) => ({
        title: fmtRelHour(grid[i]),
        rows: lines.filter((l) => l.data[i] !== null).map((l) => ({ color: colors.series[l.c.slot], value: l.m.format(l.data[i]), name: eventName(l.c) })),
      }),
    }),
  };
}

function numberAxis(colors, format, label, incrs) {
  return {
    stroke: colors.muted,
    font: `11px ${colors.font}`,
    grid: { stroke: colors.grid, width: 1 },
    ticks: { stroke: colors.grid, width: 1, size: 4 },
    size: 30,
    space: 40,
    incrs,
    values: (u, splits) => splits.map(format),
    ...axisLabel(colors, label),
  };
}

// Final completions of every mission by its number in the set, one line per event.
function compareOrderPanel() {
  const colors = palette();
  const longest = Math.max(...comparing.map((c) => c.data.model.missions.length));
  const orders = Array.from({ length: longest }, (_, i) => i + 1);
  const lines = comparing.map((c) => {
    const byOrder = new Map(c.summary.missions.map((m) => [m.order, m]));
    return { c, byOrder, data: orders.map((o) => byOrder.get(o)?.count ?? null) };
  });
  const orderLabel = (o) => `#${String(o).padStart(2, "0")}`;
  const p = panel({
    title: t("compareOrder"), info: t("compareOrderInfo"),
    inspect: () => ({
      header: [t("colOrder"), ...lines.map((l) => eventName(l.c))],
      rows: orders.map((o, i) => [orderLabel(o), ...lines.map((l) => (l.data[i] === null ? null : `${l.byOrder.get(o).name} · ${l.data[i]}`))]),
    }),
  });
  compareLegend(p, lines.map((l) => ({ color: colors.series[l.c.slot], name: eventName(l.c) })));
  return {
    root: p.root,
    mount: () => timePlot(p.body, {
      height: 260,
      x: orders,
      series: lines.map((l) => ({ ...lineSeries(eventName(l.c), l.data, colors.series[l.c.slot], 2), points: { show: true, size: 7, width: 2, stroke: colors.series[l.c.slot], fill: colors.surface } })),
      xScale: { time: false, min: 0.5, max: longest + 0.5 },
      xAxis: numberAxis(colors, orderLabel, t("axisOrder"), [1, 2, 3, 4, 6]),
      band: null,
      drag: false,
      yRange: (u, min, max) => [0, Math.max(10, max * 1.1)],
      yFormat: (v) => fmtNum(v),
      yLabel: t("axisCompletions"),
      tooltipFor: (i) => ({
        title: orderLabel(orders[i]),
        rows: lines.filter((l) => l.data[i] !== null)
          .map((l) => ({ color: colors.series[l.c.slot], value: fmtNum(l.data[i]), name: `${eventShortName(l.c)} ${l.byOrder.get(orders[i]).name}` })),
      }),
    }),
  };
}

// scatterPanel puts every mission of every event on one plane, coloured by event. uPlot needs an
// ascending x, so the points are sorted by x and each event's series is null at the others' points.
function scatterPanel({ title, info, span, point, xFormat, yFormat, xLabel, yLabel, yRange, describe }) {
  const colors = palette();
  const points = comparing.flatMap((c) => c.summary.missions.map((m) => ({ c, m, ...point(m) })))
    .filter((d) => d.x !== null && d.y !== null)
    .sort((a, b) => a.x - b.x);
  const p = panel({
    title, info, span,
    inspect: () => ({
      header: [t("event"), t("colMission"), xLabel, yLabel],
      rows: points.map((d) => [eventName(d.c), missionLabel(d.m), Number(d.x.toFixed(2)), Number(d.y.toFixed(1))]),
    }),
  });
  compareLegend(p, comparing.map((c) => ({ color: colors.series[c.slot], name: eventName(c), dot: true })));
  if (points.length === 0) {
    p.body.append(el("div", { class: "empty" }, t("noData")));
    return { root: p.root };
  }
  const xPad = (points.at(-1).x - points[0].x || 1) * 0.04;
  return {
    root: p.root,
    mount: () => timePlot(p.body, {
      height: 300,
      x: points.map((d) => d.x),
      series: comparing.map((c) => ({
        label: eventName(c),
        data: points.map((d) => (d.c === c ? d.y : null)),
        stroke: colors.series[c.slot],
        width: 0,
        paths: () => null,
        // A 2px surface ring keeps overlapping points apart.
        points: { show: true, size: 9, width: 2, stroke: colors.surface, fill: colors.series[c.slot] },
      })),
      xScale: { time: false, min: points[0].x - xPad, max: points.at(-1).x + xPad },
      xAxis: numberAxis(colors, xFormat, xLabel),
      band: null,
      drag: false,
      yRange,
      yFormat,
      yLabel,
      tooltipFor: (i) => {
        const d = points[i];
        return { title: `${eventShortName(d.c)} ${missionLabel(d.m)}`, rows: [{ color: colors.series[d.c.slot], value: describe(d), name: eventName(d.c) }] };
      },
    }),
  };
}

function compareEffortPanel() {
  return scatterPanel({
    title: t("compareEffort"), info: t("compareEffortInfo"), span: 12,
    point: (m) => ({ x: m.km, y: m.minutes }),
    xFormat: (v) => `${fmtNum(v, 1)} km`, yFormat: (v) => fmtNum(v),
    xLabel: t("axisRouteKm"), yLabel: t("axisMinutes"),
    yRange: (u, min, max) => [0, Math.max(10, max * 1.1)],
    describe: (d) => `${fmtNum(d.x, 2)} km · ${t("minutes", { m: fmtNum(d.y, 1) })}`,
  });
}

function compareRatingScatterPanel() {
  return scatterPanel({
    title: t("compareRatingVsCount"), info: t("compareRatingVsCountInfo"), span: 12,
    point: (m) => ({ x: m.count, y: m.rating }),
    xFormat: (v) => fmtNum(v), yFormat: (v) => fmtPct(v, 0),
    xLabel: t("axisCompletions"), yLabel: t("axisRating"),
    yRange: () => [0, 100],
    describe: (d) => `${fmtNum(d.x)} · ${fmtPct(d.y, 0)}`,
  });
}

// Weather around each Mission Day: temperature or hourly rain, on the comparison's clock.
function compareWeatherPanel(kind) {
  const colors = palette();
  const rain = kind === "rain";
  const withWeather = comparing.filter((c) => c.data.model.weatherHours.length > 0);
  if (withWeather.length === 0) return null;
  const rel = (c, w) => Math.round((w.t - c.start) / HOUR);
  const hours = withWeather.flatMap((c) => c.data.model.weatherHours.map((w) => rel(c, w)));
  const first = Math.min(...hours);
  const grid = Array.from({ length: Math.max(...hours) - first + 1 }, (_, i) => first + i);
  const lines = withWeather.map((c) => {
    const byHour = new Map(c.data.model.weatherHours.map((w) => [rel(c, w), rain ? w.amount : w.temperature]));
    return { c, data: grid.map((h) => byHour.get(h) ?? null) };
  });
  const format = rain ? (v) => `${fmtNum(v, 1)} mm` : (v) => `${fmtNum(v)} °C`;
  const p = panel({
    title: rain ? t("compareRain") : t("compareTemp"), info: t("compareWeatherInfo"), span: 12,
    inspect: () => ({
      header: [t("colMdHour"), ...lines.map((l) => eventName(l.c))],
      rows: grid.map((h, i) => [fmtRelHour(h), ...lines.map((l) => l.data[i])]),
    }),
  });
  compareLegend(p, lines.map((l) => ({ color: colors.series[l.c.slot], name: eventName(l.c) })));
  return {
    root: p.root,
    mount: () => comparePlot(p.body, {
      height: 220,
      x: grid.map((h) => h * HOUR + HOUR / 2),
      series: lines.map((l) => lineSeries(eventName(l.c), l.data, colors.series[l.c.slot], 2)),
      yRange: rain ? (u, min, max) => [0, Math.max(1, max * 1.15)] : (u, min, max) => [Math.floor(min - 1), Math.ceil(max + 1)],
      yFormat: format,
      tooltipFor: (i) => ({
        title: fmtRelHour(grid[i]),
        rows: lines.filter((l) => l.data[i] !== null).map((l) => ({ color: colors.series[l.c.slot], value: format(l.data[i]), name: eventName(l.c) })),
      }),
    }),
  };
}

// The two lowest-rated missions of each event: solid for the lowest, dashed for the second.
function compareLowestPanel(grid, kind) {
  const colors = palette();
  const rating = kind === "rating";
  const format = rating ? (v) => fmtPct(v, 0) : (v) => fmtNum(v);
  const lines = comparing.flatMap((c) => c.summary.lowest.map((m, rank) => {
    const series = (rating ? c.data.model.ratingLines : c.data.model.countLines)[m.k];
    return {
      c, m, rank,
      name: `${eventShortName(c)} ${missionLabel(m)}`,
      data: resample(c.data.model.times, series, grid.map((r) => c.start + r)),
    };
  }));
  const p = panel({
    title: t(rating ? "compareLowestRating" : "compareLowestCount"), info: t("compareLowestInfo"),
    inspect: () => ({
      header: [t("colMdTime"), ...lines.map((l) => l.name)],
      rows: grid.map((r, i) => [r, i]).filter(([r]) => r >= state.compare.from && r <= state.compare.to)
        .map(([r, i]) => [fmtRel(r), ...lines.map((l) => (l.data[i] === null ? null : Number(l.data[i].toFixed(rating ? 1 : 0))))]),
    }),
  });
  compareLegend(p, lines.map((l) => ({ color: colors.series[l.c.slot], name: l.name, dashed: l.rank > 0 })));
  return {
    root: p.root,
    mount: () => comparePlot(p.body, {
      x: grid,
      series: lines.map((l) => lineSeries(l.name, l.data, colors.series[l.c.slot], 2, false, l.rank > 0 ? [6, 4] : undefined)),
      yRange: rating ? () => [0, 100] : (u, min, max) => [0, Math.max(10, max * 1.1)],
      yFormat: format,
      tooltipFor: (i) => ({
        title: fmtRel(grid[i]),
        rows: lines.filter((l) => l.data[i] !== null).sort((a, b) => b.data[i] - a.data[i])
          .map((l) => ({ color: colors.series[l.c.slot], value: format(l.data[i]), name: l.name })),
      }),
      draw: (u, c) => endLabels(u, c, grid, lines.map((l) => ({
        data: l.data, label: (v) => `${eventShortName(l.c)} #${String(l.m.order).padStart(2, "0")} ${format(v)}`,
      }))),
    }),
  };
}

function renderCompare() {
  startRender(() => t("compareTitle"), () => t("compareLede"), false);
  const grid = compareGrid();
  mountPanels([
    compareTablePanel(),
    compareTotalPanel(grid),
    compareHourlyPanel(),
    compareOrderPanel(),
    compareEffortPanel(),
    compareRatingScatterPanel(),
    compareLowestPanel(grid, "rating"),
    compareLowestPanel(grid, "count"),
    compareWeatherPanel("temperature"),
    compareWeatherPanel("rain"),
  ].filter(Boolean));
}

// ---------- controls ----------

function rangeControl() {
  const md = current.missionDay;
  const presets = [
    { label: t("wholeEvent"), from: model.extent.from, to: model.extent.to },
    ...(md && md.end > model.extent.from && md.start < model.extent.to
      ? [{ label: t("mdDayPreset"), from: Math.max(md.start, model.extent.from), to: Math.min(md.end, model.extent.to) }]
      : []),
    ...dayPresets(model.extent, model.timeZone).map((d) => ({ label: fmtDay(d.day), from: d.from, to: d.to })),
    ...[6, 12, 24].map((hours) => ({ label: t("last", { hours }), from: model.extent.to - hours * HOUR, to: model.extent.to })),
  ];
  // datetime-local inputs hold the event's wall-clock time, written here as if it were UTC.
  const toLocalInput = (s) => new Date((s + tzOffset(model.timeZone, s)) * 1000).toISOString().slice(0, 16);
  const fromLocalInput = (v) => {
    const local = Date.parse(`${v}:00Z`) / 1000;
    return Number.isFinite(local) ? fromWallClock(model.timeZone, local) : NaN;
  };
  const fromInput = el("input", { type: "datetime-local", value: toLocalInput(state.from), min: toLocalInput(model.extent.from), max: toLocalInput(model.extent.to) });
  const toInput = el("input", { type: "datetime-local", value: toLocalInput(state.to), min: toLocalInput(model.extent.from), max: toLocalInput(model.extent.to) });
  const popover = el("div", { class: "popover", hidden: true, role: "menu" },
    presets.map((preset) => {
      const selected = Math.abs(preset.from - state.from) < 60 && Math.abs(preset.to - state.to) < 60;
      return el("button", { class: "preset", type: "button", role: "menuitemradio", "aria-checked": String(selected), onclick: () => setRange(preset.from, preset.to) },
        el("span", { class: "check" }, selected ? "✓" : ""), preset.label);
    }),
    el("div", { class: "custom" },
      el("strong", {}, t("custom")),
      el("label", {}, t("from"), fromInput),
      el("label", {}, t("to"), toInput),
      el("button", {
        class: "btn", type: "button",
        onclick: () => {
          const a = fromLocalInput(fromInput.value);
          const b = fromLocalInput(toInput.value);
          if (Number.isFinite(a) && Number.isFinite(b)) setRange(a, b);
        },
      }, t("apply"))));
  const button = el("button", {
    class: "btn", type: "button", "aria-haspopup": "menu", "aria-expanded": "false",
    onclick: () => {
      popover.hidden = !popover.hidden;
      button.setAttribute("aria-expanded", String(!popover.hidden));
    },
  }, el("span", { class: "muted" }, "🕑"), `${fmtDayTime(state.from)} – ${fmtDayTime(state.to)}`);
  const wrap = el("div", { class: "range-wrap" }, button, popover);
  const close = (event) => {
    if (!wrap.contains(event.target)) {
      popover.hidden = true;
      button.setAttribute("aria-expanded", "false");
    }
  };
  document.addEventListener("click", close);
  cleanups.push(() => document.removeEventListener("click", close));
  return wrap;
}

function focusControl() {
  const colors = palette();
  const chips = [...state.focus].sort((a, b) => a.slot - b.slot).map((f) => el("span", { class: "chip" },
    el("span", { class: "key", style: { color: colors.series[f.slot] } }),
    missionLabel(model.missions[f.k]),
    el("button", { type: "button", "aria-label": `${t("clearFocus")} ${missionLabel(model.missions[f.k])}`, onclick: () => toggleFocus(f.k) }, "×")));
  const select = el("select", {
    "aria-label": t("focus"),
    onchange: (event) => {
      const k = Number(event.target.value);
      if (Number.isInteger(k) && k >= 0) toggleFocus(k);
    },
  }, el("option", { value: "" }, `+ ${t("focus")}`),
  model.missions.map((m, k) => (focusSlot(k) === undefined ? el("option", { value: String(k) }, missionLabel(m)) : null)));
  return el("div", { class: "chips", title: t("focusHint") }, chips, select,
    state.focus.length ? el("button", { class: "btn", type: "button", onclick: () => { state.focus = []; update(); } }, t("clearFocus")) : null);
}

// eventControl switches between published events and the Mission Day comparison; a new view
// starts with its own defaults.
function eventControl() {
  if (events.length < 2) return null;
  const compare = comparableEvents().length >= 2;
  return el("label", { class: "event-pick" }, el("span", { class: "muted" }, t("event")),
    el("select", {
      onchange: (event) => {
        const value = event.target.value;
        const params = value === "compare" ? { view: "compare", lang: state.lang } : { event: value, lang: state.lang };
        location.hash = new URLSearchParams(params).toString();
      },
    }, events.map((e) => el("option", { value: e.slug, selected: state.view === "event" && e.slug === current?.entry.slug }, localized(e.name))),
    compare ? el("option", { value: "compare", selected: state.view === "compare" }, t("compareOption")) : null));
}

// compareControl lists the compared events with their colours, and adds or removes one.
function compareControl() {
  const colors = palette();
  const chosen = [...state.compare.slots].sort((a, b) => a.slot - b.slot);
  const chips = chosen.map((s) => {
    const entry = events.find((e) => e.slug === s.slug);
    return el("span", { class: "chip" },
      el("span", { class: "key", style: { color: colors.series[s.slot] } }),
      localized(entry.name),
      chosen.length > 1 ? el("button", { type: "button", "aria-label": t("compareRemove", { name: localized(entry.name) }), onclick: () => toggleCompare(s.slug) }, "×") : null);
  });
  const others = comparableEvents().filter((e) => !chosen.some((s) => s.slug === e.slug));
  const select = others.length ? el("select", {
    "aria-label": t("compareAdd"),
    onchange: (event) => {
      if (event.target.value) toggleCompare(event.target.value);
    },
  }, el("option", { value: "" }, `+ ${t("compareAdd")}`), others.map((e) => el("option", { value: e.slug }, localized(e.name)))) : null;
  return el("div", { class: "chips", title: t("compareHint") }, chips, select);
}

function effectiveTheme() {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function renderControls() {
  const compare = state.view === "compare";
  const zoomOut = el("button", {
    class: "btn", type: "button", title: t("zoomHint"),
    onclick: () => {
      const [from, to] = compare ? [state.compare.from, state.compare.to] : [state.from, state.to];
      const span = to - from;
      (compare ? setCompareRange : setRange)(from - span / 2, to + span / 2);
    },
  }, "⊖ ", t("zoomOut"));
  const lang = el("button", { class: "btn", type: "button", onclick: () => { state.lang = state.lang === "zh" ? "en" : "zh"; update(); } }, t("language"));
  const theme = el("button", {
    class: "btn", type: "button",
    onclick: () => {
      const next = effectiveTheme() === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem("mdtrace-theme", next);
      } catch {
        // Storage can be blocked; the choice then lasts for this page view.
      }
      update();
    },
  }, effectiveTheme() === "dark" ? t("themeLight") : t("themeDark"));
  const controls = compare
    ? [eventControl(), compareControl(), zoomOut, el("span", { class: "hint" }, t("compareHint")), el("span", { class: "spacer" }), lang, theme]
    : [eventControl(), rangeControl(), zoomOut, el("span", { class: "hint" }, t("zoomHint")), focusControl(),
      el("span", { class: "spacer" }), lang, theme];
  document.getElementById("controls").replaceChildren(...controls.filter(Boolean));
}

// ---------- render ----------

function update() {
  if (state.view === "compare") {
    writeCompareHash();
    renderCompare();
  } else {
    writeHash();
    render();
  }
}

// startRender clears the previous view and sets the page language and title.
function startRender(title, lede, weatherCredit) {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  hoveredPlot = null;
  hideTooltip();
  t = translator(state.lang);
  document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  const heading = title();
  document.title = heading;
  document.getElementById("title").textContent = heading;
  document.getElementById("lede").textContent = lede();
  const credit = weatherCredit
    ? [el("a", { href: "https://weatherkit.apple.com/legal-attribution.html", rel: "noopener" }, t("weatherAttribution")), " · "]
    : [];
  document.getElementById("footer").replaceChildren(t("footer"), " · ", ...credit,
    el("a", { href: "https://github.com/szres/MDtrace-Data", rel: "noopener" }, t("sourceLink")));
  renderControls();
}

function mountPanels(panels) {
  const grid = document.getElementById("grid");
  grid.replaceChildren(...panels.map((p) => p.root));
  for (const p of panels) p.mount?.();
}

function render() {
  startRender(
    () => t("title", { event: localized(current.entry.name) }),
    () => {
      const md = current.missionDay;
      return [
        t("subtitle", { n: model.missions.length }),
        t("times", { zone: model.timeZone, offset: offsetText() }),
        md ? t("mdLede", { day: fmtDay(md.start) }) : null,
      ].filter(Boolean).join(sentenceGap());
    },
    hasWeather());

  const summary = summarize(model, state.from, state.to);
  const panels = [
    ...statTiles(summary),
    totalPanel(),
    hourlyPanel(summary),
    missionSeriesPanel(summary, {
      title: t("panelMissions"), info: t("panelMissionsInfo"), values: model.counts, lines: model.countLines,
      yRange: (u, min, max) => [0, Math.max(10, max * 1.1)], format: (v) => fmtNum(v),
    }),
    missionSeriesPanel(summary, {
      title: t("panelRatings"), info: t("panelRatingsInfo"), values: model.ratings, lines: model.ratingLines,
      yRange: () => [0, 100], format: (v) => fmtPct(v, 0),
    }),
    pacePanel(summary, current.geo ? 14 : 24),
    current.geo ? mapPanel(summary) : null,
    ...weatherPanels(summary),
    healthPanel(),
    tablePanel(summary),
    downloadsPanel(),
  ].filter(Boolean);
  mountPanels(panels);
}

function showError(error) {
  const grid = document.getElementById("grid");
  const message = error instanceof Error ? error.message : String(error);
  grid.replaceChildren(el("div", { class: "banner error", role: "alert", "data-error": message }, t("loadFailed", { error: message })));
}

async function fetchText(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.text();
}

const eventDir = (slug) => `events/${encodeURIComponent(slug)}/`;

async function fetchFiles(dir, files) {
  const entries = await Promise.all(Object.entries(files).map(async ([key, path]) => [key, await fetchText(dir + path)]));
  return Object.fromEntries(entries);
}

async function loadEvent(entry) {
  const dir = eventDir(entry.slug);
  const [raw, geoRaw] = await Promise.all([fetchFiles(dir, DATA_FILES), entry.geo ? fetchFiles(dir, GEO_FILES) : null]);
  const detail = JSON.parse(raw.detail);
  if (detail.slug !== entry.slug) throw new Error(`${dir}event.json names ${detail.slug}`);
  const snapshots = parseCSV(raw.snapshots);
  return {
    entry,
    detail,
    snapshotRows: snapshots.length,
    model: buildModel({
      timeZone: detail.timezone,
      runs: parseCSV(raw.runs),
      snapshots,
      failures: parseCSV(raw.failures),
      weatherHours: parseCSV(raw.weatherHours),
      weatherCurrent: parseCSV(raw.weatherCurrent),
      missions: JSON.parse(raw.missions).missions,
    }),
    geo: geoRaw && { routes: JSON.parse(geoRaw.routes).routes, coastline: JSON.parse(geoRaw.coastline) },
    missionDay: detail.missionDay ? missionDayRange(detail.timezone, detail.missionDay) : null,
  };
}

function missionDayRange(timeZone, day) {
  const start = missionDayStart(timeZone, day);
  return { start, end: missionDayEnd(timeZone, start) };
}

// load returns the event's data, fetching it once per page view.
function load(entry) {
  if (!loaded.has(entry.slug)) {
    loaded.set(entry.slug, loadEvent(entry));
    loaded.get(entry.slug).catch(() => loaded.delete(entry.slug));
  }
  return loaded.get(entry.slug);
}

// showEvent loads the event the URL names (once per page view) and draws it. A slower earlier
// load never replaces a newer choice.
let shown = 0;
async function showEvent() {
  const entry = hashEvent();
  const ticket = ++shown;
  if (current?.entry.slug !== entry.slug || state.view !== "event") {
    if (!loaded.has(entry.slug)) document.getElementById("grid").replaceChildren(el("div", { class: "banner" }, t("loading")));
    const next = await load(entry);
    if (ticket !== shown) return;
    if (current?.entry.slug !== entry.slug) state.sort = { key: "order", dir: 1 };
    current = next;
    model = next.model;
  }
  state.view = "event";
  readHash();
  writeHash();
  render();
}

// showCompare loads the compared events and draws them aligned on their Mission Days.
async function showCompare() {
  const ticket = ++shown;
  readCompareHash();
  t = translator(state.lang);
  if (state.compare.slots.length < 2) throw new Error(t("compareNone"));
  const chosen = state.compare.slots.map((s) => ({ ...s, entry: events.find((e) => e.slug === s.slug) }));
  if (chosen.some((c) => !loaded.has(c.slug))) {
    document.getElementById("grid").replaceChildren(el("div", { class: "banner" }, t("loading")));
  }
  const data = await Promise.all(chosen.map((c) => load(c.entry)));
  if (ticket !== shown) return;
  state.view = "compare";
  comparing = chosen.map((c, i) => {
    if (!data[i].missionDay) throw new Error(`${eventDir(c.slug)}event.json has no missionDay`);
    const start = data[i].missionDay.start;
    return { ...c, data: data[i], start, summary: compareEvent(data[i].model, start, data[i].geo?.routes ?? []) };
  });
  clampCompareRange(state.compare.from, state.compare.to);
  writeCompareHash();
  renderCompare();
}

const showView = () => (hashWantsCompare() ? showCompare() : showEvent());

async function main() {
  window.addEventListener("error", (event) => showError(event.error ?? event.message));
  window.addEventListener("unhandledrejection", (event) => showError(event.reason));
  const status = document.getElementById("status");
  t = translator(navigator.language?.startsWith("zh") ? "zh" : "en");
  status.textContent = t("loading");
  events = JSON.parse(await fetchText("events.json")).events;
  if (!Array.isArray(events) || events.length === 0) throw new Error("events.json lists no events");
  await showView();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (!document.documentElement.dataset.theme) update();
  });
  window.addEventListener("hashchange", () => showView().catch(showError));
  document.documentElement.dataset.ready = "true";
}

main().catch(showError);
