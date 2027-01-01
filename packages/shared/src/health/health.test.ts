import { describe, expect, it } from "vitest";

import {
  addDays,
  atLocalTime,
  daysBetween,
  DAY_MS,
  findLastDone,
  formatLocalDate,
  getRefillStatus,
  getScheduledRefillStatus,
  isValidLocalDate,
  MAX_DOSE_REMINDERS,
  monthsAgo,
  nextIstMidnight,
  nextOccurrenceOfHour,
  parseDoseUnits,
  parseLocalDate,
  parseTimeOfDay,
  planDoseReminders,
  planFollowUpReminders,
  planRefillAlerts,
  sortPlanned,
  takenDosesCap,
  type DoseReminderItem,
  type RefillItem,
} from "./index";

// All dates are local, so the tests do not depend on the time zone of the machine.
const at = (day: number, hh: number, mm = 0) => new Date(2026, 9, day, hh, mm);

describe("dates", () => {
  it("adds days across month ends and counts calendar days", () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(addDays("2026-10-30", 3)).toBe("2026-11-02");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-10-12", "2026-10-15")).toBe(3);
    expect(daysBetween("2026-10-15", "2026-10-12")).toBe(-3);
    expect(formatLocalDate(parseLocalDate("2026-01-05"))).toBe("2026-01-05");
    expect(atLocalTime("2026-10-12", "21:30").getHours()).toBe(21);
  });

  it("clamps monthsAgo to the shorter month instead of rolling into the next one", () => {
    expect(monthsAgo("2026-03-31", 1)).toBe("2026-02-28");
    expect(monthsAgo("2024-03-31", 1)).toBe("2024-02-29"); // leap year
    expect(monthsAgo("2026-05-31", 3)).toBe("2026-02-28");
    expect(monthsAgo("2026-01-31", 1)).toBe("2025-12-31");
    expect(monthsAgo("2026-10-23", 24)).toBe("2024-10-23");
    expect(monthsAgo("2026-10-23", 0)).toBe("2026-10-23");
  });

  it("rejects malformed dates instead of rolling them over", () => {
    expect(() => parseLocalDate("2026-13-40")).toThrow(RangeError);
    expect(() => parseLocalDate("2026-02-30")).toThrow(RangeError);
    expect(() => parseLocalDate("ab-cd-ef")).toThrow(RangeError);
    expect(() => parseLocalDate("2026-02-29")).toThrow(RangeError); // 2026 is not a leap year
    expect(() => addDays("2026-13-40", 1)).toThrow(RangeError);
    expect(formatLocalDate(parseLocalDate("2024-02-29"))).toBe("2024-02-29");
    expect(isValidLocalDate("2026-10-12")).toBe(true);
    expect(isValidLocalDate("2026-13-40")).toBe(false);
    expect(isValidLocalDate("2026-02-30")).toBe(false);
    expect(isValidLocalDate("ab-cd-ef")).toBe(false);
    expect(isValidLocalDate("2026-2-3")).toBe(false);
  });

  it("rejects malformed times instead of rolling them over (#658)", () => {
    expect(parseTimeOfDay("09:00")).toEqual({ hours: 9, minutes: 0 });
    expect(parseTimeOfDay("00:00")).toEqual({ hours: 0, minutes: 0 });
    expect(parseTimeOfDay("23:59")).toEqual({ hours: 23, minutes: 59 });
    expect(parseTimeOfDay("99:99")).toBeNull();
    expect(parseTimeOfDay("24:00")).toBeNull();
    expect(parseTimeOfDay("ab:cd")).toBeNull();
    expect(parseTimeOfDay("9:00")).toBeNull();
    expect(() => atLocalTime("2026-10-12", "99:99")).toThrow(RangeError);
    expect(() => atLocalTime("2026-10-12", "24:00")).toThrow(RangeError);
    expect(() => atLocalTime("2026-10-12", "ab:cd")).toThrow(RangeError);
  });

  it("nextIstMidnight is the coming 00:00 in India, as a UTC instant", () => {
    // 2026-10-21 20:00 UTC is 2026-10-22 01:30 IST, so the reset is 2026-10-23 00:00 IST.
    expect(nextIstMidnight(new Date("2026-10-21T20:00:00.000Z"))).toBe("2026-10-22T18:30:00.000Z");
    // Exactly at midnight IST, the next reset is a full day away.
    expect(nextIstMidnight(new Date("2026-10-21T18:30:00.000Z"))).toBe("2026-10-22T18:30:00.000Z");
  });
});

describe("parseDoseUnits", () => {
  it("reads the number at the start of the dose", () => {
    expect(parseDoseUnits("1 tablet")).toBe(1);
    expect(parseDoseUnits("2 tablets")).toBe(2);
    expect(parseDoseUnits("5 ml")).toBe(5);
    expect(parseDoseUnits("0.5 tablet")).toBe(0.5);
    expect(parseDoseUnits("1/2 tablet")).toBe(0.5);
    expect(parseDoseUnits(" 2 puffs")).toBe(2);
  });

  it("counts a strength as 1, not as the number of units", () => {
    expect(parseDoseUnits("500 mg")).toBe(1);
    expect(parseDoseUnits("650mg")).toBe(1);
    expect(parseDoseUnits("40 mg OD")).toBe(1);
    expect(parseDoseUnits("0.25 mg")).toBe(1);
    expect(parseDoseUnits("500 mcg")).toBe(1);
    expect(parseDoseUnits("2 g")).toBe(1);
    expect(parseDoseUnits("10 IU")).toBe(1);
    expect(parseDoseUnits("5%")).toBe(1);
    expect(parseDoseUnits("1/2 mg")).toBe(1);
  });

  it("counts the number before a countable unit, with or without a space", () => {
    expect(parseDoseUnits("2 tablets")).toBe(2);
    expect(parseDoseUnits("2tab")).toBe(2);
    expect(parseDoseUnits("1 Capsule")).toBe(1);
    expect(parseDoseUnits("5ml")).toBe(5);
    expect(parseDoseUnits("10 ML")).toBe(10);
    expect(parseDoseUnits("2 puffs")).toBe(2);
    expect(parseDoseUnits("3 drops")).toBe(3);
    expect(parseDoseUnits("1 sachet")).toBe(1);
    expect(parseDoseUnits("2 tsp")).toBe(2);
    expect(parseDoseUnits("2 goli")).toBe(2);
    expect(parseDoseUnits("1 tablet (500 mg)")).toBe(1);
    expect(parseDoseUnits("2")).toBe(2);
  });

  it("reads a mixed fraction dose as the whole number plus the fraction", () => {
    expect(parseDoseUnits("1 1/2 tablets")).toBe(1.5);
    expect(parseDoseUnits("2 1/4 tablets")).toBe(2.25);
    expect(parseDoseUnits("1 1/2 tablet")).toBe(1.5);
    expect(parseDoseUnits("1 1/2 mg")).toBe(1); // a strength, not a count
  });

  it("counts a dose it cannot read as 1", () => {
    expect(parseDoseUnits(null)).toBe(1);
    expect(parseDoseUnits("")).toBe(1);
    expect(parseDoseUnits("as directed")).toBe(1);
    expect(parseDoseUnits("0 tablets")).toBe(1);
    expect(parseDoseUnits("1/0 tablet")).toBe(1);
  });
});

describe("takenDosesCap", () => {
  it("is the pack size over the units per dose, plus one of margin", () => {
    expect(takenDosesCap({ dose: "1 tablet", quantity_total: 10 })).toBe(11);
    expect(takenDosesCap({ dose: "2 tablets", quantity_total: 10 })).toBe(6);
    expect(takenDosesCap({ dose: "1/2 tablet", quantity_total: 10 })).toBe(21);
    expect(takenDosesCap({ dose: "500 mg", quantity_total: 30 })).toBe(31); // a strength counts as 1 unit
  });

  it("is null when the pack size is unknown, so no taken row is needed", () => {
    expect(takenDosesCap({ dose: "1 tablet", quantity_total: null })).toBeNull();
  });
});

describe("getRefillStatus", () => {
  const metformin: RefillItem = {
    id: "i-1",
    dose: "1 tablet",
    times: ["09:00", "21:00"],
    quantity_total: 30,
    refill_alert_days: 3,
    active: true,
    end_date: null,
  };
  const taken = (n: number, id = "i-1") => Array.from({ length: n }, () => ({ item_id: id, status: "taken" as const }));
  const today = at(12, 12);

  it("subtracts the taken doses and divides by the daily use", () => {
    expect(getRefillStatus(metformin, taken(10), today)).toEqual({ units_left: 20, days_left: 10, refill_due: false });
  });

  it("is due when the days left are within the alert days", () => {
    expect(getRefillStatus(metformin, taken(24), today)).toEqual({ units_left: 6, days_left: 3, refill_due: true });
    expect(getRefillStatus(metformin, taken(23), today)).toEqual({ units_left: 7, days_left: 3, refill_due: true });
    expect(getRefillStatus(metformin, taken(22), today)).toEqual({ units_left: 8, days_left: 4, refill_due: false });
  });

  it("counts only taken doses of this medicine", () => {
    const logs = [...taken(2), { item_id: "i-1", status: "missed" as const }, { item_id: "i-1", status: "skipped" as const }, ...taken(9, "other")];
    expect(getRefillStatus(metformin, logs, today).units_left).toBe(28);
  });

  it("uses the units per dose", () => {
    const syrup: RefillItem = { ...metformin, dose: "5 ml", times: ["08:00", "20:00"], quantity_total: 100 };
    expect(getRefillStatus(syrup, taken(6), today)).toEqual({ units_left: 70, days_left: 7, refill_due: false });
    const half: RefillItem = { ...metformin, dose: "1/2 tablet", times: ["09:00"], quantity_total: 10 };
    expect(getRefillStatus(half, taken(4), today)).toEqual({ units_left: 8, days_left: 16, refill_due: false });
  });

  it("is due and empty when everything was taken", () => {
    expect(getRefillStatus(metformin, taken(40), today)).toEqual({ units_left: 0, days_left: 0, refill_due: true });
  });

  it("knows nothing without the quantity dispensed", () => {
    expect(getRefillStatus({ ...metformin, quantity_total: null }, taken(5), today)).toEqual({ units_left: null, days_left: null, refill_due: false });
  });

  it("has no days left for an as-needed medicine, but is due when it is used up", () => {
    const dolo: RefillItem = { ...metformin, times: [], quantity_total: 10 };
    expect(getRefillStatus(dolo, taken(4), today)).toEqual({ units_left: 6, days_left: null, refill_due: false });
    expect(getRefillStatus(dolo, taken(10), today)).toEqual({ units_left: 0, days_left: null, refill_due: true });
  });

  it("does not ask to reorder a medicine that is switched off or whose course is over", () => {
    expect(getRefillStatus({ ...metformin, active: false }, taken(28), today).refill_due).toBe(false);
    expect(getRefillStatus({ ...metformin, end_date: "2026-10-10" }, taken(28), today).refill_due).toBe(false);
  });

  it("ignores a malformed end date instead of failing the whole status", () => {
    expect(getRefillStatus({ ...metformin, end_date: "2026-13-40" }, taken(28), today)).toEqual({
      units_left: 2,
      days_left: 1,
      refill_due: true,
    });
  });

  it("does not ask to reorder when the course ends before the pack would run out", () => {
    // 2 days left in the pack, the course ends in 1 day
    const finishing: RefillItem = { ...metformin, quantity_total: 8, end_date: "2026-10-13" };
    expect(getRefillStatus(finishing, taken(4), today)).toMatchObject({ days_left: 2, refill_due: false });
    // the same pack with the course running on is due
    expect(getRefillStatus({ ...finishing, end_date: "2026-11-30" }, taken(4), today).refill_due).toBe(true);
  });

  it("does not read a strength as a count (500 mg, 60 tablets, one dose taken)", () => {
    const strengthAsDose: RefillItem = { ...metformin, dose: "500 mg", times: ["09:00", "21:00"], quantity_total: 60 };
    expect(getRefillStatus(strengthAsDose, taken(1), today)).toEqual({ units_left: 59, days_left: 29, refill_due: false });
  });

  it("is due 2 days before running out, like the demo patient", () => {
    const demo: RefillItem = { ...metformin, quantity_total: 34 };
    expect(getRefillStatus(demo, taken(30), today)).toEqual({ units_left: 4, days_left: 2, refill_due: true });
  });
});

describe("getScheduledRefillStatus", () => {
  // 30 tablets, twice a day from 1 Oct 2026; "today" is 12 Oct, so 11 days of the
  // schedule have passed and 22 doses should have been taken.
  const item = {
    dose: "1 tablet",
    times: ["09:00", "21:00"],
    frequency: "BD",
    quantity_total: 30,
    start_date: "2026-10-01",
    end_date: null,
    refill_alert_days: 3,
    active: true,
  };
  const today = at(12, 12);

  it("agrees with the logged answer when every dose was logged", () => {
    const taken = Array.from({ length: 22 }, () => ({ item_id: "i-1", status: "taken" as const }));
    const logged = getRefillStatus({ id: "i-1", ...item }, taken, today);
    const scheduled = getScheduledRefillStatus(item, today);
    expect(scheduled).toMatchObject({ units_left: 8, days_left: 4, refill_due: false });
    expect(scheduled).toMatchObject(logged);
    expect(scheduled.refill_date).toBe("2026-10-16");
  });

  it("counts units per dose from the dose text, not one unit per dose", () => {
    // "2 tablets" twice a day, 12 tablets from today -> the pack lasts 3 days, not 6.
    const r = getScheduledRefillStatus(
      { ...item, dose: "2 tablets", quantity_total: 12, start_date: "2026-10-24" },
      new Date(2026, 9, 24, 12)
    );
    expect(r).toMatchObject({ units_left: 12, days_left: 3, refill_due: true });
    expect(r.refill_date).toBe("2026-10-27");
  });

  it("treats a strength dose like '500 mg' as one unit per dose", () => {
    const r = getScheduledRefillStatus({ ...item, dose: "500 mg" }, today);
    expect(r).toMatchObject({ units_left: 8, days_left: 4, refill_due: false });
  });

  it("handles fractional units per dose", () => {
    // "1/2 tablet" once a day, 7 tablets from today -> 14 days.
    const r = getScheduledRefillStatus(
      { ...item, dose: "1/2 tablet", times: ["09:00"], frequency: "OD", quantity_total: 7, start_date: "2026-10-24" },
      new Date(2026, 9, 24, 12)
    );
    expect(r).toMatchObject({ units_left: 7, days_left: 14, refill_due: false });
    expect(r.refill_date).toBe("2026-11-07");
  });

  it("never flags a paused course, a finished course, or one that ends before the pack runs out", () => {
    const due = { ...item, quantity_total: 8, start_date: "2026-10-11" }; // 3 days left on the schedule
    expect(getScheduledRefillStatus({ ...due, active: false }, today).refill_due).toBe(false);
    expect(getScheduledRefillStatus({ ...due, end_date: "2026-10-10" }, today).refill_due).toBe(false);
    expect(getScheduledRefillStatus({ ...due, end_date: "2026-10-13" }, today).refill_due).toBe(false);
    expect(getScheduledRefillStatus({ ...due, end_date: "2026-11-30" }, today).refill_due).toBe(true);
  });

  it("falls back to a 5-day alert window when refill_alert_days is null", () => {
    // Base item has 4 days left: outside its saved 3-day window, inside the 5-day fallback.
    // Without the fallback, null would compare as 0 and "refill soon" would never fire.
    expect(getScheduledRefillStatus({ ...item, refill_alert_days: null }, today)).toMatchObject({ days_left: 4, refill_due: true });
    expect(getScheduledRefillStatus({ ...item, refill_alert_days: 3 }, today).refill_due).toBe(false);
  });

  it("knows nothing without a quantity or a start date, and has no days for as-needed medicines", () => {
    expect(getScheduledRefillStatus({ ...item, quantity_total: null }, today)).toEqual({
      units_left: null,
      days_left: null,
      refill_due: false,
      refill_date: null,
    });
    expect(getScheduledRefillStatus({ ...item, start_date: "" }, today).days_left).toBeNull();
    const asNeeded = getScheduledRefillStatus({ ...item, times: [], frequency: "SOS" }, today);
    expect(asNeeded.days_left).toBeNull();
    expect(asNeeded.refill_date).toBeNull();
    expect(asNeeded.refill_due).toBe(false);
  });

  it("falls back to the frequency default when no times are saved", () => {
    // BD default is two slots a day, so 30 tablets from 1 Oct last 15 days.
    const r = getScheduledRefillStatus({ ...item, times: [] }, today);
    expect(r.days_left).toBe(4);
    expect(r.refill_date).toBe("2026-10-16");
  });
});

describe("planDoseReminders", () => {
  const bd: DoseReminderItem = {
    id: "i-1",
    medicine_name: "Metformin",
    strength: "500 mg",
    dose: "1 tablet",
    times: ["09:00", "21:00"],
    with_food: "after",
    start_date: "2026-10-01",
    end_date: null,
    active: true,
  };

  it("plans the doses still to come, nearest first, with a stable id", () => {
    const plan = planDoseReminders([bd], [], at(12, 10), { horizonDays: 1 });
    expect(plan.map((p) => p.id)).toEqual(["dose:i-1:2026-10-12T21:00", "dose:i-1:2026-10-13T09:00", "dose:i-1:2026-10-13T21:00"]);
    expect(plan[0]).toMatchObject({ kind: "dose", title: "Time for your medicine", body: "Your 21:00 dose is due. Tap to log it." });
    expect(plan[0].at.getTime()).toBe(at(12, 21).getTime());
    expect(plan[0].data).toMatchObject({ kind: "dose", item_id: "i-1" });
  });

  it("keeps the medicine name off the notification text unless asked, and still carries the id", () => {
    const [hidden] = planDoseReminders([bd], [], at(12, 10), { horizonDays: 0 });
    expect(`${hidden.title} ${hidden.body}`).not.toMatch(/Metformin|500 mg|tablet/);
    expect(hidden.data.item_id).toBe("i-1");
    const [shown] = planDoseReminders([bd], [], at(12, 10), { horizonDays: 0, showNames: true });
    expect(shown.body).toBe("Metformin 500 mg · 1 tablet · after food");
  });

  it("leaves out doses already logged as taken or skipped, but not missed ones", () => {
    const logs = [
      { item_id: "i-1", scheduled_for: at(12, 21, 5).toISOString(), status: "taken" as const },
      { item_id: "i-1", scheduled_for: at(13, 9).toISOString(), status: "skipped" as const },
      { item_id: "i-1", scheduled_for: at(13, 21).toISOString(), status: "missed" as const },
    ];
    const ids = planDoseReminders([bd], logs, at(12, 10), { horizonDays: 1 }).map((p) => p.id);
    expect(ids).toEqual(["dose:i-1:2026-10-13T21:00"]);
  });

  it("a taken log for a later dose does not silence the reminder for an earlier dose of the same medicine", () => {
    const twoDoses = { ...bd, times: ["09:00", "09:30"] };
    const laterLog = { item_id: "i-1", scheduled_for: at(12, 9, 30).toISOString(), status: "taken" as const };
    const ids = planDoseReminders([twoDoses], [laterLog], at(12, 8), { horizonDays: 0 }).map((p) => p.id);
    expect(ids).toEqual(["dose:i-1:2026-10-12T09:00"]);
  });

  it("an exact log belongs to its own dose when two doses are five minutes apart", () => {
    const twoDoses = { ...bd, times: ["09:00", "09:05"] };
    const laterLog = { item_id: "i-1", scheduled_for: at(12, 9, 5).toISOString(), status: "taken" as const };
    const ids = planDoseReminders([twoDoses], [laterLog], at(12, 8), { horizonDays: 0 }).map((p) => p.id);
    expect(ids).toEqual(["dose:i-1:2026-10-12T09:00"]);
  });

  it("a log half an hour from a dose no longer silences it", () => {
    const log = { item_id: "i-1", scheduled_for: at(12, 9, 30).toISOString(), status: "taken" as const };
    const ids = planDoseReminders([bd], [log], at(12, 8), { horizonDays: 0 }).map((p) => p.id);
    expect(ids).toEqual(["dose:i-1:2026-10-12T09:00", "dose:i-1:2026-10-12T21:00"]);
  });

  it("respects the start date, the end date, switched-off and as-needed medicines", () => {
    const now = at(12, 10);
    expect(planDoseReminders([{ ...bd, start_date: "2026-10-14" }], [], now, { horizonDays: 2 }).map((p) => p.id)[0]).toBe("dose:i-1:2026-10-14T09:00");
    expect(planDoseReminders([{ ...bd, end_date: "2026-10-12" }], [], now, { horizonDays: 5 })).toHaveLength(1);
    expect(planDoseReminders([{ ...bd, active: false }], [], now)).toHaveLength(0);
    expect(planDoseReminders([{ ...bd, times: [] }], [], now)).toHaveLength(0);
  });

  it("does not remind of a time that has passed or is within 5 seconds", () => {
    expect(planDoseReminders([bd], [], at(12, 21)).map((p) => p.id)[0]).toBe("dose:i-1:2026-10-13T09:00");
  });

  it("skips a malformed time instead of planning a reminder the phone cannot honour (#658)", () => {
    const plan = planDoseReminders([{ ...bd, times: ["21:00", "99:99", "ab:cd"] }], [], at(12, 10), { horizonDays: 0 });
    expect(plan.map((p) => p.id)).toEqual(["dose:i-1:2026-10-12T21:00"]);
  });

  it("caps the list so iOS keeps room for the other reminders", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ ...bd, id: `i-${i}`, times: ["08:00", "12:00", "16:00", "20:00"] }));
    const plan = planDoseReminders(many, [], at(12, 7));
    expect(plan).toHaveLength(MAX_DOSE_REMINDERS);
    expect(plan.map((p) => p.at.getTime())).toEqual([...plan.map((p) => p.at.getTime())].sort((a, b) => a - b));
  });
});

describe("planRefillAlerts", () => {
  const item = {
    id: "i-1",
    medicine_name: "Metformin",
    strength: "500 mg",
    dose: "1 tablet",
    times: ["09:00", "21:00"],
    quantity_total: 34,
    refill_alert_days: 3,
    active: true,
    end_date: null,
  };
  const taken = Array.from({ length: 30 }, () => ({ item_id: "i-1", status: "taken" as const }));

  it("alerts at 9:00 for a medicine that is due, naming the days left", () => {
    const [alert] = planRefillAlerts([item], taken, at(12, 12));
    expect(alert).toMatchObject({ id: "refill:i-1:2026-10-13", kind: "refill", title: "Time to reorder" });
    expect(alert.body).toBe("A medicine is running low. Tap to see which and order it again.");
    expect(planRefillAlerts([item], taken, at(12, 12), { showNames: true })[0].body).toBe("Metformin 500 mg: 2 days left. Tap to order it again.");
    expect(alert.at.getTime()).toBe(at(13, 9).getTime());
    expect(alert.data).toEqual({ kind: "refill", item_id: "i-1" });
  });

  it("alerts the same morning when it is still before 9:00", () => {
    expect(planRefillAlerts([item], taken, at(12, 7))[0].at.getTime()).toBe(at(12, 9).getTime());
  });

  it("says when it runs out today and when it is low", () => {
    const empty = Array.from({ length: 34 }, () => ({ item_id: "i-1", status: "taken" as const }));
    expect(planRefillAlerts([item], empty, at(12, 12), { showNames: true })[0].body).toContain("runs out today");
    const asNeeded = { ...item, times: [], quantity_total: 10 };
    const used = Array.from({ length: 10 }, () => ({ item_id: "i-1", status: "taken" as const }));
    expect(planRefillAlerts([asNeeded], used, at(12, 12), { showNames: true })[0].body).toContain("runs out today");
  });

  it("stays quiet for a medicine that is not due", () => {
    expect(planRefillAlerts([item], [], at(12, 12))).toEqual([]);
  });
});

describe("planFollowUpReminders", () => {
  const tests = [
    { test: "HbA1c", every_days: 90 },
    { test: "Lipid profile", every_days: 180 },
  ];

  it("is due every_days after the last measurement", () => {
    const plan = planFollowUpReminders("cp-1", tests, { hba1c: "2026-08-01" }, "2026-09-01", at(12, 12));
    const hba1c = plan.find((p) => p.id === "followup:cp-1:hba1c");
    expect(hba1c?.at.getTime()).toBe(at(30, 10).getTime()); // 2026-08-01 + 90 days = 2026-10-30
    expect(hba1c).toMatchObject({ kind: "follow_up", title: "Time for a check-up test" });
    expect(hba1c?.body).toBe("A check-up test from your care plan is due."); // no test name on a lock screen
    expect(planFollowUpReminders("cp-1", tests, {}, "2026-09-01", at(12, 12), { showNames: true })[0].body).toContain("is due");
    expect(hba1c?.data).toEqual({ kind: "follow_up", plan_id: "cp-1", test: "HbA1c" });
  });

  it("counts from the approval date when the test was never done", () => {
    const plan = planFollowUpReminders("cp-1", tests, {}, "2026-10-01", at(12, 12));
    expect(plan.find((p) => p.id === "followup:cp-1:lipid profile")?.at.getTime()).toBe(parseLocalDate(addDays("2026-10-01", 180)).setHours(10, 0, 0, 0));
  });

  it("reminds at the next 10:00 when the test is overdue", () => {
    const plan = planFollowUpReminders("cp-1", tests, { hba1c: "2026-01-01" }, "2026-01-01", at(12, 12));
    expect(plan.find((p) => p.id === "followup:cp-1:hba1c")?.at.getTime()).toBe(at(13, 10).getTime());
    const early = planFollowUpReminders("cp-1", tests, { hba1c: "2026-01-01" }, "2026-01-01", at(12, 8));
    expect(early.find((p) => p.id === "followup:cp-1:hba1c")?.at.getTime()).toBe(at(12, 10).getTime());
  });

  it("matches test names ignoring case and spaces, and skips a bad interval", () => {
    const plan = planFollowUpReminders("cp-1", [{ test: " hbA1C ", every_days: 30 }, { test: "x", every_days: 0 }], { hba1c: "2026-10-01" }, "2026-01-01", at(12, 12));
    expect(plan).toHaveLength(1);
    expect(plan[0].at.getTime()).toBe(at(31, 10).getTime());
  });

  it("skips a test whose last measurement date is malformed, and keeps the other tests", () => {
    const plan = planFollowUpReminders("cp-1", tests, { hba1c: "2026-13-40" }, "2026-09-01", at(12, 12));
    expect(plan.find((p) => p.id === "followup:cp-1:hba1c")).toBeUndefined();
    expect(plan.find((p) => p.id === "followup:cp-1:lipid profile")).not.toBeUndefined();
  });

  it("gives two case-variants of one test different ids, so neither replaces the other", () => {
    const plan = planFollowUpReminders(
      "cp-1",
      [
        { test: "HbA1c", every_days: 90 },
        { test: "HBA1C", every_days: 90 },
      ],
      {},
      "2026-01-01",
      at(12, 12),
    );
    expect(plan).toHaveLength(2);
    expect(new Set(plan.map((p) => p.id)).size).toBe(2);
  });
});

describe("findLastDone", () => {
  it("matches the short name of the plan to the long name of the lab", () => {
    const lastDone = { "glycated haemoglobin (hba1c)": "2026-08-01", "lipid profile - total cholesterol": "2026-07-01" };
    expect(findLastDone("HbA1c", lastDone)).toBe("2026-08-01");
    expect(findLastDone("Hb A1c", lastDone)).toBe("2026-08-01");
    expect(findLastDone("Total cholesterol", lastDone)).toBe("2026-07-01");
  });

  it("takes the latest date when several names match, and none when nothing does", () => {
    const lastDone = { hba1c: "2026-05-01", "glycated haemoglobin (hba1c)": "2026-08-01" };
    expect(findLastDone("hba1c", lastDone)).toBe("2026-08-01");
    expect(findLastDone("Vitamin D", lastDone)).toBeNull();
  });

  it("matches a three letter test name against the long lab name", () => {
    expect(findLastDone("TSH", { "thyroid stimulating hormone (tsh)": "2026-08-01" })).toBe("2026-08-01");
  });

  it("does not match on very short names", () => {
    expect(findLastDone("T3", { "free t3 hormone": "2026-08-01", t3: "2026-01-01" })).toBe("2026-01-01");
    expect(findLastDone("Fe", { ferritin: "2026-08-01" })).toBeNull();
  });

  it("is used by the follow-up reminders", () => {
    const plan = planFollowUpReminders("cp-1", [{ test: "HbA1c", every_days: 90 }], { "glycated haemoglobin (hba1c)": "2026-08-01" }, "2026-01-01", at(12, 12));
    expect(plan[0].at.getTime()).toBe(at(30, 10).getTime()); // 2026-08-01 + 90 days, not 2026-01-01 + 90
  });

  it("dates a TSH follow-up from the last measurement, not the approval date", () => {
    const plan = planFollowUpReminders("cp-1", [{ test: "TSH", every_days: 90 }], { "thyroid stimulating hormone (tsh)": "2026-08-01" }, "2026-01-01", at(12, 12));
    expect(plan[0].at.getTime()).toBe(at(30, 10).getTime()); // 2026-08-01 + 90 days, not 2026-01-01 + 90
  });
});

describe("helpers", () => {
  it("finds the next occurrence of an hour and merges lists by time", () => {
    expect(nextOccurrenceOfHour(at(12, 8), 9).getTime()).toBe(at(12, 9).getTime());
    expect(nextOccurrenceOfHour(at(12, 9), 9).getTime()).toBe(at(13, 9).getTime());
    const a = { id: "a", kind: "dose" as const, at: at(12, 20), title: "", body: "", data: {} };
    const b = { id: "b", kind: "refill" as const, at: at(12, 9), title: "", body: "", data: {} };
    expect(sortPlanned([a], [b]).map((p) => p.id)).toEqual(["b", "a"]);
  });
});
