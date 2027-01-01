import "server-only";
import type { AdminDoctorCheckReq, DoctorVerifyReq, DoctorVerifyRes } from "@vyana/shared";
import type { AuthedUser } from "./auth";
import { councilKey, normalizeRegNo } from "./doctor-register";
import { badRequest, notFound } from "./errors";
import { log } from "./log";
import { supabaseAdmin } from "./supabase-admin";

/**
 * Doctor registration, checked by hand (issue #344). A doctor only sends their registration details and
 * stays `pending`; an admin looks the number up in the public register and approves or rejects. Nothing
 * is looked up or verified automatically.
 */

interface DoctorRow {
  id: string;
  reg_no: string | null;
  state_council: string | null;
  year_of_registration: number | null;
  verification_status: DoctorVerifyRes["status"];
}

/** True when the database refused a save as a duplicate (Postgres 23505) — here, the verified-registration guard of migration 0022. */
const isUniqueViolation = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";

/** PostgREST answers at most this many rows to a query with no explicit limit, silently. */
const PAGE_SIZE = 1000;

/** A doctor sends their registration details. Stays `pending` until an admin checks them. */
export async function submitDoctorRegistration({ sb, user }: AuthedUser, body: DoctorVerifyReq): Promise<DoctorVerifyRes> {
  const { data: doctor, error } = await sb
    .from("doctors")
    .select("id, reg_no, state_council, year_of_registration, verification_status")
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw error;
  if (!doctor) throw notFound("Complete your doctor profile first.");

  // Verification fields are guarded by trg_check_doctor_verification_update (migration 0002): only the server or an admin may set them.
  const admin = supabaseAdmin();
  const checkedAt = new Date().toISOString();
  const row = doctor as DoctorRow;
  // A verified doctor who sends the same number, council and year again keeps `verified`;
  // a change to any of the three re-opens the check (issue #344, as amended for issue #359).
  const unchanged =
    row.verification_status === "verified" &&
    normalizeRegNo(row.reg_no ?? "") === normalizeRegNo(body.reg_no) &&
    councilKey(row.state_council ?? "") === councilKey(body.state_council) &&
    (row.year_of_registration ?? null) === (body.year_of_registration ?? null);

  const patch: Record<string, unknown> = {
    reg_no: body.reg_no.trim(),
    state_council: body.state_council.trim(),
    year_of_registration: body.year_of_registration ?? null,
  };
  if (!unchanged) {
    Object.assign(patch, {
      verification_status: "pending",
      verification_json: { submitted_at: checkedAt, method: "manual" },
      verified_at: null,
    });
  }
  const { error: saveError } = await admin.from("doctors").update(patch).eq("id", user.id);
  if (saveError) throw saveError;

  const status: DoctorVerifyRes["status"] = unchanged ? "verified" : "pending";
  log({ event: "doctor_registration", status });
  return { status, match: null, checked_at: checkedAt };
}

/** Every verified doctor, in stable id order, one page at a time — the check below must see all of them, not just the first 1000. */
async function listVerifiedDoctors(admin: ReturnType<typeof supabaseAdmin>): Promise<DoctorRow[]> {
  const rows: DoctorRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await admin
      .from("doctors")
      .select("id, reg_no, state_council")
      .eq("verification_status", "verified")
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const part = (data ?? []) as DoctorRow[];
    rows.push(...part);
    if (part.length < PAGE_SIZE) return rows;
  }
}

/** An admin records the outcome of checking a doctor's registration in the public register by hand. */
export async function adminCheckDoctor({ user }: AuthedUser, body: AdminDoctorCheckReq): Promise<DoctorVerifyRes> {
  // Verification fields are guarded by trg_check_doctor_verification_update (migration 0002): only the server or an admin may set them.
  const admin = supabaseAdmin();
  const checkedAt = new Date().toISOString();

  const { data: doctor, error } = await admin.from("doctors").select("id").eq("id", body.doctor_id).maybeSingle();
  if (error) throw error;
  if (!doctor) throw notFound("This doctor was not found.");

  const verificationJson = { method: "manual", checked_by: user.id, checked_at: checkedAt, note: body.note };

  if (body.decision === "reject") {
    const { error: saveError } = await admin
      .from("doctors")
      .update({ verification_status: "failed", verified_at: null, verification_json: verificationJson })
      .eq("id", body.doctor_id);
    if (saveError) throw saveError;
    log({ event: "doctor_check", status: "failed" });
    return { status: "failed", match: null, checked_at: checkedAt };
  }

  // One registration, one account: a number already verified for another doctor cannot be approved again.
  // PostgREST answers at most 1000 rows to a query with no explicit limit, silently, so the read is
  // paged: past 1000 verified doctors the unpaged check went blind and the duplicate was approved
  // until the database guard refused it with a raw error instead of this plain message.
  const verifiedRows = await listVerifiedDoctors(admin);
  const taken = verifiedRows.some(
    (d) =>
      d.id !== body.doctor_id &&
      normalizeRegNo(d.reg_no ?? "") === normalizeRegNo(body.reg_no) &&
      councilKey(d.state_council ?? "") === councilKey(body.state_council),
  );
  if (taken) throw badRequest("This registration is already linked to another account.");

  const { error: saveError } = await admin
    .from("doctors")
    .update({
      verification_status: "verified",
      verified_at: checkedAt,
      // The admin-typed values, stored exactly as typed (issue #359); matching stays normalisation-based.
      reg_no: body.reg_no,
      state_council: body.state_council,
      year_of_registration: body.year,
      verification_json: verificationJson,
    })
    .eq("id", body.doctor_id);
  if (saveError) {
    // Two approvals of the same number at the same moment: the check above passed for both and the
    // database guard (migration 0022) refused this save. Same answer as the check above, not a server error.
    if (isUniqueViolation(saveError)) throw badRequest("This registration is already linked to another account.");
    throw saveError;
  }
  log({ event: "doctor_check", status: "verified" });
  return { status: "verified", match: null, checked_at: checkedAt };
}
