// packages/shared/src/health/activity.ts
// The view models of the wearables screens (issue #328, ADR-073): the Activity card of the
// Today tab / dashboard and the charts of the health trends screen. Pure functions of the
// stored rows, so the card, the screen and their tests all read the same numbers.
//
// The row shapes are the ones of the device data layer (issue #325): one `daily_activity`
// row per patient, day and source, and spot readings stored as vitals with a `source` that
// is not "manual". Every value keeps the device it came from ("from <device>").
// A device reading is never a diagnosis: nothing here flags a reading as high, low, good or
// bad, and the only sentences are the fixed ones of `describeTrend` (trends.ts).

import { addDays, istDayOf } from "./dates";
import { computeTrend, describeTrend, formatSleep, type DayValue } from "./trends";

/** The fixed line under the SpO2, blood pressure and glucose charts (ADR-073). */
export const TREND_DEVICE_NOTE = "A device reading is not a medical test.";

/** One row of `daily_activity` as the data layer returns it (issue #325). */
export interface DailyActivityRow {
  /** `YYYY-MM-DD` */
  day: string;
  steps: number | null;
  sleep_minutes: number | null;
  resting_hr: number | null;
  /** `health_connect`, `healthkit` or `ble` for device rows. */
  source: string;
  device_name: string | null;
}

/** One spot reading stored by the sync engine as a vital (issue #325). */
export interface DeviceSpotReading {
  /** The vitals type: `spo2`, `bp`, `sugar_fasting`, `sugar_random`, `weight`, `heart_rate`. */
  type: string;
  value: number;
  /** Blood pressure only: the diastolic number. */
  value2: number | null;
  unit: string;
  /** ISO timestamp of the reading. */
  measured_at: string;
  source: string;
  device_name: string | null;
}

/**
 * The words after "from" for a reading: the device's own name when the row carries one,
 * otherwise the store it came through (the names of ADR-073), otherwise just "device".
 */
export function sourceLabel(source: string, deviceName: string | null): string {
  const name = deviceName?.trim();
  if (name) return name;
  if (source === "health_connect") return "Health Connect";
  if (source === "healthkit") return "HealthKit";
  return "device";
}

/** One value of a day, with the device it came from. */
export interface SourcedValue {
  value: number;
  from: string;
}

export interface MergedDay {
  day: string;
  steps: SourcedValue | null;
  sleep_minutes: SourcedValue | null;
  resting_hr: SourcedValue | null;
}

/**
 * One entry per day, oldest first. A day can carry one row per source; for each field the
 * last row (in the order given) that holds a value wins, with that row's device — the same
 * "last entry of a day wins" rule `computeTrend` applies. Rows after `today` are dropped.
 * A value counts only when it is a finite number at or above zero — the same gate
 * `computeTrend` applies — so a negative or non-finite reading never surfaces as a
 * negative step count, negative sleep or negative chart point while the trend sentence
 * computed from the same data silently ignores it.
 */
export function mergeActivityDays(rows: DailyActivityRow[], today: string): MergedDay[] {
  const byDay = new Map<string, MergedDay>();
  const counts = (value: number | null): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  for (const row of rows) {
    if (row.day > today) continue;
    const day = byDay.get(row.day) ?? { day: row.day, steps: null, sleep_minutes: null, resting_hr: null };
    const from = sourceLabel(row.source, row.device_name);
    if (counts(row.steps)) day.steps = { value: row.steps, from };
    if (counts(row.sleep_minutes)) day.sleep_minutes = { value: row.sleep_minutes, from };
    if (counts(row.resting_hr)) day.resting_hr = { value: row.resting_hr, from };
    byDay.set(row.day, day);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

export interface ActivityCardModel {
  /** False when there is nothing to show: the screens render their empty state instead. */
  has_data: boolean;
  /** Today's steps. `fill` is the ring's fraction of the goal; null when there is no goal, so the ring makes no fill claim. */
  steps: { value: number; from: string; goal: number | null; fill: number | null } | null;
  /**
   * The latest resting heart rate (today's when there is one, else the newest of the last
   * 7 days). `average_7d` and `arrow` are set only when at least 4 of the last 7 days have
   * a reading — the gate of `computeTrend` — and the arrow compares the value with that
   * average. It is a plain direction, never a judgement: no colour hangs on it.
   */
  resting_hr: {
    value: number;
    from: string;
    day: string;
    average_7d: number | null;
    arrow: "up" | "down" | "same" | null;
  } | null;
  /** Last night's sleep: today's row (the night that ended this morning), else yesterday's. */
  sleep: { minutes: number; text: string; from: string; day: string } | null;
}

export function buildActivityCard(rows: DailyActivityRow[], today: string, stepGoal: number | null): ActivityCardModel {
  const days = mergeActivityDays(rows, today);
  const byDay = new Map(days.map((d) => [d.day, d]));
  const todays = byDay.get(today);

  const goal = stepGoal !== null && stepGoal > 0 ? stepGoal : null;
  const steps = todays?.steps
    ? {
        value: todays.steps.value,
        from: todays.steps.from,
        goal,
        fill: goal ? Math.min(1, Math.max(0, todays.steps.value / goal)) : null,
      }
    : null;

  const hrTrend = computeTrend(
    days.flatMap((d): DayValue[] => (d.resting_hr ? [{ day: d.day, value: d.resting_hr.value }] : [])),
    today,
    "resting_hr",
  );
  const recentHr = [...days].reverse().find((d) => d.day >= addDays(today, -6) && d.resting_hr);
  const resting_hr = recentHr?.resting_hr
    ? {
        value: recentHr.resting_hr.value,
        from: recentHr.resting_hr.from,
        day: recentHr.day,
        average_7d: hrTrend.enough_data ? hrTrend.current_avg : null,
        arrow: (hrTrend.enough_data && hrTrend.current_avg !== null
          ? recentHr.resting_hr.value > hrTrend.current_avg
            ? "up"
            : recentHr.resting_hr.value < hrTrend.current_avg
              ? "down"
              : "same"
          : null) as "up" | "down" | "same" | null,
      }
    : null;

  const yesterday = byDay.get(addDays(today, -1));
  const sleepDay = todays?.sleep_minutes ? todays : yesterday?.sleep_minutes ? yesterday : undefined;
  const sleep = sleepDay?.sleep_minutes
    ? { minutes: sleepDay.sleep_minutes.value, text: formatSleep(sleepDay.sleep_minutes.value), from: sleepDay.sleep_minutes.from, day: sleepDay.day }
    : null;

  return { has_data: steps !== null || resting_hr !== null || sleep !== null, steps, resting_hr, sleep };
}

export type TrendRangeDays = 7 | 30 | 90;

export type TrendMetricKey = "steps" | "resting_hr" | "sleep" | "spo2" | "bp" | "glucose" | "weight" | "heart_rate";

export interface TrendChartPoint {
  /** `YYYY-MM-DD` (the day in India for a spot reading). */
  day: string;
  value: number;
}

export interface TrendChartModel {
  metric: TrendMetricKey;
  title: string;
  unit: string;
  points: TrendChartPoint[];
  /** Blood pressure only: the diastolic line, aligned with `points`; a null entry is a gap. */
  points2: (TrendChartPoint | null)[] | null;
  /**
   * The sentence under the chart. Only steps, resting heart rate and sleep have one, and it
   * is always the fixed sentence of `describeTrend` — never written here. Null otherwise:
   * the other charts show their numbers only.
   */
  sentence: string | null;
  /** The fixed not-a-medical-test line, set for SpO2, blood pressure and glucose only. */
  note: string | null;
  /** The latest reading of the chart, as the list under it shows it. */
  latest: { text: string; day: string; at: string | null; from: string } | null;
  /** The screen-reader label of the chart, e.g. "Steps, last 7 days, average 7000 steps". */
  label: string;
}

const average = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;

function dailyChart(
  metric: "steps" | "resting_hr" | "sleep",
  title: string,
  unit: string,
  days: MergedDay[],
  range: TrendRangeDays,
  today: string,
): TrendChartModel | null {
  const from = addDays(today, -(range - 1));
  const inRange = days.filter((d) => d.day >= from);
  const pick = (d: MergedDay) => (metric === "steps" ? d.steps : metric === "resting_hr" ? d.resting_hr : d.sleep_minutes);
  const points = inRange.flatMap((d) => {
    const v = pick(d);
    return v ? [{ day: d.day, value: v.value }] : [];
  });
  if (points.length === 0) return null;

  const all = days.flatMap((d) => {
    const v = pick(d);
    return v ? [{ day: d.day, value: v.value }] : [];
  });
  const trendMetric = metric === "sleep" ? "sleep_minutes" : metric;
  const sentence = describeTrend(computeTrend(all, today, trendMetric), trendMetric);

  const avg = average(points.map((p) => p.value));
  const avgText =
    metric === "sleep" ? formatSleep(avg ?? 0) : `${Math.round(avg ?? 0)}${metric === "steps" ? " steps" : " bpm"}`;
  const latestDay = [...inRange].reverse().find((d) => pick(d));
  const latestValue = latestDay ? pick(latestDay) : null;
  return {
    metric,
    title,
    unit,
    points,
    points2: null,
    sentence,
    note: null,
    latest: latestValue
      ? {
          text:
            metric === "sleep"
              ? formatSleep(latestValue.value)
              : metric === "steps"
                ? `${latestValue.value} steps`
                : `${latestValue.value} bpm`,
          day: latestDay!.day,
          at: null,
          from: latestValue.from,
        }
      : null,
    label: `${title}, last ${range} days, average ${avgText}`,
  };
}

const SPOT_TYPES: Record<string, TrendMetricKey> = {
  spo2: "spo2",
  bp: "bp",
  sugar_fasting: "glucose",
  sugar_random: "glucose",
  weight: "weight",
  heart_rate: "heart_rate",
};

const SPOT_TITLES: Record<TrendMetricKey, string> = {
  steps: "Steps",
  resting_hr: "Resting heart rate",
  sleep: "Sleep",
  spo2: "SpO2",
  bp: "Blood pressure",
  glucose: "Glucose",
  weight: "Weight",
  heart_rate: "Heart rate",
};

function spotChart(
  metric: TrendMetricKey,
  readings: DeviceSpotReading[],
  range: TrendRangeDays,
  today: string,
): TrendChartModel | null {
  const from = addDays(today, -(range - 1));
  const inRange = readings
    .filter((r) => SPOT_TYPES[r.type] === metric)
    .map((r) => ({ reading: r, day: istDayOf(r.measured_at) }))
    .filter((e) => e.day >= from && e.day <= today)
    .sort((a, b) => (a.reading.measured_at < b.reading.measured_at ? -1 : a.reading.measured_at > b.reading.measured_at ? 1 : 0));
  if (inRange.length === 0) return null;

  const points = inRange.map((e) => ({ day: e.day, value: e.reading.value }));
  const points2 =
    metric === "bp"
      ? inRange.map((e) => (e.reading.value2 !== null ? { day: e.day, value: e.reading.value2 } : null))
      : null;
  const unit = inRange[inRange.length - 1].reading.unit;
  const avg = average(points.map((p) => p.value));
  const last = inRange[inRange.length - 1];
  const kind = last.reading.type === "sugar_fasting" ? "fasting" : last.reading.type === "sugar_random" ? "random" : null;
  const latestText =
    metric === "bp" && last.reading.value2 !== null
      ? `${last.reading.value}/${last.reading.value2} ${last.reading.unit}`
      : `${last.reading.value} ${last.reading.unit}${kind ? ` (${kind})` : ""}`;
  // Fasting and random glucose are different measurements, so one average across both
  // would be a number that means nothing. The glucose label names the range only; the
  // latest reading still names its kind. Splitting the two kinds into separate series
  // is a product call for Piyush, not part of this fix.
  const label =
    metric === "glucose"
      ? `${SPOT_TITLES[metric]}, last ${range} days`
      : `${SPOT_TITLES[metric]}, last ${range} days, average ${Math.round(avg ?? 0)} ${unit}`;
  return {
    metric,
    title: SPOT_TITLES[metric],
    unit,
    points,
    points2,
    sentence: null,
    note: metric === "spo2" || metric === "bp" || metric === "glucose" ? TREND_DEVICE_NOTE : null,
    latest: {
      text: latestText,
      day: last.day,
      at: last.reading.measured_at,
      from: sourceLabel(last.reading.source, last.reading.device_name),
    },
    label,
  };
}

/**
 * The charts of the trends screen for one range, in the issue's order. A metric with no
 * reading inside the range is left out; an empty result is the screen's empty state.
 */
export function buildTrendCharts(
  rows: DailyActivityRow[],
  readings: DeviceSpotReading[],
  range: TrendRangeDays,
  today: string,
): TrendChartModel[] {
  const days = mergeActivityDays(rows, today);
  const charts: (TrendChartModel | null)[] = [
    dailyChart("steps", "Steps", "", days, range, today),
    dailyChart("resting_hr", "Resting heart rate", "bpm", days, range, today),
    dailyChart("sleep", "Sleep", "min", days, range, today),
    spotChart("spo2", readings, range, today),
    spotChart("bp", readings, range, today),
    spotChart("glucose", readings, range, today),
    spotChart("weight", readings, range, today),
    spotChart("heart_rate", readings, range, today),
  ];
  return charts.filter((c): c is TrendChartModel => c !== null);
}

// ---------- Lab result charts (issue #489) ----------
//
// The Reports tab charts one lab test's stored values (HbA1c today). The model is built
// here, next to the device chart models, so the screen only renders: points arrive in
// chronological order with their axis labels, the reference range the band draws, the
// headline sentence and the screen-reader texts. Every number and word comes from the
// stored rows — a value is placed against the bounds its own row states when it states
// both, otherwise by the flag the report stored, and a row with neither makes no range
// claim at all. An out-of-range value is always named in words ("Above range"), never
// carried by colour alone (brief #486, rule 4).

/** One stored lab value as the history query returns it (a row of `lab_values`). */
export interface LabValueRow {
  /** `YYYY-MM-DD` the test was measured on; null when the report carried no date. */
  measured_on: string | null;
  value: number | null;
  /** The flag the report itself stored (`low` / `normal` / `high`); anything else is unflagged. */
  flag: string | null;
  ref_low: number | null;
  ref_high: number | null;
  unit: string | null;
}

/** Where a value sits against a range; "unknown" makes no claim (see `labRangeStatus`). */
export type LabRangeStatus = "in" | "above" | "below" | "unknown";

export interface LabChartPoint {
  /** `YYYY-MM-DD` */
  day: string;
  /** "20 Oct", with the year on the first point and whenever the year changes ("20 Oct 2025"). */
  dateLabel: string;
  value: number;
  status: LabRangeStatus;
  /** "Above range" / "Below range"; null when the value sits in the range or no claim is made. */
  statusText: string | null;
  /** The screen-reader text of the point: the full date, the value and its range status. */
  a11yLabel: string;
}

export interface LabChartModel {
  title: string;
  unit: string;
  points: LabChartPoint[];
  /** The reference range the band draws (the newest row that states both bounds); null when none does. */
  refLow: number | null;
  refHigh: number | null;
  /** The one-line takeaway over the chart, built only from the stored numbers. */
  headline: string;
  /** The screen-reader summary of the whole chart. */
  label: string;
}

const LAB_MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LAB_MONTHS_FULL = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** A stored lab value without float noise: 7.2000000001 reads "7.2", 5 reads "5". */
export function formatLabValue(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function labDateParts(day: string): { d: number; m: number; y: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

/** "2025-10-20" → "20 October 2025" (the form sentences and screen readers use). */
function labFullDate(day: string): string {
  const parts = labDateParts(day);
  if (!parts) return day;
  return `${parts.d} ${LAB_MONTHS_FULL[parts.m - 1]} ${parts.y}`;
}

/** "%" is the one unit a screen reader should hear spelled out. */
function labA11yUnit(unit: string): string {
  return unit === "%" ? "percent" : unit;
}

/**
 * Where one value sits against a range, told truthfully. When the row states both of its
 * own bounds, the value is measured against those bounds. Otherwise the flag the report
 * stored decides. A row whose flag is missing or unrecognised and which states no bounds
 * makes no claim at all ("unknown") — it is never read as "in range".
 */
function labRangeStatus(r: LabValueRow & { value: number }): LabRangeStatus {
  if (r.ref_low !== null && r.ref_high !== null) {
    if (r.value > r.ref_high) return "above";
    if (r.value < r.ref_low) return "below";
    return "in";
  }
  if (r.flag === "high") return "above";
  if (r.flag === "low") return "below";
  if (r.flag === "normal") return "in";
  return "unknown";
}

/**
 * The chart model of one lab test's history, oldest first. Rows without a value or a date
 * cannot be placed on a time axis, so they stay out of the chart (they are still listed
 * with their report). Returns null when nothing can be charted — the screen's empty state.
 */
export function buildLabChart(
  rows: LabValueRow[],
  opts: { title: string; unit?: string },
): LabChartModel | null {
  const usable = rows
    .filter((r): r is LabValueRow & { measured_on: string; value: number } => r.value !== null && Boolean(r.measured_on))
    .sort((a, b) => (a.measured_on < b.measured_on ? -1 : a.measured_on > b.measured_on ? 1 : 0));
  if (usable.length === 0) return null;

  const unit = opts.unit ?? usable[usable.length - 1].unit ?? "";

  // The band states the range of the newest measurement that carries both bounds.
  let refLow: number | null = null;
  let refHigh: number | null = null;
  for (let i = usable.length - 1; i >= 0; i--) {
    const r = usable[i];
    if (r.ref_low !== null && r.ref_high !== null) {
      refLow = r.ref_low;
      refHigh = r.ref_high;
      break;
    }
  }
  const rangeText =
    refLow !== null && refHigh !== null ? `${formatLabValue(refLow)}–${formatLabValue(refHigh)}${unit}` : null;

  let previousYear: number | null = null;
  const points: LabChartPoint[] = usable.map((r) => {
    const parts = labDateParts(r.measured_on);
    const status = labRangeStatus(r);
    const statusText = status === "above" ? "Above range" : status === "below" ? "Below range" : null;
    const year = parts ? parts.y : null;
    const showYear = year !== null && year !== previousYear;
    previousYear = year;
    const dateLabel = parts
      ? `${parts.d} ${LAB_MONTHS_SHORT[parts.m - 1]}${showYear ? ` ${parts.y}` : ""}`
      : r.measured_on;
    const valueText = `${formatLabValue(r.value)}${unit ? ` ${labA11yUnit(unit)}` : ""}`;
    return {
      day: r.measured_on,
      dateLabel,
      value: r.value,
      status,
      statusText,
      a11yLabel: `${labFullDate(r.measured_on)}: ${valueText}${
        statusText ? `, ${statusText.toLowerCase()}` : status === "in" ? ", in range" : ""
      }`,
    };
  });

  const latest = points[points.length - 1];
  const latestText = `${formatLabValue(latest.value)}${unit}`;
  // The band belongs to the latest row itself only when that row states both bounds (it
  // is the newest row, so the backward search above stops at it). A status judged by an
  // older row's band — or by a flag against a range the row never stated — is not claimed
  // against the drawn band, and an "unknown" status makes no range claim at all.
  const latestRow = usable[usable.length - 1];
  const latestAgainstBand = latestRow.ref_low !== null && latestRow.ref_high !== null;
  const headline =
    latest.status === "unknown"
      ? `Latest: ${latestText} on ${labFullDate(latest.day)}.`
      : rangeText && latestAgainstBand
        ? `Latest: ${latestText} on ${labFullDate(latest.day)} — ${
            latest.status === "in" ? "in" : latest.status
          } the reference range (${rangeText}).`
        : `Latest: ${latestText} on ${labFullDate(latest.day)}${
            latest.statusText ? ` — ${latest.status} the range on its report` : ""
          }.`;

  const label =
    points.length === 1
      ? `${opts.title}, 1 reading, ${labFullDate(latest.day)}. ${headline}`
      : `${opts.title}, ${points.length} readings, ${labFullDate(points[0].day)} to ${labFullDate(latest.day)}. ${headline}`;

  return { title: opts.title, unit, points, refLow, refHigh, headline, label };
}
