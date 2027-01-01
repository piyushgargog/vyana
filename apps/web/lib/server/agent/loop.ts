import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { CarePlan, findLastDone, istDayOf, takenDosesCap } from "@vyana/shared";
import { isUniqueViolation } from "../errors";
import {
  labRecheckRule,
  missedDosePatternRule,
  refillDueRule,
  type ProposalDraft,
} from "./rules";

/**
 * The care agent loop (issue #415): run the rules of `rules.ts` over every patient and write the
 * proposals they return. Rules decide; this loop only reads what they need, writes what they
 * answered, and closes what has expired. A model is never involved.
 *
 * One run pages through all patients by id, at most MAX_PAGES pages (a bounded run; `capped` says
 * when that stopped it). Counts only leave this module: no medicine name and
 * no health value is ever logged or returned.
 */

const PAGE = 200;
/** 50 pages of 200 = 10,000 patients a run. */
export const MAX_PAGES = 50;
/**
 * One PostgREST request answers at most 1000 rows, so no read in this loop may trust a single
 * request: every row read pages by the id cursor (the same shape as listPatients) until a page
 * comes back empty. A short page is not "done" — the server may clamp the limit below this —
 * only an empty page is.
 */
const ROW_PAGE = 1000;
/** The missed-dose rule looks at the last 7 days; 14 leaves room for the timezone edge and a late run. */
const LOG_WINDOW_DAYS = 14;
const CHUNK = 100;
const DAY_MS = 86_400_000;

/** The rule that wrote a proposal, in the versioned shape the table already uses (0017 tests). */
const RULE_IDS: Record<ProposalDraft["kind"], string> = {
  refill_due: "refill-v1",
  lab_recheck: "lab-v1",
  missed_dose_pattern: "missed-v1",
};

interface ItemRow {
  id: string;
  medicine_name: string;
  strength: string | null;
  dose: string | null;
  times: string[];
  quantity_total: number | null;
  refill_alert_days: number | null;
  active: boolean;
  end_date: string | null;
}

interface LogRow {
  id: string;
  item_id: string;
  scheduled_for: string;
  status: "taken" | "missed" | "skipped";
}

interface LabRow {
  id: string;
  test_name: string;
  measured_on: string;
  report_id: string;
}

const chunks = <T>(list: T[]): T[][] =>
  Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

/**
 * Every row of one filtered query, paged by the id cursor: the cursor only moves forward, so a
 * row is never skipped or repeated, and the loop ends only on an empty page. `id` is the tables'
 * primary key, so it is always present in the rows the query selects.
 */
async function readPaged<T extends { id: string }>(
  query: (cursor: string | null) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const { data, error } = await query(cursor);
    if (error) throw error;
    const rows = data ?? [];
    if (rows.length === 0) return out;
    out.push(...rows);
    const lastId = rows[rows.length - 1].id;
    if (typeof lastId !== "string" || lastId.length === 0) {
      throw new Error("care agent loop: a paged read returned a row without an id");
    }
    cursor = lastId;
  }
}

/** Runs a query for many ids, `CHUNK` ids per request (a long `in (...)` list overflows a URL), and joins the rows. */
async function readChunked<T extends { id: string }>(
  ids: string[],
  query: (part: string[], cursor: string | null) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks(ids)) {
    out.push(...(await readPaged((cursor) => query(part, cursor))));
  }
  return out;
}

/**
 * The patients of one run: every patient, paged by a cursor on the last id seen (`id > lastId`,
 * ordered by id, so no page is skipped or repeated). A hard cap of MAX_PAGES pages keeps one run
 * from running forever; `capped` says the cap stopped it with patients still unread.
 */
async function listPatients(sb: SupabaseClient): Promise<{ ids: string[]; capped: boolean }> {
  const ids: string[] = [];
  let lastId: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let query = sb.from("profiles").select("id").eq("role", "patient");
    if (lastId !== null) query = query.gt("id", lastId);
    const { data, error } = await query.order("id").limit(PAGE);
    if (error) throw error;
    const rows = data ?? [];
    ids.push(...rows.map((r) => r.id as string));
    if (rows.length < PAGE) return { ids, capped: false };
    lastId = rows[rows.length - 1].id as string;
  }
  return { ids, capped: true };
}

/**
 * The last time a follow-up test was measured, and the report that holds that result (the rule's
 * evidence). The date is matched the way the reminders match it (`findLastDone`: names compare
 * ignoring case, spaces and punctuation); the report is the row that produced that date, matched
 * the same way, not the first row measured that day — two tests measured the same day must not
 * cite each other's report.
 */
function lastLab(test: string, rows: LabRow[]): { date: string; reportId: string | null } | null {
  const byName: Record<string, string> = {};
  for (const r of rows) {
    const key = r.test_name.toLowerCase();
    if (!byName[key] || r.measured_on > byName[key]) byName[key] = r.measured_on;
  }
  const date = findLastDone(test, byName);
  if (date === null) return null;
  const onThatDate = rows.filter((r) => r.measured_on === date);
  const exact = onThatDate.find((r) => r.test_name.toLowerCase() === test.toLowerCase());
  // The row that produced the date, asked of the same matcher: a plan "HbA1c" is "Glycated
  // Haemoglobin (HbA1c)" in the report, and reusing `findLastDone` keeps the date and the
  // report from diverging if the match rule changes.
  const matched = onThatDate.find((r) => findLastDone(test, { [r.test_name.toLowerCase()]: r.measured_on }) === date);
  return { date, reportId: (exact ?? matched ?? onThatDate[0])?.report_id ?? null };
}

/** Every draft the three rules return for one patient, from only the rows they need. */
async function draftsForPatient(
  sb: SupabaseClient,
  patientId: string,
  today: string,
  now: Date,
): Promise<ProposalDraft[]> {
  const { data: itemData, error: itemError } = await sb
    .from("prescription_items")
    .select("id, medicine_name, strength, dose, times, quantity_total, refill_alert_days, active, end_date")
    .eq("patient_id", patientId)
    .eq("active", true);
  if (itemError) throw itemError;
  const items = (itemData ?? []) as ItemRow[];

  // Two reads of the dose log, because the rules ask different questions:
  // - missed doses: only the last 14 days (the rule looks at 7; 14 leaves room for the timezone edge and a late run);
  // - refill: the taken doses of the active pack, because the rule subtracts them from the pack size. A 14 day
  //   window would count too few, show more days left than there are, and the refill alert would come late.
  //   The read is capped per item at takenDosesCap: once the taken count reaches the pack size the units
  //   left are zero, so rows past the cap cannot change the answer, and an item with no pack size needs
  //   no taken row at all (the refill rule never fires for it). Both reads page past PostgREST's 1000-row cap.
  const itemIds = items.map((i) => i.id);
  const since = new Date(now.getTime() - LOG_WINDOW_DAYS * DAY_MS).toISOString();
  const logs =
    items.length === 0
      ? []
      : await readChunked<LogRow>(itemIds, (part, cursor) => {
          let query = sb
            .from("dose_logs")
            .select("id, item_id, scheduled_for, status")
            .in("item_id", part)
            .gte("scheduled_for", since);
          if (cursor !== null) query = query.gt("id", cursor);
          return query.order("id").limit(ROW_PAGE);
        });
  const takenLogs: LogRow[] = [];
  for (const item of items) {
    const cap = takenDosesCap(item);
    if (cap === null) continue;
    let cursor: string | null = null;
    let read = 0;
    while (read < cap) {
      let query = sb
        .from("dose_logs")
        .select("id, item_id, scheduled_for, status")
        .eq("item_id", item.id)
        .eq("status", "taken");
      if (cursor !== null) query = query.gt("id", cursor);
      const { data, error } = await query.order("id").limit(Math.min(ROW_PAGE, cap - read));
      if (error) throw error;
      const rows = (data ?? []) as LogRow[];
      if (rows.length === 0) break;
      takenLogs.push(...rows);
      read += rows.length;
      cursor = rows[rows.length - 1].id;
    }
  }
  const logsOf = (itemId: string) => logs.filter((l) => l.item_id === itemId);
  const takenOf = (itemId: string) => takenLogs.filter((l) => l.item_id === itemId);

  const { data: linkData, error: linkError } = await sb
    .from("care_links")
    .select("caregiver_id")
    .eq("patient_id", patientId)
    .eq("status", "active")
    .limit(1);
  if (linkError) throw linkError;
  const hasCaregiver = (linkData ?? []).length > 0;

  const drafts: ProposalDraft[] = [];
  for (const item of items) {
    const refill = refillDueRule({ today, item, doseLogs: takenOf(item.id) });
    if (refill) drafts.push(refill);
    const missed = missedDosePatternRule({
      today,
      itemId: item.id,
      medicineName: item.medicine_name,
      logs: logsOf(item.id),
      hasCaregiver,
    });
    if (missed) drafts.push(missed);
  }

  const { data: planData, error: planError } = await sb
    .from("care_plans")
    .select("plan_json")
    .eq("patient_id", patientId)
    .eq("status", "approved");
  if (planError) throw planError;
  const followUps = (planData ?? []).flatMap((row) => {
    const parsed = CarePlan.safeParse(row.plan_json);
    return parsed.success ? parsed.data.follow_up_tests : [];
  });
  if (followUps.length > 0) {
    // Paged like the dose reads: one unbounded request would silently drop rows past the
    // server's cap, and the dropped row could be the newest result of a follow-up test — a
    // lab re-check proposed for a test that was already repeated.
    const labRows = await readPaged<LabRow>((cursor) => {
      let query = sb
        .from("lab_values")
        .select("id, test_name, measured_on, report_id")
        .eq("patient_id", patientId)
        .not("measured_on", "is", null);
      if (cursor !== null) query = query.gt("id", cursor);
      return query.order("id").limit(ROW_PAGE);
    });
    for (const followUp of followUps) {
      const last = lastLab(followUp.test, labRows);
      const draft = labRecheckRule({
        today,
        followUp,
        lastMeasuredOn: last?.date ?? null,
        reportId: last?.reportId ?? null,
      });
      if (draft) drafts.push(draft);
    }
  }
  return drafts;
}

export interface CareAgentLoopResult {
  /** Patients looked at this run. */
  patients: number;
  /** Proposals written this run. */
  created: number;
  /** Open proposals the database closed as expired at the end of the run. */
  expired: number;
  /** True when the page cap stopped the run before every patient was read. */
  capped: boolean;
}

/**
 * One loop run: for each patient, ask the rules, insert each draft that has no open proposal
 * with the same dedupe key (the table's partial unique index is the backstop if two runs race),
 * then let `expire_proposals()` close what has run out.
 */
export async function runCareAgentLoop(sb: SupabaseClient, now: Date = new Date()): Promise<CareAgentLoopResult> {
  const today = istDayOf(now.toISOString());
  const { ids: patientIds, capped } = await listPatients(sb);
  let created = 0;

  for (const patientId of patientIds) {
    const drafts = await draftsForPatient(sb, patientId, today, now);
    if (drafts.length === 0) continue;

    const { data: openData, error: openError } = await sb
      .from("agent_proposals")
      .select("dedupe_key")
      .eq("patient_id", patientId)
      .eq("status", "pending");
    if (openError) throw openError;
    const open = new Set((openData ?? []).map((r) => r.dedupe_key as string | null));

    for (const draft of drafts) {
      if (open.has(draft.dedupe_key)) continue;
      const { error } = await sb.from("agent_proposals").insert({
        patient_id: patientId,
        kind: draft.kind,
        title: draft.title,
        reason: draft.reason,
        payload: draft.payload,
        evidence: draft.evidence,
        status: "pending",
        rule_id: RULE_IDS[draft.kind],
        dedupe_key: draft.dedupe_key,
        expires_at: new Date(now.getTime() + draft.expires_in_days * DAY_MS).toISOString(),
      });
      if (error) {
        // A proposal with this key was written between the read and this insert (a second run
        // at the same moment): the unique index refused it, which is the dedupe working.
        if (isUniqueViolation(error)) continue;
        throw error;
      }
      open.add(draft.dedupe_key);
      created += 1;
    }
  }

  const { data: expiredCount, error: expireError } = await sb.rpc("expire_proposals");
  if (expireError) throw expireError;

  return { patients: patientIds.length, created, expired: typeof expiredCount === "number" ? expiredCount : 0, capped };
}
