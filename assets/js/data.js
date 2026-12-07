// Data layer for the dashboard: parses the published CSV/JSON files and derives every series the
// panels draw. Pure functions only (no DOM), so they run unchanged under `node --test`.

export const HOUR = 3600;
const DAY = 86400;
// Intel serves each mission's counters from a cache that refreshes about once an hour.
const REFRESH_PERIOD = HOUR;
const REFRESH_GAP = 1.5 * REFRESH_PERIOD;

// Each event names its IANA time zone. Offsets come from Intl, so zones with half-hour offsets or
// daylight saving work too; formatters are cached because the charts ask for thousands of offsets.
const formatters = new Map();
function wallClock(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

// tzOffset returns the zone's UTC offset in seconds at the instant t (Unix seconds).
export function tzOffset(timeZone, t) {
  const whole = Math.floor(t);
  const p = {};
  for (const part of wallClock(timeZone).formatToParts(new Date(whole * 1000))) p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - whole;
}

// fromWallClock turns local wall-clock seconds (local time written as if it were UTC) into the
// instant it names. The second pass picks up an offset change between the guess and the answer.
export function fromWallClock(timeZone, local) {
  const guess = local - tzOffset(timeZone, local);
  return local - tzOffset(timeZone, guess);
}

// localHourStart returns the start of the local hour containing t.
export function localHourStart(timeZone, t) {
  const local = t + tzOffset(timeZone, t);
  return t - (((local % HOUR) + HOUR) % HOUR);
}

// localMidnight returns the start of the local day containing t.
export function localMidnight(timeZone, t) {
  const local = t + tzOffset(timeZone, t);
  return fromWallClock(timeZone, Math.floor(local / DAY) * DAY);
}

// offsetLabel writes an offset as "UTC+8", "UTC+5:30" or "UTC-4".
export function offsetLabel(seconds) {
  const sign = seconds < 0 ? "-" : "+";
  const minutes = Math.round(Math.abs(seconds) / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `UTC${sign}${h}${m ? ":" + String(m).padStart(2, "0") : ""}`;
}

// parseCSV reads RFC 4180 CSV (quoted fields, doubled quotes, CRLF, optional BOM) into objects
// keyed by the header row.
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (quoted) throw new Error("CSV ends inside a quoted field");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).filter((r) => !(r.length === 1 && r[0] === "")).map((r, n) => {
    if (r.length !== header.length) {
      throw new Error(`CSV row ${n + 2} has ${r.length} fields, expected ${header.length}`);
    }
    return Object.fromEntries(header.map((h, k) => [h, r[k]]));
  });
}

function seconds(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`invalid timestamp ${JSON.stringify(iso)}`);
  return ms / 1000;
}

function number(value, name) {
  const n = Number(value);
  if (value === "" || !Number.isFinite(n)) throw new Error(`invalid ${name} ${JSON.stringify(value)}`);
  return n;
}

// buildModel aligns every mission on the run timeline. Each run is plotted at its start time, so a
// run never straddles an hour boundary. A mission missing from a run (failed or skipped reading)
// keeps its previous value; before its first reading it is null. Hourly figures use the event's
// local hours.
export function buildModel({ runs, snapshots, failures = [], weatherHours = [], weatherCurrent = [], missions, timeZone }) {
  if (typeof timeZone !== "string" || timeZone === "") throw new Error("buildModel needs the event's time zone");
  wallClock(timeZone); // an unknown zone fails here with a RangeError, not halfway through a chart
  const missionList = [...missions].sort((a, b) => a.order - b.order).map((m) => ({
    guid: m.missionGuid,
    order: m.order,
    name: m.displayName,
    title: m.title,
    url: m.missionUrl,
    author: "",
    faction: "",
  }));
  const missionIndex = new Map(missionList.map((m, k) => [m.guid, k]));

  const runList = runs.map((r) => ({
    id: number(r.id, "run id"),
    t: seconds(r.started_at),
    total: number(r.missions_total, "missions_total"),
    ok: number(r.missions_ok, "missions_ok"),
    error: r.error || "",
    skipped: 0,
  })).sort((a, b) => a.t - b.t);
  const runById = new Map(runList.map((r) => [r.id, r]));
  for (const f of failures) {
    const run = runById.get(number(f.run_id, "failure run_id"));
    if (run) run.skipped++;
  }

  const byRun = new Map();
  for (const s of snapshots) {
    const runId = number(s.run_id, "snapshot run_id");
    const k = missionIndex.get(s.mission_guid);
    if (k === undefined || !runById.has(runId)) continue;
    if (!byRun.has(runId)) byRun.set(runId, []);
    byRun.get(runId).push({
      k,
      count: number(s.completed_count, "completed_count"),
      rating: number(s.rating_e6, "rating_e6") / 1e4,
      duration: number(s.average_duration_ms, "average_duration_ms"),
    });
    missionList[k].author = s.author;
    missionList[k].faction = s.faction;
  }

  const plotted = runList.filter((r) => byRun.has(r.id));
  const n = plotted.length;
  const times = plotted.map((r) => r.t);
  const counts = missionList.map(() => new Array(n).fill(null));
  const ratings = missionList.map(() => new Array(n).fill(null));
  const durations = missionList.map(() => new Array(n).fill(null));
  const readings = missionList.map(() => new Array(n).fill(null));
  const last = missionList.map(() => ({ count: null, rating: null, duration: null, reading: null }));
  plotted.forEach((run, i) => {
    for (const s of byRun.get(run.id)) {
      last[s.k].reading = `${s.count} ${s.rating} ${s.duration}`;
      last[s.k].count = s.count;
      // Intel reports 0% until a mission's first rating arrives; later zeros are real.
      if (s.rating > 0 || last[s.k].rating !== null) last[s.k].rating = s.rating;
      if (s.duration > 0) last[s.k].duration = s.duration;
    }
    last.forEach((v, k) => {
      counts[k][i] = v.count;
      ratings[k][i] = v.rating;
      durations[k][i] = v.duration;
      readings[k][i] = v.reading;
    });
  });
  const total = times.map((_, i) => counts.reduce((sum, c) => sum + (c[i] ?? 0), 0));

  const refreshes = readings.map((r) => refreshPoints(times, r));
  const throughRefreshes = (series, k) => {
    const line = new Array(n).fill(null);
    for (const i of refreshes[k]) line[i] = series[i];
    return line;
  };
  const countLines = counts.map(throughRefreshes);
  const ratingLines = ratings.map(throughRefreshes);
  const totalLine = new Array(n).fill(0);
  refreshes.forEach((points, k) => {
    const c = counts[k];
    let j = 0;
    times.forEach((t, i) => {
      while (j + 1 < points.length && times[points[j + 1]] <= t) j++;
      const a = points[j];
      if (a === undefined || t < times[a]) return;
      const b = points[j + 1];
      totalLine[i] += b === undefined ? c[a] : c[a] + ((c[b] - c[a]) * (t - times[a])) / (times[b] - times[a]);
    });
  });

  // Completions added per hour, attributed to the hour of the run that first saw them.
  const hourStarts = [];
  const hourly = [];
  const hourlyByMission = [];
  let previous = missionList.map(() => null);
  plotted.forEach((run, i) => {
    const hour = localHourStart(timeZone, run.t);
    if (hourStarts.length === 0 || hourStarts[hourStarts.length - 1] !== hour) {
      // Fill empty hours so bars and heat-map columns sit on a regular grid.
      for (let h = hourStarts.length ? hourStarts[hourStarts.length - 1] + HOUR : hour; h <= hour; h += HOUR) {
        hourStarts.push(h);
        hourly.push(0);
        hourlyByMission.push(missionList.map(() => 0));
      }
    }
    const slot = hourStarts.length - 1;
    counts.forEach((c, k) => {
      if (c[i] !== null && previous[k] !== null && c[i] > previous[k]) {
        const added = c[i] - previous[k];
        hourly[slot] += added;
        hourlyByMission[slot][k] += added;
      }
      if (c[i] !== null) previous[k] = c[i];
    });
  });

  if (n === 0) throw new Error("no run has mission readings");
  const firstActivity = times.find((_, i) => total[i] > 0) ?? times[0];
  return {
    timeZone,
    missions: missionList,
    runs: runList,
    times,
    counts,
    ratings,
    durations,
    total,
    countLines,
    ratingLines,
    totalLine: totalLine.map(Math.round),
    hours: { starts: hourStarts, total: hourly, byMission: hourlyByMission },
    weatherHours: weatherHours.map((w) => ({
      t: seconds(w.hour_start),
      condition: w.condition,
      temperature: number(w.temperature, "temperature"),
      chance: number(w.precipitation_chance, "precipitation_chance"),
      amount: number(w.precipitation_amount, "precipitation_amount"),
    })).sort((a, b) => a.t - b.t),
    weatherCurrent: weatherCurrent.map((w) => ({
      runId: number(w.run_id, "weather run_id"),
      t: seconds(w.as_of),
      condition: w.condition,
      temperature: number(w.temperature, "temperature"),
      apparent: number(w.apparent_temperature, "apparent_temperature"),
      humidity: number(w.humidity, "humidity"),
      intensity: number(w.precipitation_intensity, "precipitation_intensity"),
      wind: number(w.wind_speed, "wind_speed"),
    })).sort((a, b) => a.t - b.t),
    // The default view starts an hour before the first completion, skipping the quiet lead-in.
    extent: { from: Math.max(times[0], localHourStart(timeZone, firstActivity) - HOUR), to: times[n - 1] },
  };
}

// refreshPoints returns the indices a mission's line is drawn through. The raw readings form a
// staircase because Intel refreshes each mission about once an hour, so the line joins the first
// reading and every reading where any of the mission's counters changed (readings[i] is null before
// the first reading). A gap of more than one and a half periods between two changes held a refresh
// that changed nothing, so the reading one period before the later change, which still shows the
// old value, is kept too; for the same reason the last reading is kept once the counters have been
// still that long.
export function refreshPoints(times, readings) {
  const points = [];
  let previous = null;
  for (let i = 0; i < readings.length; i++) {
    if (readings[i] === null || readings[i] === previous) continue;
    const change = points.at(-1);
    if (change !== undefined && times[i] - times[change] >= REFRESH_GAP) {
      const unchanged = indexAtOrBefore(times, times[i] - REFRESH_PERIOD);
      if (unchanged > change) points.push(unchanged);
    }
    points.push(i);
    previous = readings[i];
  }
  const end = readings.length - 1;
  if (points.length > 0 && times[end] - times[points.at(-1)] >= REFRESH_GAP) points.push(end);
  return points;
}

// missionDayStart returns the instant a Mission Day begins: 00:00 of its date (YYYY-MM-DD) in the
// event's time zone. The day runs until the next local midnight.
export function missionDayStart(timeZone, day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error(`invalid Mission Day ${JSON.stringify(day)}`);
  const local = Date.parse(`${day}T00:00:00Z`) / 1000;
  if (!Number.isFinite(local) || new Date(local * 1000).toISOString().slice(0, 10) !== day) {
    throw new Error(`invalid Mission Day ${JSON.stringify(day)}`);
  }
  return fromWallClock(timeZone, local);
}

// missionDayEnd returns the next local midnight after a Mission Day's start (23 or 25 hours later
// when daylight saving changes that day).
export function missionDayEnd(timeZone, start) {
  return localMidnight(timeZone, start + 36 * HOUR);
}

// resample reads a series at the instants in grid (ascending). Between non-null readings it is
// linear, so lines drawn through refresh points keep their shape; after the last non-null reading
// it holds that value until the last run. Outside the readings it is null.
export function resample(times, series, grid) {
  const points = [];
  series.forEach((v, i) => {
    if (v !== null) points.push(i);
  });
  const end = times.at(-1);
  let j = 0;
  return grid.map((t) => {
    if (points.length === 0 || t < times[points[0]] || t > end) return null;
    while (j + 1 < points.length && times[points[j + 1]] <= t) j++;
    const a = points[j];
    const b = points[j + 1];
    if (b === undefined) return series[a];
    return series[a] + ((series[b] - series[a]) * (t - times[a])) / (times[b] - times[a]);
  });
}

// routeLengthKm is the great-circle length of a route polyline of [lat, lng] points.
export function routeLengthKm(points) {
  const rad = Math.PI / 180;
  let km = 0;
  for (let i = 1; i < points.length; i++) {
    const [lat1, lng1] = points[i - 1];
    const [lat2, lng2] = points[i];
    const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2
      + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
    km += 2 * 6371.0088 * Math.asin(Math.sqrt(a));
  }
  return km;
}

const sum = (values) => values.reduce((total, v) => total + v, 0);
const mean = (values) => (values.length ? sum(values) / values.length : null);
function median(values) {
  const v = [...values].sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}
// pearson is the correlation of two equally long lists, or null when it is undefined.
function pearson(xs, ys) {
  if (xs.length < 3) return null;
  const mx = mean(xs);
  const my = mean(ys);
  const cov = sum(xs.map((x, i) => (x - mx) * (ys[i] - my)));
  const vx = sum(xs.map((x) => (x - mx) ** 2));
  const vy = sum(ys.map((y) => (y - my) ** 2));
  return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
}
// reachTime is the first instant a rising series reaches target, interpolated between readings.
function reachTime(times, series, target) {
  const i = series.findIndex((v) => v >= target);
  if (i < 0) return null;
  if (i === 0) return times[0];
  return times[i - 1] + ((times[i] - times[i - 1]) * (target - series[i - 1])) / (series[i] - series[i - 1]);
}

// compareEvent sums up one event for the Mission Day comparison. Times (reach, hours) are counted
// from the start of the Mission Day. routes, when the event has map geometry, give each mission's
// length. Every figure reads the missions' final values; the completion split around the day reads
// the total line, which joins Intel's hourly refreshes.
export function compareEvent(model, start, routes = []) {
  const end = missionDayEnd(model.timeZone, start);
  const totalAt = (t) => (t < model.times[0] ? null : resample(model.times, model.totalLine, [Math.min(t, model.times.at(-1))])[0]);
  const total = model.totalLine.at(-1);
  const atStart = totalAt(start);
  const atEnd = totalAt(end);
  const lengths = new Map(routes.map((r) => [r.missionGuid, routeLengthKm(r.points)]));
  const missions = model.missions.map((m, k) => {
    const duration = model.durations[k].at(-1);
    return {
      ...m, k,
      count: model.counts[k].at(-1) ?? 0,
      rating: model.ratings[k].at(-1),
      minutes: duration === null ? null : duration / 60000,
      km: lengths.get(m.guid) ?? null,
    };
  });
  const counts = missions.map((m) => m.count);
  const countMean = mean(counts);
  const rated = missions.filter((m) => m.rating !== null);
  const timed = missions.filter((m) => m.minutes !== null);
  const routed = missions.filter((m) => m.km !== null);
  const paced = routed.filter((m) => m.minutes !== null);
  const hours = model.hours.starts.map((h, j) => ({ t: h, hour: Math.round((h - start) / HOUR), added: model.hours.total[j] }));
  const peak = hours.reduce((best, h) => (h.added > (best?.added ?? 0) ? h : best), null);
  const reach = (share) => (total > 0 ? reachTime(model.times, model.totalLine, share * total) - start : null);
  const dayWeather = model.weatherHours.filter((w) => w.t >= start && w.t < end);
  return {
    start,
    end,
    total,
    before: atStart === null ? null : Math.round(atStart),
    onDay: atStart === null || atEnd === null ? null : Math.round(atEnd - atStart),
    after: atEnd === null ? null : Math.round(total - atEnd),
    peak,
    hours,
    // Hours with at least a fifth of the busiest hour's completions.
    activeHours: peak ? hours.filter((h) => h.added >= peak.added / 5).length : 0,
    reach: { half: reach(0.5), most: reach(0.9) },
    missions,
    counts: {
      min: Math.min(...counts),
      median: median(counts),
      max: Math.max(...counts),
      // Spread of completions across missions: standard deviation over the mean.
      cv: countMean > 0 ? Math.sqrt(mean(counts.map((c) => (c - countMean) ** 2))) / countMean : null,
    },
    meanRating: mean(rated.map((m) => m.rating)),
    rating: {
      median: median(rated.map((m) => m.rating)),
      min: rated.length ? Math.min(...rated.map((m) => m.rating)) : null,
      max: rated.length ? Math.max(...rated.map((m) => m.rating)) : null,
      vsCount: pearson(rated.map((m) => m.count), rated.map((m) => m.rating)),
    },
    lowest: [...rated].sort((a, b) => a.rating - b.rating || a.order - b.order).slice(0, 2),
    top: [...missions].sort((a, b) => b.count - a.count || a.order - b.order)[0],
    duration: {
      mean: mean(timed.map((m) => m.minutes)),
      median: median(timed.map((m) => m.minutes)),
      longest: [...timed].sort((a, b) => b.minutes - a.minutes || a.order - b.order)[0] ?? null,
    },
    route: routed.length
      ? {
          total: sum(routed.map((m) => m.km)),
          mean: mean(routed.map((m) => m.km)),
          kmh: paced.length ? sum(paced.map((m) => m.km)) / (sum(paced.map((m) => m.minutes)) / 60) : null,
        }
      : null,
    weather: dayWeather.length
      ? {
          min: Math.min(...dayWeather.map((w) => w.temperature)),
          max: Math.max(...dayWeather.map((w) => w.temperature)),
          rain: sum(dayWeather.map((w) => w.amount)),
          rainyHours: dayWeather.filter((w) => w.amount >= 0.1).length,
        }
      : null,
  };
}

// indexAtOrBefore returns the last index whose time is <= t, or -1.
export function indexAtOrBefore(times, t) {
  let lo = 0;
  let hi = times.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

// summarize describes the range [from, to]: each mission's count and rating at the start and end
// of the range, the completions added inside it, and range-wide figures for the stat tiles.
export function summarize(model, from, to) {
  const start = indexAtOrBefore(model.times, from);
  const end = indexAtOrBefore(model.times, to);
  const at = (series, i) => (i < 0 ? null : series[i]);
  // A mission first rated inside the range compares with that first rating.
  const firstIn = (series) => {
    for (let i = Math.max(0, start); i <= end; i++) if (series[i] !== null) return series[i];
    return null;
  };
  const missions = model.missions.map((m, k) => {
    const countStart = at(model.counts[k], start) ?? 0;
    const countEnd = at(model.counts[k], end) ?? 0;
    return {
      ...m,
      index: k,
      countStart,
      countEnd,
      added: countEnd - countStart,
      ratingStart: firstIn(model.ratings[k]),
      ratingEnd: at(model.ratings[k], end),
      duration: at(model.durations[k], end),
    };
  });
  const hours = [];
  model.hours.starts.forEach((h, j) => {
    if (h + HOUR > from && h <= to) hours.push({ t: h, added: model.hours.total[j], byMission: model.hours.byMission[j] });
  });
  const peak = hours.reduce((best, h) => (h.added > (best?.added ?? 0) ? h : best), null);
  const runs = model.runs.filter((r) => r.t >= from && r.t <= to);
  const rated = missions.filter((m) => m.ratingEnd !== null);
  const weather = model.weatherHours.filter((w) => w.t + HOUR > from && w.t <= to);
  return {
    from,
    to,
    missions,
    hours,
    peak,
    added: missions.reduce((sum, m) => sum + m.added, 0),
    totalEnd: missions.reduce((sum, m) => sum + m.countEnd, 0),
    meanRating: rated.length ? rated.reduce((sum, m) => sum + m.ratingEnd, 0) / rated.length : null,
    runs: {
      total: runs.length,
      complete: runs.filter((r) => !r.error && r.ok === r.total).length,
      failed: runs.filter((r) => r.error || r.ok === 0).length,
    },
    weather: weather.length
      ? {
          min: Math.min(...weather.map((w) => w.temperature)),
          max: Math.max(...weather.map((w) => w.temperature)),
          rain: weather.reduce((sum, w) => sum + w.amount, 0),
          rainyHours: weather.filter((w) => w.amount >= 0.1).length,
        }
      : null,
  };
}

// runStatus classifies a run for the collection-health timeline.
export function runStatus(run) {
  if (run.error || run.ok === 0) return "failed";
  if (run.ok < run.total || run.skipped > 0) return "partial";
  return "complete";
}

// dayPresets lists each local calendar day the data touches, clipped to the data's extent. Days
// are 23 or 25 hours long when daylight saving starts or ends.
export function dayPresets(extent, timeZone) {
  const presets = [];
  for (let day = localMidnight(timeZone, extent.from); day <= extent.to; ) {
    // 36 hours past any midnight is always inside the next local day.
    const next = localMidnight(timeZone, day + 36 * HOUR);
    presets.push({ from: Math.max(day, extent.from), to: Math.min(next - 1, extent.to), day });
    day = next;
  }
  return presets;
}

// toCSV turns rows (arrays) into CSV text, quoting fields that need it.
export function toCSV(header, rows) {
  const quote = (v) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(quote).join(",")).join("\r\n") + "\r\n";
}
