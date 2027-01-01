import { beforeEach, describe, expect, it, vi } from "vitest";
import { DoctorVerifyRes, currentRegistrationYear } from "@vyana/shared";
import { OTHER_USER_ID, USER_ID, VALID_TOKEN, db, fakeSupabaseModule, resetDb } from "../fixtures/fake-supabase";

vi.mock("@/lib/server/supabase-admin", () => fakeSupabaseModule);

const { POST } = await import("@/app/api/doctors/verify/route");

const post = (body: unknown, token = VALID_TOKEN) =>
  POST(
    new Request("http://localhost/api/doctors/verify", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
    undefined,
  );

/** Sends a body that is not JSON at all, to see which check answers first. */
const postRaw = (body: string, token = VALID_TOKEN) =>
  POST(
    new Request("http://localhost/api/doctors/verify", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
    }),
    undefined,
  );

const THIRD_DOCTOR_ID = "11111111-2222-4333-8444-555555555555";
const row = (id: string) => db.rows.doctors.find((d) => d.id === id) as Record<string, unknown>;
const asDoctor = () => Object.assign(db.rows.profiles[0], { role: "doctor", full_name: "Dr. Sneha Gupta" });
const asAdmin = () => Object.assign(db.rows.profiles[0], { role: "admin", full_name: "Admin" });

const send = { reg_no: "12345", state_council: "Delhi Medical Council", year_of_registration: 2011 };

beforeEach(() => {
  resetDb();
  asDoctor();
  db.rows.doctors = [
    { id: USER_ID, reg_no: "old-reg", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null },
  ];
});

describe("POST /api/doctors/verify", () => {
  it("saves a doctor's registration and leaves it pending for a manual check", async () => {
    const res = await post(send);
    expect(res.status).toBe(200);
    const body = DoctorVerifyRes.parse(await res.json());
    expect(body).toMatchObject({ status: "pending", match: null });
    expect(row(USER_ID)).toMatchObject({
      verification_status: "pending",
      reg_no: "12345",
      state_council: "Delhi Medical Council",
      year_of_registration: 2011,
      verified_at: null,
    });
    const json = row(USER_ID).verification_json as { method: string; submitted_at: string };
    expect(json.method).toBe("manual");
    expect(json.submitted_at).toBeTruthy();
  });

  it("keeps a verified doctor verified when they send the same number, council and year again", async () => {
    Object.assign(row(USER_ID), {
      reg_no: "12345",
      year_of_registration: 2011,
      verification_status: "verified",
      verified_at: "2026-01-01T00:00:00.000Z",
      verification_json: { method: "manual", checked_by: "an-admin" },
    });
    // The same registration written the way the register writes it: still the same number and council.
    const body = DoctorVerifyRes.parse(
      await (await post({ reg_no: "12-345", state_council: "Medical Council of Delhi", year_of_registration: 2011 })).json(),
    );
    expect(body.status).toBe("verified");
    expect(row(USER_ID).verification_status).toBe("verified");
    expect(row(USER_ID).verified_at).toBe("2026-01-01T00:00:00.000Z");
    expect(row(USER_ID).year_of_registration).toBe(2011);
  });

  it("sends a verified doctor back to pending when only the year changes", async () => {
    Object.assign(row(USER_ID), {
      reg_no: "12345",
      year_of_registration: 2011,
      verification_status: "verified",
      verified_at: "2026-01-01T00:00:00.000Z",
    });
    const body = DoctorVerifyRes.parse(
      await (await post({ reg_no: "12345", state_council: "Delhi Medical Council", year_of_registration: 2015 })).json(),
    );
    expect(body.status).toBe("pending");
    expect(row(USER_ID)).toMatchObject({ verification_status: "pending", year_of_registration: 2015, verified_at: null });
    const json = row(USER_ID).verification_json as { method: string; submitted_at: string };
    expect(json.method).toBe("manual");
    expect(json.submitted_at).toBeTruthy();
  });

  it("sends a verified doctor back to pending when the number changes", async () => {
    Object.assign(row(USER_ID), {
      reg_no: "12345",
      verification_status: "verified",
      verified_at: "2026-01-01T00:00:00.000Z",
    });
    const body = DoctorVerifyRes.parse(await (await post({ reg_no: "67890", state_council: "Delhi Medical Council" })).json());
    expect(body.status).toBe("pending");
    expect(row(USER_ID)).toMatchObject({ verification_status: "pending", reg_no: "67890", verified_at: null });
  });

  it("records an admin's approval with the values the admin typed", async () => {
    asAdmin();
    db.rows.doctors = [{ id: OTHER_USER_ID, reg_no: "claimed-1", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null }];
    const res = await post({
      doctor_id: OTHER_USER_ID,
      decision: "approve",
      reg_no: "DMC/2020/123",
      state_council: "Delhi Medical Council",
      year: 2020,
      note: "Found in the register.",
    });
    expect(res.status).toBe(200);
    const body = DoctorVerifyRes.parse(await res.json());
    expect(body.status).toBe("verified");
    const saved = row(OTHER_USER_ID);
    expect(saved).toMatchObject({
      verification_status: "verified",
      reg_no: "DMC/2020/123",
      state_council: "Delhi Medical Council",
      year_of_registration: 2020,
    });
    expect(saved.verified_at).toBeTruthy();
    const json = saved.verification_json as { method: string; checked_by: string; note: string };
    expect(json).toMatchObject({ method: "manual", checked_by: USER_ID, note: "Found in the register." });
  });

  it("stores the trimmed values on approve, spaces and all no longer kept (issue #641)", async () => {
    asAdmin();
    db.rows.doctors = [{ id: OTHER_USER_ID, reg_no: "claimed-1", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null }];
    const res = await post({
      doctor_id: OTHER_USER_ID,
      decision: "approve",
      reg_no: " DMC/2020/123 ",
      state_council: " Delhi Medical Council ",
      year: 2020,
      note: "Found in the register.",
    });
    expect(res.status).toBe(200);
    const body = DoctorVerifyRes.parse(await res.json());
    expect(body.status).toBe("verified");
    // Issue #641 supersedes #359's no-trim rule for these two fields: the contracts trim at
    // validation, so the row holds the trimmed values, not the surrounding spaces.
    expect(row(OTHER_USER_ID)).toMatchObject({ reg_no: "DMC/2020/123", state_council: "Delhi Medical Council" });
  });

  it("records an admin's rejection as failed and keeps the saved number", async () => {
    asAdmin();
    db.rows.doctors = [{ id: OTHER_USER_ID, reg_no: "claimed-1", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null }];
    const res = await post({
      doctor_id: OTHER_USER_ID,
      decision: "reject",
      reg_no: "not-in-the-register",
      state_council: "Delhi Medical Council",
      year: null,
      note: "No such entry.",
    });
    expect(res.status).toBe(200);
    const body = DoctorVerifyRes.parse(await res.json());
    expect(body.status).toBe("failed");
    expect(row(OTHER_USER_ID)).toMatchObject({ verification_status: "failed", reg_no: "claimed-1" });
  });

  it("clears verified_at when an admin rejects a doctor who was verified before", async () => {
    asAdmin();
    db.rows.doctors = [
      { id: OTHER_USER_ID, reg_no: "claimed-1", state_council: "Delhi Medical Council", verification_status: "verified", verified_at: "2026-01-01T00:00:00.000Z" },
    ];
    const res = await post({
      doctor_id: OTHER_USER_ID,
      decision: "reject",
      reg_no: "not-in-the-register",
      state_council: "Delhi Medical Council",
      year: null,
      note: "No such entry.",
    });
    expect(res.status).toBe(200);
    const body = DoctorVerifyRes.parse(await res.json());
    expect(body.status).toBe("failed");
    expect(row(OTHER_USER_ID)).toMatchObject({ verification_status: "failed", verified_at: null });
  });

  it("refuses to approve a number already verified on another account, and changes nothing", async () => {
    asAdmin();
    db.rows.doctors = [
      { id: OTHER_USER_ID, reg_no: "12345", state_council: "Delhi Medical Council", verification_status: "verified", verified_at: "2026-01-01T00:00:00.000Z" },
      { id: THIRD_DOCTOR_ID, reg_no: "waiting", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null },
    ];
    const res = await post({
      doctor_id: THIRD_DOCTOR_ID,
      decision: "approve",
      reg_no: "12 345",
      state_council: "Medical Council of Delhi",
      year: 2011,
      note: "Looks right.",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.message).toBe("This registration is already linked to another account.");
    expect(row(THIRD_DOCTOR_ID)).toMatchObject({ verification_status: "pending", reg_no: "waiting" });
    expect(row(OTHER_USER_ID)).toMatchObject({ verification_status: "verified", reg_no: "12345" });
  });

  it("answers the same message, not a server error, when the database guard refuses the approval", async () => {
    asAdmin();
    db.rows.doctors = [{ id: THIRD_DOCTOR_ID, reg_no: "waiting", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null }];
    db.failUpdate.add("doctors");
    const res = await post({ doctor_id: THIRD_DOCTOR_ID, decision: "approve", reg_no: "12345", state_council: "Delhi Medical Council", year: 2011, note: "ok" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("This registration is already linked to another account.");
    expect(row(THIRD_DOCTOR_ID)).toMatchObject({ verification_status: "pending" });
  });

  it("answers 404 when an admin checks a doctor who does not exist", async () => {
    asAdmin();
    db.rows.doctors = [];
    const res = await post({ doctor_id: OTHER_USER_ID, decision: "approve", reg_no: "1", state_council: "Delhi Medical Council", year: null, note: "checked" });
    expect(res.status).toBe(404);
  });

  it("is for doctors and admins only, with the body that fits the role", async () => {
    // A patient gets 403, whichever body they send.
    db.rows.profiles[0].role = "patient";
    expect((await post(send)).status).toBe(403);
    // The role is settled in the route, before the body is read: a patient is refused whatever the body holds.
    expect((await post({ reg_no: "", state_council: "x" })).status).toBe(403);
    expect((await post({ doctor_id: USER_ID, decision: "approve", reg_no: "1", state_council: "Delhi Medical Council", year: null, note: "" })).status).toBe(403);
    // A doctor who sends an admin's body gets 400: `decision` is not part of what a doctor sends.
    asDoctor();
    expect((await post({ doctor_id: USER_ID, decision: "approve", reg_no: "12345", state_council: "Delhi Medical Council", year: 2011, note: "" })).status).toBe(400);
    // An admin who sends a doctor's body gets 400: the admin fields are missing.
    asAdmin();
    expect((await post(send)).status).toBe(400);
    // No sign-in at all, and a broken doctor body.
    expect((await post(send, "")).status).toBe(401);
    asDoctor();
    expect((await post({ reg_no: "", state_council: "x" })).status).toBe(400);
    // The registration number is capped at 40 chars, like the admin check schema for the same column.
    expect((await post({ ...send, reg_no: "1".repeat(40) })).status).toBe(200);
    expect((await post({ ...send, reg_no: "1".repeat(41) })).status).toBe(400);
  });

  it("still refuses a doctor who sends a decision along with their own registration fields", async () => {
    // The decision check reads the body the route parsed, not a raw read (issue #666): a doctor body
    // carrying a decision is refused even when every doctor field is present, and nothing is saved.
    const res = await post({ ...send, decision: "approve" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("Only an admin can record a check. Send your registration number and state council.");
    expect(row(USER_ID).reg_no).toBe("old-reg");
  });

  it("rejects a registration year outside 1950 to the current year with 400 and saves nothing", async () => {
    const currentYear = currentRegistrationYear();
    // Same range as the admin's check (AdminDoctorCheckReq.year); junk years must not reach the database.
    for (const year of [0, 1890, 1949, currentYear + 1, 999999]) {
      const res = await post({ ...send, year_of_registration: year });
      expect(res.status).toBe(400);
    }
    expect(row(USER_ID).year_of_registration).toBeUndefined();
    // Boundary years are accepted like the admin path accepts them.
    expect((await post({ ...send, year_of_registration: 1950 })).status).toBe(200);
    expect((await post({ ...send, year_of_registration: currentYear })).status).toBe(200);
  });

  it("settles the role before reading the body: a patient gets 403 even with a body that is not JSON", async () => {
    // Before issue #359 the body was parsed first, so this answered 400 instead of 403.
    db.rows.profiles[0].role = "patient";
    expect((await postRaw("{not json")).status).toBe(403);
    // Roles that may use the route still get 400 for a body that is not JSON.
    asDoctor();
    expect((await postRaw("{not json")).status).toBe(400);
    asAdmin();
    expect((await postRaw("{not json")).status).toBe(400);
  });

  it("asks a doctor without a doctor profile to complete it first", async () => {
    db.rows.doctors = [];
    const res = await post(send);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("Complete your doctor profile first.");
  });

  it("never claims an automatic check: no register wording in the answer or the saved row", async () => {
    const res = await post(send);
    const text = JSON.stringify(await res.json()) + JSON.stringify(db.rows.doctors);
    expect(text).not.toContain("NMC");
    expect(text).not.toContain("verified automatically");
    asAdmin();
    db.rows.doctors = [{ id: OTHER_USER_ID, reg_no: "claimed-1", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null }];
    const adminRes = await post({ doctor_id: OTHER_USER_ID, decision: "approve", reg_no: "DMC/1", state_council: "Delhi Medical Council", year: 2001, note: "Checked by hand." });
    const adminText = JSON.stringify(await adminRes.json()) + JSON.stringify(db.rows.doctors);
    expect(adminText).not.toContain("NMC");
    expect(adminText).not.toContain("verified automatically");
    // The reject path writes text too (the saved row, the answer), so it gets the same check.
    db.rows.doctors = [{ id: OTHER_USER_ID, reg_no: "claimed-1", state_council: "Delhi Medical Council", verification_status: "pending", verified_at: null }];
    const rejectRes = await post({ doctor_id: OTHER_USER_ID, decision: "reject", reg_no: "not-in-the-register", state_council: "Delhi Medical Council", year: null, note: "Checked by hand." });
    const rejectBody = DoctorVerifyRes.parse(await rejectRes.json());
    expect(rejectBody.status).toBe("failed");
    const rejectText = JSON.stringify(rejectBody) + JSON.stringify(db.rows.doctors);
    expect(rejectText).not.toContain("NMC");
    expect(rejectText).not.toContain("verified automatically");
  });
});
