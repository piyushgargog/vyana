// packages/shared/src/health/memory.ts
// The Health Memory Graph of a shared record (issue #237): the long view behind a share link —
// lab trends, vital lines, medicines over time and the last 30 days of doses. Pure functions:
// the server fetches the rows (capped, only for the scopes that are on) and passes `today`
// (the day in India) in, so every boundary below can be tested without a clock. The shape built
// here is the contracts' `ShareMemory` (#246): a scope that is off leaves its key out entirely.
// Owner: Vaibhav Parmar

import type { PrescriptionItem, ShareMemory, ShareScope } from "../contracts";
import { addDays, istDayOf, monthsAgo } from "./dates";

/** The parts of a record a share link can carry (the words of migration 0014 and the contracts). */
export const SHARE_SCOPES = ["labs", "vitals", "medicines", "adherence"] as const;

export function isShareScope(value: string): value is ShareScope {
  return (SHARE_SCOPES as readonly string[]).includes(value);
}

/** The caps of #237: at most this many lab tests, points per test, and months of history. */
export const MEMORY_LAB_TESTS = 24;
export const MEMORY_LAB_POINTS = 24;
export const MEMORY_LAB_MONTHS = 24;
export const MEMORY_VITAL_MONTHS = 12;
export const MEMORY_ADHERENCE_DAYS = 30;

/** One lab value as the server read it (a row of `lab_values`). */
export interface MemoryLabValue {
  test_name: string;
  value: number | null;
  unit: string | null;
  flag: string;
  ref_low: number | null;
  ref_high: number | null;
  measured_on: string | null;
}

/** One reading as the server read it (a row of `vitals`). */
export interface MemoryVital {
  type: string;
  value: number | null;
  value2: number | null;
  unit: string | null;
  measured_at: string;
  /** Where the reading came from (`manual`, `health_connect`, `healthkit`, `ble`); rows read before the column existed carry none and read as manual. */
  source?: string | null;
}

/** One medicine as the server read it (a row of `prescription_items`, whose check holds frequency to the prescription enum). */
export interface MemoryMedicineItem {
  medicine_name: string;
  strength: string | null;
  dose: string | null;
  frequency: PrescriptionItem["frequency"];
  /** The day the medicine was started, when the prescription says; `created_at` is only the fallback. */
  start_date: string | null;
  created_at: string;
  end_date: string | null;
}

/** One logged dose as the server read it (a row of `dose_logs`). */
export interface MemoryDoseLog {
  scheduled_for: string;
  status: string;
}

export interface MemorySources {
  labs: MemoryLabValue[];
  vitals: MemoryVital[];
  medicines: MemoryMedicineItem[];
  adherence: MemoryDoseLog[];
}

/** A lab flag as the shared page colours it; anything the database holds outside these reads as "unknown". */
export type MemoryLabFlag = "low" | "normal" | "high" | "unknown";

type LabTest = NonNullable<ShareMemory["labs"]>[number];
type VitalSeries = NonNullable<ShareMemory["vitals"]>[number];
type Medicine = NonNullable<ShareMemory["medicines"]>[number];
type Adherence = NonNullable<ShareMemory["adherence"]>;

/** A flag from the database as the contract holds it (the column's check already holds it to these four). */
function labFlag(flag: string): MemoryLabFlag {
  return flag === "low" || flag === "normal" || flag === "high" ? flag : "unknown";
}

function buildLabs(values: MemoryLabValue[], today: string): LabTest[] {
  const cutoff = monthsAgo(today, MEMORY_LAB_MONTHS);
  const byTest = new Map<string, MemoryLabValue[]>();
  for (const v of values) {
    // A point with no number cannot be drawn on the graph, so it is left out (contract #246).
    if (!v.measured_on || v.measured_on < cutoff || v.value === null) continue;
    const list = byTest.get(v.test_name) ?? [];
    list.push(v);
    byTest.set(v.test_name, list);
  }
  const tests: LabTest[] = [];
  for (const [test_name, rows] of byTest) {
    const sorted = [...rows].sort((a, b) => (a.measured_on! < b.measured_on! ? -1 : a.measured_on! > b.measured_on! ? 1 : 0));
    const kept = sorted.slice(-MEMORY_LAB_POINTS);
    // The reference range belongs to the test, not to a point: the latest reading that
    // carries one speaks for the test.
    const newestFirst = [...sorted].reverse();
    tests.push({
      test_name,
      unit: newestFirst.find((r) => r.unit)?.unit ?? null,
      ref_low: newestFirst.find((r) => r.ref_low !== null)?.ref_low ?? null,
      ref_high: newestFirst.find((r) => r.ref_high !== null)?.ref_high ?? null,
      points: kept.map((r) => ({ date: r.measured_on!, value: r.value!, flag: labFlag(r.flag) })),
    });
  }
  // The tests measured most recently come first; on a tie the name decides, so the order never
  // depends on the order the rows arrived in (the medicines sort below does the same).
  tests.sort((a, b) => {
    const aDate = a.points[a.points.length - 1].date;
    const bDate = b.points[b.points.length - 1].date;
    if (aDate !== bDate) return aDate < bDate ? 1 : -1;
    return a.test_name < b.test_name ? -1 : a.test_name > b.test_name ? 1 : 0;
  });
  return tests.slice(0, MEMORY_LAB_TESTS);
}

function buildVitals(vitals: MemoryVital[], today: string): VitalSeries[] {
  const cutoff = monthsAgo(today, MEMORY_VITAL_MONTHS);
  const byType = new Map<string, MemoryVital[]>();
  for (const v of vitals) {
    if (v.value === null || istDayOf(v.measured_at) < cutoff) continue;
    const list = byType.get(v.type) ?? [];
    list.push(v);
    byType.set(v.type, list);
  }
  const series: VitalSeries[] = [];
  for (const [type, rows] of byType) {
    const sorted = [...rows].sort((a, b) => (a.measured_at < b.measured_at ? -1 : a.measured_at > b.measured_at ? 1 : 0));
    series.push({
      type,
      unit: [...sorted].reverse().find((r) => r.unit)?.unit ?? null,
      // A reading the sync engine stored is marked as from a device (issue #328); a manual
      // reading carries no mark, so old payloads stay exactly as they were.
      points: sorted.map((r) => ({
        at: r.measured_at,
        value: r.value!,
        value2: r.value2,
        ...(r.source && r.source !== "manual" ? { from_device: true } : {}),
      })),
    });
  }
  // The series read most recently come first; on a tie the type decides, so the order never
  // depends on the order the rows arrived in.
  series.sort((a, b) => {
    const aAt = a.points[a.points.length - 1].at;
    const bAt = b.points[b.points.length - 1].at;
    if (aAt !== bAt) return aAt < bAt ? 1 : -1;
    return a.type < b.type ? -1 : a.type > b.type ? 1 : 0;
  });
  return series;
}

function buildMedicines(items: MemoryMedicineItem[], today: string): Medicine[] {
  // Current medicines, and ones that ended inside the vitals window, so the bars cover the
  // same stretch as the lines; anything older is history the timeline already tells.
  const cutoff = monthsAgo(today, MEMORY_VITAL_MONTHS);
  return items
    .filter((i) => !i.end_date || i.end_date >= cutoff)
    .map((i) => ({
      name: i.medicine_name,
      strength: i.strength,
      dose: i.dose,
      frequency: i.frequency,
      // The day the medicine started is what the prescription says (start_date); the day the
      // row was typed in is only the fallback, or a medicine taken for years would look new.
      start: i.start_date ?? istDayOf(i.created_at),
      end: i.end_date,
    }))
    // Start day, then name; on a full tie the order keeps going through the rest of the row
    // (strength, dose, frequency, end) until it is total, so the order never depends on the
    // order the rows arrived in. A bare 0 on a full tie would leave that to the input order,
    // because a stable sort keeps tied rows where they were. Null sorts before any string,
    // so a missing value and an empty one never collapse into the same key.
    .sort((a, b) => {
      const compareText = (x: string | null, y: string | null): number => {
        if (x === y) return 0;
        if (x === null) return -1;
        if (y === null) return 1;
        return x < y ? -1 : 1;
      };
      for (const [x, y] of [
        [a.start, b.start],
        [a.name, b.name],
        [a.strength, b.strength],
        [a.dose, b.dose],
        [a.frequency, b.frequency],
        [a.end, b.end],
      ] as const) {
        const cmp = compareText(x, y);
        if (cmp !== 0) return cmp;
      }
      return 0;
    });
}

function buildAdherence(logs: MemoryDoseLog[], today: string): Adherence {
  const days: Adherence["days"] = [];
  const byDate = new Map<string, Adherence["days"][number]>();
  for (let back = MEMORY_ADHERENCE_DAYS - 1; back >= 0; back--) {
    const day = { date: addDays(today, -back), taken: 0, missed: 0, skipped: 0 };
    days.push(day);
    byDate.set(day.date, day);
  }
  let taken = 0;
  let missed = 0;
  for (const log of logs) {
    const day = byDate.get(istDayOf(log.scheduled_for));
    if (!day) continue;
    if (log.status === "taken" || log.status === "missed" || log.status === "skipped") {
      day[log.status]++;
      if (log.status === "taken") taken++;
      if (log.status === "missed") missed++;
    }
  }
  // A skipped dose is a choice, so it is left out of the percent, the same rule computeAdherence
  // in db/queries/doses.ts documents; with nothing taken or missed the percentage is null.
  const due = taken + missed;
  return { days, percent_taken: due === 0 ? null : Math.round((taken / due) * 100) };
}

/**
 * Builds the memory of a shared record from its sources. Only the sections whose scope is on
 * are present in the result (the contract's shape), capped as above (labs: the last 24 months,
 * at most 24 tests of at most 24 points; vitals: the last 12 months; adherence: the last
 * 30 days, counted by the day in India).
 */
export function buildMemory(sources: MemorySources, scopes: readonly ShareScope[], today: string): ShareMemory {
  const on = new Set(scopes);
  const memory: ShareMemory = {};
  if (on.has("labs")) memory.labs = buildLabs(sources.labs, today);
  if (on.has("vitals")) memory.vitals = buildVitals(sources.vitals, today);
  if (on.has("medicines")) memory.medicines = buildMedicines(sources.medicines, today);
  if (on.has("adherence")) memory.adherence = buildAdherence(sources.adherence, today);
  return memory;
}
