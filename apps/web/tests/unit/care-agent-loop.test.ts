import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { istInstant } from "@vyana/shared";
import { runCareAgentLoop } from "@/lib/server/agent/loop";

type Row = Record<string, unknown>;

/**
 * A small in-memory stand-in for the parts of supabase-js the loop uses (the missed-doses fake,
 * extended with order/range/limit/not/insert and the expire_proposals rpc). The insert enforces
 * the table's real rule: one pending proposal per patient and dedupe key (migration 0017).
 */
function memoryDb(seed: Record<string, Row[]>) {
  const tables: Record<string, Row[]> = JSON.parse(JSON.stringify(seed));
  /** Rows each select returned per table, so a test can prove a read stayed bounded. */
  const reads: Record<string, number> = {};
  const table = (name: string) => (tables[name] ??= []);
  const time = (v: unknown) => new Date(String(v)).getTime();

  const client = {
    from(name: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let op: "select" | "insert" = "select";
      let inserts: Row[] = [];
      let orderCol: string | null = null;
      let slice: [number, number] | null = null;
      let limitN: number | null = null;
      const chain = {
        select: () => chain,
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), chain),
        in: (c: string, list: unknown[]) => (filters.push((r) => list.includes(r[c])), chain),
        not: (c: string, _op: string, v: unknown) => (filters.push((r) => r[c] !== v && r[c] !== undefined), chain),
        gt: (c: string, v: unknown) => (filters.push((r) => String(r[c]) > String(v)), chain),
        gte: (c: string, v: unknown) => (filters.push((r) => time(r[c]) >= time(v)), chain),
        order: (c: string) => ((orderCol = c), chain),
        range: (from: number, to: number) => ((slice = [from, to]), chain),
        limit: (n: number) => ((limitN = n), chain),
        insert: (rows: Row | Row[]) => ((op = "insert"), (inserts = Array.isArray(rows) ? rows : [rows]), chain),
        then: (resolve: (v: { data: Row[] | null; error: { code: string } | null }) => unknown) => {
          if (op === "insert") {
            for (const row of inserts) {
              const clash = table(name).some(
                (r) => r.patient_id === row.patient_id && r.dedupe_key === row.dedupe_key && r.status === "pending",
              );
              if (clash) return resolve({ data: null, error: { code: "23505" } });
            }
            table(name).push(...inserts.map((r) => ({ ...r })));
            return resolve({ data: inserts, error: null });
          }
          let rows = table(name).filter((r) => filters.every((f) => f(r)));
          if (orderCol) rows = [...rows].sort((a, b) => String(a[orderCol as string]).localeCompare(String(b[orderCol as string])));
          if (slice) rows = rows.slice(slice[0], slice[1] + 1);
          // PostgREST answers at most 1000 rows to a read with no explicit limit, so the fake
          // caps an unbounded read the same way: a loop read that does not page stops at 1000.
          rows = rows.slice(0, limitN ?? 1000);
          reads[name] = (reads[name] ?? 0) + rows.length;
          return resolve({ data: rows.map((r) => ({ ...r })), error: null });
        },
      };
      return chain;
    },
    rpc(fn: string) {
      // expire_proposals (0017): pending rows whose expiry has passed close, and it answers how many.
      if (fn !== "expire_proposals") throw new Error(`unknown rpc ${fn}`);
      let count = 0;
      for (const r of table("agent_proposals")) {
        if (r.status === "pending" && r.expires_at && time(r.expires_at) <= now.getTime()) {
          r.status = "expired";
          count += 1;
        }
      }
      return Promise.resolve({ data: count, error: null });
    },
  };
  return { sb: client as unknown as SupabaseClient, tables, table, reads };
}

const now = istInstant("2026-10-22", "10:30"); // India, so "today" in the loop is 2026-10-22

const takenLogs = (itemId: string, n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${itemId}-log-${String(i).padStart(4, "0")}`,
    item_id: itemId,
    scheduled_for: `2026-10-${String(10 + (i % 20)).padStart(2, "0")}T02:30:00.000Z`,
    status: "taken",
  }));

const refillItem = (over: Row = {}): Row => ({
  id: "i-1",
  patient_id: "p-1",
  medicine_name: "Zentrabol",
  strength: "10 mg",
  dose: "1 tablet",
  times: ["08:00"],
  quantity_total: 10,
  refill_alert_days: 3,
  active: true,
  end_date: null,
  ...over,
});

function world(extra: Record<string, Row[]> = {}) {
  return memoryDb({
    profiles: [
      { id: "p-1", role: "patient" },
      { id: "p-2", role: "patient" },
      { id: "d-1", role: "doctor" },
    ],
    prescription_items: [refillItem(), refillItem({ id: "i-9", patient_id: "p-2", quantity_total: 30 })],
    dose_logs: [...takenLogs("i-1", 8), ...takenLogs("i-9", 2)],
    care_links: [],
    care_plans: [],
    lab_values: [],
    agent_proposals: [],
    ...extra,
  });
}

describe("runCareAgentLoop", () => {
  it("writes one proposal for a refill that is due, and none for a patient with nothing due", async () => {
    const db = world();
    const result = await runCareAgentLoop(db.sb, now);
    expect(result).toEqual({ patients: 2, created: 1, expired: 0, capped: false });

    const rows = db.table("agent_proposals");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      patient_id: "p-1",
      kind: "refill_due",
      title: "Zentrabol may need a refill",
      status: "pending",
      rule_id: "refill-v1",
      dedupe_key: "refill:i-1:2026-10",
    });
    expect(rows[0].expires_at).toBe(new Date(now.getTime() + 7 * 86_400_000).toISOString());
  });

  it("a second run writes nothing again (the open proposal is seen)", async () => {
    const db = world();
    expect((await runCareAgentLoop(db.sb, now)).created).toBe(1);
    expect(await runCareAgentLoop(db.sb, now)).toEqual({ patients: 2, created: 0, expired: 0, capped: false });
    expect(db.table("agent_proposals")).toHaveLength(1);
  });

  it("an expired proposal is closed at the end of the run, and the next run may propose it again", async () => {
    const db = world({
      agent_proposals: [
        {
          patient_id: "p-1",
          kind: "refill_due",
          title: "Zentrabol may need a refill",
          reason: "About 2 days of this medicine are left.",
          payload: {},
          evidence: [],
          status: "pending",
          rule_id: "refill-v1",
          dedupe_key: "refill:i-1:2026-10",
          expires_at: "2026-10-20T00:00:00.000Z", // before the real clock too: the rpc closes it
        },
      ],
    });
    // The stale row is still pending while the rules run, so it blocks this run's insert...
    expect(await runCareAgentLoop(db.sb, now)).toEqual({ patients: 2, created: 0, expired: 1, capped: false });
    expect(db.table("agent_proposals")[0].status).toBe("expired");
    // ...and the run after that proposes it fresh.
    expect((await runCareAgentLoop(db.sb, now)).created).toBe(1);
    expect(db.table("agent_proposals")).toHaveLength(2);
  });

  it("proposes telling the caregiver when three doses were missed in a week and a caregiver is linked", async () => {
    const missed = ["2026-10-20", "2026-10-21", "2026-10-22"].map((d, i) => ({
      id: `missed-${i}`,
      item_id: "i-2",
      scheduled_for: `${d}T02:30:00.000Z`,
      status: "missed",
    }));
    const db = world({
      prescription_items: [refillItem({ id: "i-2", quantity_total: null })],
      dose_logs: missed,
      care_links: [{ patient_id: "p-1", caregiver_id: "c-1", status: "active" }],
    });
    const result = await runCareAgentLoop(db.sb, now);
    expect(result.created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({
      kind: "missed_dose_pattern",
      rule_id: "missed-v1",
      payload: { item_id: "i-2", missed: 3, suggest: "tell_caregiver" },
    });
  });

  it("proposes a lab re-check that is overdue, with the report as its evidence", async () => {
    const plan = {
      condition: "Diabetes",
      summary: "Keep the sugar steady.",
      do: [],
      dont: [],
      diet: { eat_more: [], limit: [], sample_day: [] },
      red_flags: [],
      follow_up_tests: [{ test: "HbA1c", every_days: 90 }],
      sources: [],
      language: "en",
    };
    const db = world({
      prescription_items: [],
      dose_logs: [],
      care_plans: [{ patient_id: "p-1", status: "approved", plan_json: plan }],
      lab_values: [{ id: "lab-0", patient_id: "p-1", test_name: "HbA1c", measured_on: "2026-06-01", report_id: "rep-1" }],
    });
    const result = await runCareAgentLoop(db.sb, now);
    expect(result.created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({
      kind: "lab_recheck",
      rule_id: "lab-v1",
      dedupe_key: "lab:hba1c:2026-08-30",
      evidence: [{ table: "lab_reports", id: "rep-1", label: "Last HbA1c result" }],
    });
  });

  it("a lab re-check cites the report of the test itself when another test was measured the same day", async () => {
    const plan = {
      condition: "Diabetes",
      summary: "Keep the sugar steady.",
      do: [],
      dont: [],
      diet: { eat_more: [], limit: [], sample_day: [] },
      red_flags: [],
      follow_up_tests: [{ test: "HbA1c", every_days: 90 }],
      sources: [],
      language: "en",
    };
    const db = world({
      prescription_items: [],
      dose_logs: [],
      care_plans: [{ id: "cp-1", patient_id: "p-1", status: "approved", plan_json: plan }],
      lab_values: [
        // The other test first: the old fallback took the first row measured that day.
        { id: "lv-1", patient_id: "p-1", test_name: "Total cholesterol", measured_on: "2026-06-01", report_id: "rep-other" },
        { id: "lv-2", patient_id: "p-1", test_name: "Glycated Haemoglobin (HbA1c)", measured_on: "2026-06-01", report_id: "rep-hba1c" },
      ],
    });
    const result = await runCareAgentLoop(db.sb, now);
    expect(result.created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({
      kind: "lab_recheck",
      evidence: [{ table: "lab_reports", id: "rep-hba1c", label: "Last HbA1c result" }],
    });
  });

  it("pages through every patient: 450 patients, three due refills, one proposal each, none on a second run", async () => {
    const profiles = Array.from({ length: 450 }, (_, i) => ({
      id: `p-${String(i).padStart(3, "0")}`,
      role: "patient",
    }));
    const due = [10, 250, 440];
    const db = world({
      profiles,
      prescription_items: due.map((n) =>
        refillItem({ id: `i-${n}`, patient_id: `p-${String(n).padStart(3, "0")}` }),
      ),
      dose_logs: due.flatMap((n) => takenLogs(`i-${n}`, 8)),
    });
    expect(await runCareAgentLoop(db.sb, now)).toEqual({ patients: 450, created: 3, expired: 0, capped: false });
    expect(db.table("agent_proposals").map((r) => r.patient_id).sort()).toEqual(["p-010", "p-250", "p-440"]);
    expect(await runCareAgentLoop(db.sb, now)).toEqual({ patients: 450, created: 0, expired: 0, capped: false });
  });

  it("counts old TAKEN doses for the refill (the pack is subtracted from all of them), so the alert is not late", async () => {
    const old = takenLogs("i-1", 8).map((l) => ({ ...l, scheduled_for: String(l.scheduled_for).replace("2026-10", "2026-09") }));
    const db = world({ dose_logs: old });
    expect((await runCareAgentLoop(db.sb, now)).created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({ kind: "refill_due" });
  });

  it("reads only the taken rows the refill count can still use, over years of taken logs", async () => {
    // A 10-tablet pack taken daily for three years: 1095 taken rows, the last fortnight
    // inside the missed-dose window.
    const years = Array.from({ length: 1095 }, (_, i) => ({
      id: `taken-${String(i).padStart(4, "0")}`,
      item_id: "i-1",
      scheduled_for: new Date(Date.UTC(2023, 9, 22) + i * 86_400_000).toISOString(),
      status: "taken",
    }));
    const db = world({ dose_logs: years });
    const result = await runCareAgentLoop(db.sb, now);
    expect(result.created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({ kind: "refill_due" });
    // The refill read is capped at the pack (10 tablets, 1 a dose, plus one of margin = 11 rows);
    // the missed-dose read only looks at the last 14 days. The loop never reads the years of rows.
    expect(db.reads["dose_logs"]).toBeLessThanOrEqual(11 + 14);
  });

  it("ignores missed doses older than 14 days for the missed-dose pattern", async () => {
    const missed = ["2026-09-01", "2026-09-02", "2026-09-03"].map((d, i) => ({
      id: `old-missed-${i}`,
      item_id: "i-2",
      scheduled_for: `${d}T02:30:00.000Z`,
      status: "missed",
    }));
    const db = world({
      prescription_items: [refillItem({ id: "i-2", quantity_total: null })],
      dose_logs: missed,
      care_links: [{ patient_id: "p-1", caregiver_id: "c-1", status: "active" }],
    });
    expect((await runCareAgentLoop(db.sb, now)).created).toBe(0);
  });

  it("two runs at the same moment write one proposal between them, and neither throws", async () => {
    // One run reads the open proposals before the other inserts, so the second insert meets the
    // table's unique index (23505) and is skipped instead of throwing. The counts are summed
    // because either run may be the one that writes, but exactly one proposal exists.
    const db = world();
    const [first, second] = await Promise.all([runCareAgentLoop(db.sb, now), runCareAgentLoop(db.sb, now)]);
    expect(first.created + second.created).toBe(1);
    expect(db.table("agent_proposals")).toHaveLength(1);
  });

  it("counts taken doses past the 1000-row page, so a long-used pack still alerts on time", async () => {
    // 2000 tablets, one a day, 1998 taken: 2 days left, inside the 3-day alert window. A
    // single unbounded read would stop at 1000 taken doses and see 1000 days left instead.
    const db = world({
      prescription_items: [refillItem({ quantity_total: 2000, refill_alert_days: 3 })],
      dose_logs: takenLogs("i-1", 1998),
    });
    const result = await runCareAgentLoop(db.sb, now);
    expect(result.created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({ kind: "refill_due", payload: { item_id: "i-1", days_left: 2 } });
  });

  it("still finds a follow-up test's latest result past the 1000-row page", async () => {
    const plan = {
      condition: "Diabetes",
      summary: "Keep the sugar steady.",
      do: [],
      dont: [],
      diet: { eat_more: [], limit: [], sample_day: [] },
      red_flags: [],
      follow_up_tests: [{ test: "HbA1c", every_days: 90 }],
      sources: [],
      language: "en",
    };
    // The overdue HbA1c row sorts after 1005 newer rows of other tests: a single unbounded
    // read would stop at 1000 and never see it, so no re-check would be proposed.
    const fillers = Array.from({ length: 1005 }, (_, i) => ({
      id: `lab-${String(i).padStart(4, "0")}`,
      patient_id: "p-1",
      test_name: "Filler",
      measured_on: "2026-10-01",
      report_id: `rep-f-${i}`,
    }));
    const db = world({
      prescription_items: [],
      dose_logs: [],
      care_plans: [{ patient_id: "p-1", status: "approved", plan_json: plan }],
      lab_values: [
        ...fillers,
        { id: "lab-1005", patient_id: "p-1", test_name: "HbA1c", measured_on: "2026-06-01", report_id: "rep-1" },
      ],
    });
    const result = await runCareAgentLoop(db.sb, now);
    expect(result.created).toBe(1);
    expect(db.table("agent_proposals")[0]).toMatchObject({
      kind: "lab_recheck",
      evidence: [{ table: "lab_reports", id: "rep-1", label: "Last HbA1c result" }],
    });
  });
});
