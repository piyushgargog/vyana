import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmergencySosReq, EmergencySosRes, Hospital } from "@vyana/shared";
import { log } from "./log";
import { supabaseAdmin } from "./supabase-admin";
import { findNearbyHospitals } from "./web/overpass";

/**
 * SOS (SPEC §6). The ambulance status is SIMULATED until a real ambulance integration exists; the UI labels it.
 * Patients can't write emergency_requests themselves (RLS), so the server writes them with the admin client.
 */

const NEARBY_BUDGET_MS = 8000;
export const DISPATCHED_AFTER_MS = 20_000;
export const ARRIVING_AFTER_MS = 60_000;

/** A request in one of these states is still being handled; a repeat SOS returns it instead of opening a new one. */
const ACTIVE_SOS_STATUSES = ["requested", "dispatched", "arriving"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Nearby hospitals within the SOS time budget; an empty list on timeout or error (SOS must never fail). */
async function nearbyWithin(lat: number, lng: number, sb: SupabaseClient): Promise<{ area: string | null; hospitals: Hospital[] }> {
  const timeout = sleep(NEARBY_BUDGET_MS).then(() => ({ area: null, hospitals: [] as Hospital[] }));
  const lookup = findNearbyHospitals(lat, lng, sb).catch(() => ({ area: null, hospitals: [] as Hospital[] }));
  return Promise.race([lookup, timeout]);
}

export function smsBody(fullName: string | null, lat: number, lng: number): string {
  return `EMERGENCY: ${fullName?.trim() || "A Vyana user"} needs help. Location: https://maps.google.com/?q=${lat},${lng}. Sent from Vyana.`;
}

/**
 * The writes go through the admin client the route passes in: patients cannot write emergency_requests
 * themselves (RLS). The contacts read goes through the caller's own client.
 */
async function loadContacts(sb: SupabaseClient, patientId: string): Promise<{ name: string; phone: string }[]> {
  const { data } = await sb
    .from("emergency_contacts")
    .select("name, phone")
    .eq("patient_id", patientId);
  return ((data ?? []) as { name: string; phone: string }[]).map((c) => ({ name: c.name, phone: c.phone }));
}
export async function startSos(
  user: { id: string; fullName: string | null },
  sb: SupabaseClient,
  admin: SupabaseClient,
  body: EmergencySosReq,
): Promise<EmergencySosRes & { existing: boolean }> {
  // A repeat call while a request is still active returns that request: a double tap or a looping
  // client must never open a second emergency row, and a genuine second emergency is never hard
  // blocked with a 429. Only once the previous request is fully resolved does a call open a fresh row.
  const { data: priorRows } = await admin
    .from("emergency_requests")
    .select("id, status, eta_minutes, lat, lng, hospitals_json")
    .eq("patient_id", user.id);
  const active = ((priorRows ?? []) as { id: string; status: string; eta_minutes: number; lat: number; lng: number; hospitals_json: Hospital[] | null }[]).find((r) =>
    ACTIVE_SOS_STATUSES.includes(r.status),
  );
  if (active) {
    const contacts = await loadContacts(sb, user.id);
    return {
      request_id: active.id,
      status: active.status as EmergencySosRes["status"],
      eta_minutes: active.eta_minutes,
      hospitals: active.hospitals_json ?? [],
      contacts,
      sms_body: smsBody(user.fullName, active.lat, active.lng),
      existing: true,
    };
  }

  const eta = 8 + Math.floor(Math.random() * 8); // 8–15 min, simulated
  const { data: row, error } = await admin
    .from("emergency_requests")
    .insert({ patient_id: user.id, lat: body.lat, lng: body.lng, note: body.note ?? null, status: "requested", eta_minutes: eta })
    .select("id")
    .single();
  if (error || !row) throw error ?? new Error("emergency request not created");
  const requestId = (row as { id: string }).id;

  const [nearby, contacts] = await Promise.all([nearbyWithin(body.lat, body.lng, sb), loadContacts(sb, user.id)]);

  const { error: updateError } = await admin
    .from("emergency_requests")
    .update({ area: nearby.area, hospitals_json: nearby.hospitals })
    .eq("id", requestId);
  if (updateError) log({ event: "sos_update_failed" });

  return {
    request_id: requestId,
    status: "requested",
    eta_minutes: eta,
    hospitals: nearby.hospitals,
    contacts,
    sms_body: smsBody(user.fullName, body.lat, body.lng),
    existing: false,
  };
}

/**
 * Runs after the response (via `after()`): moves the request to "dispatched" and then "arriving", unless the
 * patient cancelled it meanwhile. Simulated.
 */
export async function simulateAmbulance(requestId: string, wait: (ms: number) => Promise<unknown> = sleep): Promise<void> {
  const admin = supabaseAdmin();
  await wait(DISPATCHED_AFTER_MS);
  await admin.from("emergency_requests").update({ status: "dispatched" }).eq("id", requestId).eq("status", "requested");
  await wait(ARRIVING_AFTER_MS - DISPATCHED_AFTER_MS);
  await admin.from("emergency_requests").update({ status: "arriving" }).eq("id", requestId).eq("status", "dispatched");
}
