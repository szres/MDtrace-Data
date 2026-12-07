import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  buildModel,
  compareEvent,
  dayPresets,
  fromWallClock,
  indexAtOrBefore,
  localHourStart,
  localMidnight,
  missionDayEnd,
  missionDayStart,
  offsetLabel,
  parseCSV,
  refreshPoints,
  resample,
  routeLengthKm,
  runStatus,
  summarize,
  toCSV,
  tzOffset,
} from "../assets/js/data.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(root + path, "utf8");

test("parseCSV handles BOM, quotes, commas and CRLF", () => {
  const rows = parseCSV('﻿a,b\r\n1,"x, ""y"""\r\n2,\r\n');
  assert.deepEqual(rows, [{ a: "1", b: 'x, "y"' }, { a: "2", b: "" }]);
  assert.throws(() => parseCSV('a\n"open'), /quoted field/);
  assert.throws(() => parseCSV("a,b\n1\n"), /fields/);
});

test("toCSV round-trips through parseCSV", () => {
  const text = toCSV(["name", "n"], [["MD 2026: Zhuhai, 海滨泳场", 3], ['say "hi"', null]]);
  assert.deepEqual(parseCSV(text), [{ name: "MD 2026: Zhuhai, 海滨泳场", n: "3" }, { name: 'say "hi"', n: "" }]);
});

const missions = [
  { order: 2, missionGuid: "b", displayName: "B", title: "MD 2026: Zhuhai, B" },
  { order: 1, missionGuid: "a", displayName: "A", title: "MD 2026: Zhuhai, A" },
];
const run = (id, iso, ok = 2, error = "") => ({ id: String(id), started_at: iso, missions_total: "2", missions_ok: String(ok), error });
const snap = (runId, guid, count, rating = 0) => ({
  run_id: String(runId), mission_guid: guid, completed_count: String(count), rating_e6: String(rating),
  average_duration_ms: "600000", author: "NIA", faction: "RESISTANCE",
});

function smallModel(timeZone = "Asia/Shanghai") {
  return buildModel({
    timeZone,
    missions,
    runs: [
      run(1, "2026-11-07T01:00:00Z"),
      run(2, "2026-11-07T01:30:00Z", 1),
      run(3, "2026-11-07T02:10:00Z", 0, "intel session not available"),
      run(4, "2026-11-07T03:05:00Z"),
    ],
    snapshots: [
      snap(1, "a", 0), snap(1, "b", 0),
      snap(2, "a", 5, 800000), // b missing: carried forward
      snap(4, "a", 9, 0), snap(4, "b", 4, 500000),
    ],
    failures: [{ run_id: "2", mission_guid: "b", error: "skipped" }],
  });
}

test("buildModel orders missions and carries values across missing readings", () => {
  const m = smallModel();
  assert.deepEqual(m.missions.map((x) => x.guid), ["a", "b"]);
  assert.equal(m.times.length, 3, "a run without snapshots is not plotted");
  assert.deepEqual(m.counts[0], [0, 5, 9]);
  assert.deepEqual(m.counts[1], [0, 0, 4]);
  assert.deepEqual(m.total, [0, 5, 13]);
  // Leading zero ratings mean "not rated yet"; a later zero is a real reading.
  assert.deepEqual(m.ratings[0], [null, 80, 0]);
  assert.deepEqual(m.ratings[1], [null, null, 50]);
  assert.equal(m.missions[0].author, "NIA");
});

test("refreshPoints joins the readings where Intel's cached counters changed", () => {
  const every5min = (n) => Array.from({ length: n }, (_, i) => i * 300);
  // Hourly refreshes: one point per change.
  const hourly = Array.from({ length: 30 }, (_, i) => (i < 12 ? "0" : i < 24 ? "10" : "20"));
  assert.deepEqual(refreshPoints(every5min(30), hourly), [0, 12, 24]);
  // A change 150 min after the last one keeps the reading an hour earlier, which still shows the
  // old value; counters still for 100 min keep the last reading.
  const quiet = Array.from({ length: 51 }, (_, i) => (i < 30 ? "0" : "7"));
  assert.deepEqual(refreshPoints(every5min(51), quiet), [0, 18, 30, 50]);
  // Readings missing before a mission's first one are skipped; sparse runs add no duplicate point.
  assert.deepEqual(refreshPoints(every5min(4), [null, null, "1", "1"]), [2]);
  assert.deepEqual(refreshPoints([0, 1800, 7500], ["0", "5", "9"]), [0, 1, 2]);
  assert.deepEqual(refreshPoints([], []), []);
});

// Runs every 5 minutes from 01:00 UTC: mission a refreshes hourly (0, 10, 20; rated 90% from the
// first refresh), mission b holds 3 completions and is never rated.
function staircaseModel(weatherHours = []) {
  const t0 = Date.parse("2026-11-07T01:00:00Z");
  const iso = (i) => new Date(t0 + i * 300_000).toISOString();
  const runs = Array.from({ length: 25 }, (_, i) => run(i + 1, iso(i)));
  const snapshots = runs.flatMap((_, i) => [
    snap(i + 1, "a", i < 12 ? 0 : i < 24 ? 10 : 20, i < 12 ? 0 : 900000),
    snap(i + 1, "b", 3),
  ]);
  return buildModel({ timeZone: "Asia/Shanghai", missions, runs, snapshots, weatherHours });
}

test("buildModel draws counts, ratings and the total through refresh points", () => {
  const m = staircaseModel();
  const only = (n, entries) => Array.from({ length: n }, (_, i) => (i in entries ? entries[i] : null));
  assert.deepEqual(m.countLines[0], only(25, { 0: 0, 12: 10, 24: 20 }));
  assert.deepEqual(m.ratingLines[0], only(25, { 12: 90, 24: 90 }));
  assert.deepEqual(m.countLines[1], only(25, { 0: 3, 24: 3 }), "a still mission keeps its last reading");
  assert.equal(m.totalLine[6], 8, "0 to 10 halfway, plus 3");
  assert.equal(m.totalLine[18], 18);
  assert.equal(m.total[18], 13, "the readings themselves are unchanged");
  assert.equal(m.totalLine[24], m.total[24]);
});

test("a Mission Day runs from local midnight to the next", () => {
  assert.equal(missionDayStart("Asia/Shanghai", "2026-12-06"), Date.parse("2026-12-05T16:00:00Z") / 1000);
  const ny = missionDayStart("America/New_York", "2026-11-01");
  assert.equal(ny, Date.parse("2026-11-01T04:00:00Z") / 1000);
  assert.equal(missionDayEnd("America/New_York", ny) - ny, 25 * 3600, "daylight saving ends that day");
  for (const bad of ["2026-11-31", "6 Dec 2026", "", undefined]) {
    assert.throws(() => missionDayStart("Asia/Shanghai", bad), /invalid Mission Day/);
  }
});

test("resample interpolates between readings and holds the last one", () => {
  const times = [0, 100, 200, 300];
  assert.deepEqual(resample(times, [null, 10, null, 30], [-1, 0, 100, 150, 200, 300, 301]), [null, null, 10, 15, 20, 30, null]);
  assert.deepEqual(resample([0, 10, 20], [5, null, null], [15, 20]), [5, 5]);
  assert.deepEqual(resample(times, [null, null, null, null], [100]), [null]);
});

test("compareEvent splits completions around the Mission Day", () => {
  const m = staircaseModel();
  const start = Date.parse("2026-11-07T02:00:00Z") / 1000; // the hour mission a first refreshed
  const c = compareEvent(m, start);
  assert.equal(c.end, Date.parse("2026-11-07T16:00:00Z") / 1000, "the next local midnight");
  assert.deepEqual([c.total, c.before, c.onDay, c.after], [23, 13, 10, 0]);
  assert.equal(c.peak.hour, 0);
  assert.equal(c.peak.added, 10);
  assert.equal(c.meanRating, 90);
  assert.deepEqual(c.lowest.map((x) => [x.guid, x.rating]), [["a", 90]], "an unrated mission is not among the lowest");
  assert.equal(c.top.guid, "a");
  assert.equal(c.activeHours, 2, "both hours with completions reach a fifth of the peak");
  assert.deepEqual(c.counts, { min: 3, median: 11.5, max: 20, cv: 8.5 / 11.5 });
  // The total line (rounded to whole completions) passes 11.5 between 11 and 12, at 01:52:30 UTC,
  // and 20.7 between 20 and 21, at 02:43:30.
  assert.deepEqual(c.reach, { half: -450, most: 2610 });
  assert.deepEqual(c.rating, { median: 90, min: 90, max: 90, vsCount: null });
  assert.deepEqual([c.duration.mean, c.duration.median, c.duration.longest.guid], [10, 10, "a"]);
  assert.equal(c.route, null, "no map geometry");
  assert.equal(c.weather, null, "no weather readings");
  const early = compareEvent(m, Date.parse("2026-11-06T16:00:00Z") / 1000);
  assert.deepEqual([early.before, early.onDay], [null, null], "a day that starts before the readings has no split");
});

test("compareEvent reads route lengths and the Mission Day's weather", () => {
  const hour = (iso, temperature, amount) => ({ hour_start: iso, condition: "Rain", temperature: String(temperature), precipitation_chance: "0.5", precipitation_amount: String(amount) });
  const m = staircaseModel([
    hour("2026-11-06T15:00:00Z", 30, 9), // the hour before the day
    hour("2026-11-06T16:00:00Z", 18, 0),
    hour("2026-11-07T02:00:00Z", 24, 1.5),
    hour("2026-11-07T03:00:00Z", 22, 0.05),
  ]);
  const c = compareEvent(m, Date.parse("2026-11-06T16:00:00Z") / 1000, [{ missionGuid: "a", points: [[0, 0], [0, 1]] }]);
  assert.deepEqual(c.weather, { min: 18, max: 24, rain: 1.55, rainyHours: 1 });
  assert.ok(Math.abs(c.route.total - 111.195) < 0.001, "one degree of longitude on the equator");
  assert.equal(c.route.mean, c.route.total, "only mission a has a route");
  assert.ok(Math.abs(c.route.kmh - c.route.total * 6) < 1e-9, "111 km in 10 minutes");
  assert.equal(c.missions[1].km, null);
});

test("routeLengthKm sums great-circle legs", () => {
  assert.equal(routeLengthKm([[23.1, 113.2]]), 0);
  assert.ok(Math.abs(routeLengthKm([[0, 0], [1, 0], [1, 1]]) - (111.195 + 111.178)) < 0.01);
});

test("hourly completions fill empty hours", () => {
  const m = smallModel();
  const h = Date.parse("2026-11-07T01:00:00Z") / 1000;
  assert.deepEqual(m.hours.starts, [h, h + 3600, h + 7200]);
  assert.deepEqual(m.hours.total, [5, 0, 8]);
  assert.deepEqual(m.hours.byMission[2], [4, 4]);
});

test("run status", () => {
  const m = smallModel();
  assert.deepEqual(m.runs.map(runStatus), ["complete", "partial", "failed", "complete"]);
});

test("summarize a range", () => {
  const m = smallModel();
  const s = summarize(m, Date.parse("2026-11-07T01:15:00Z") / 1000, Date.parse("2026-11-07T03:30:00Z") / 1000);
  assert.equal(s.added, 13);
  assert.deepEqual(s.missions.map((x) => [x.countStart, x.countEnd, x.added]), [[0, 9, 9], [0, 4, 4]]);
  assert.equal(s.peak.added, 8);
  assert.equal(s.meanRating, 25);
  assert.deepEqual(s.missions.map((x) => [x.ratingStart, x.ratingEnd]), [[80, 0], [50, 50]]);
  assert.deepEqual(s.runs, { total: 3, complete: 1, failed: 1 });
  assert.equal(s.weather, null);
});

test("indexAtOrBefore", () => {
  assert.equal(indexAtOrBefore([10, 20, 30], 5), -1);
  assert.equal(indexAtOrBefore([10, 20, 30], 20), 1);
  assert.equal(indexAtOrBefore([10, 20, 30], 99), 2);
});

const at = (iso) => Date.parse(iso) / 1000;

test("time zone offsets, including half hours and daylight saving", () => {
  assert.equal(tzOffset("Asia/Shanghai", at("2026-11-07T00:00:00Z")), 8 * 3600);
  assert.equal(tzOffset("Asia/Kolkata", at("2026-11-07T00:00:00Z")), 5.5 * 3600);
  assert.equal(tzOffset("America/New_York", at("2026-11-01T05:59:59Z")), -4 * 3600, "EDT until 02:00 local");
  assert.equal(tzOffset("America/New_York", at("2026-11-01T06:00:00Z")), -5 * 3600, "EST after");
  assert.throws(() => tzOffset("Mars/Olympus", 0), RangeError);
  assert.deepEqual([8 * 3600, 5.5 * 3600, -4 * 3600, 0, 5.75 * 3600].map(offsetLabel), ["UTC+8", "UTC+5:30", "UTC-4", "UTC+0", "UTC+5:45"]);
});

test("local hours and midnights", () => {
  // 10:47 in Kolkata is 05:17 UTC; its hour starts at 10:00 local = 04:30 UTC.
  assert.equal(localHourStart("Asia/Kolkata", at("2026-11-07T05:17:00Z")), at("2026-11-07T04:30:00Z"));
  assert.equal(localHourStart("Asia/Shanghai", at("2026-11-07T05:17:00Z")), at("2026-11-07T05:00:00Z"));
  assert.equal(localMidnight("Asia/Shanghai", at("2026-11-07T15:59:59Z")), at("2026-11-06T16:00:00Z"));
  assert.equal(localMidnight("Asia/Shanghai", at("2026-11-07T16:00:00Z")), at("2026-11-07T16:00:00Z"));
  assert.equal(localMidnight("Asia/Kolkata", at("2026-11-07T05:17:00Z")), at("2026-11-06T18:30:00Z"));
  // Midnight on the day daylight saving ends is still EDT.
  assert.equal(localMidnight("America/New_York", at("2026-11-01T20:00:00Z")), at("2026-11-01T04:00:00Z"));
  assert.equal(fromWallClock("America/New_York", at("2026-11-02T00:00:00Z")), at("2026-11-02T05:00:00Z"));
  assert.equal(fromWallClock("Asia/Kolkata", at("2026-11-07T10:00:00Z")), at("2026-11-07T04:30:00Z"));
});

test("dayPresets split the extent on local days", () => {
  const from = at("2026-11-06T09:00:00Z"); // Fri 17:00 in Zhuhai
  const to = at("2026-11-08T05:00:00Z"); // Sun 13:00
  const days = dayPresets({ from, to }, "Asia/Shanghai");
  assert.equal(days.length, 3);
  assert.equal(days[0].from, from);
  assert.equal(days[1].from, at("2026-11-06T16:00:00Z")); // Sat 00:00
  assert.equal(days[1].to, at("2026-11-07T16:00:00Z") - 1);
  assert.equal(days[2].to, to);
});

test("dayPresets follow a 25-hour day when daylight saving ends", () => {
  const days = dayPresets({ from: at("2026-10-31T12:00:00Z"), to: at("2026-11-02T12:00:00Z") }, "America/New_York");
  assert.deepEqual(days.map((d) => d.day), [at("2026-10-31T04:00:00Z"), at("2026-11-01T04:00:00Z"), at("2026-11-02T05:00:00Z")]);
  assert.equal(days[1].to - days[1].from + 1, 25 * 3600);
});

test("hourly bins follow the event's local hours", () => {
  const m = smallModel("Asia/Kolkata");
  // Runs at 01:00, 01:30 and 03:05 UTC fall in the local hours starting 00:30, 01:30 and 02:30 UTC.
  assert.deepEqual(m.hours.starts, [at("2026-11-07T00:30:00Z"), at("2026-11-07T01:30:00Z"), at("2026-11-07T02:30:00Z")]);
  assert.deepEqual(m.hours.total, [0, 5, 8]);
  assert.equal(m.timeZone, "Asia/Kolkata");
});

test("buildModel needs a valid time zone and some readings", () => {
  const base = { missions, runs: [run(1, "2026-11-07T01:00:00Z")], snapshots: [snap(1, "a", 0)] };
  assert.throws(() => buildModel(base), /time zone/);
  assert.throws(() => buildModel({ ...base, timeZone: "Mars/Olympus" }), RangeError);
  assert.throws(() => buildModel({ ...base, timeZone: "UTC", snapshots: [] }), /no run/);
});

test("published Zhuhai data loads and matches the SQLite totals", () => {
  const dir = "events/md2026-zhuhai/";
  const m = buildModel({
    timeZone: JSON.parse(read(dir + "event.json")).timezone,
    runs: parseCSV(read(dir + "data/runs.csv")),
    snapshots: parseCSV(read(dir + "data/snapshots.csv")),
    failures: parseCSV(read(dir + "data/failures.csv")),
    weatherHours: parseCSV(read(dir + "data/weather_hours.csv")),
    weatherCurrent: parseCSV(read(dir + "data/weather_current.csv")),
    missions: JSON.parse(read(dir + "data/missions.json")).missions,
  });
  assert.equal(m.missions.length, 18);
  assert.equal(m.runs.length, 483);
  assert.equal(m.times.length, 470);
  assert.equal(m.total.at(-1), 2756);
  assert.equal(m.hours.total.reduce((a, b) => a + b, 0), 2756, "hourly bars add up to the final total");
  assert.equal(m.runs.filter((r) => runStatus(r) === "failed").length, 14);
  const s = summarize(m, m.extent.from, m.extent.to);
  assert.equal(s.totalEnd, 2756);
  assert.ok(s.weather && s.weather.min < s.weather.max);
});

test("the event index matches the published event folders", () => {
  const { events } = JSON.parse(read("events.json"));
  assert.ok(events.length > 0);
  const starts = events.map((e) => Date.parse(e.start));
  assert.deepEqual(starts, [...starts].sort((a, b) => b - a), "newest event first");
  assert.equal(new Set(events.map((e) => e.slug)).size, events.length, "slugs are unique");
  for (const e of events) {
    const dir = `events/${e.slug}/`;
    const detail = JSON.parse(read(dir + "event.json"));
    assert.equal(detail.slug, e.slug);
    assert.deepEqual(detail.name, e.name);
    assert.equal(detail.timezone, e.timezone);
    assert.equal(JSON.parse(read(dir + "data/missions.json")).missions.length, e.missions);
    for (const f of ["runs", "snapshots", "failures", "weather_current", "weather_hours"]) read(`${dir}data/${f}.csv`);
    assert.equal(existsSync(root + dir + "geo/routes.json"), e.geo, `${e.slug}: geo flag`);
    for (const order of detail.mapFocus?.orders ?? []) {
      assert.ok(JSON.parse(read(dir + "data/missions.json")).missions.some((m) => m.order === order), `${e.slug}: focus #${order}`);
    }
  }
});
