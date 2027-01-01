import "server-only";
import { NoObjectGeneratedError, Output, generateText, type ModelMessage } from "ai";
import type { z } from "zod";
import type { AiMeta, SourceLink } from "@vyana/shared";
import { upstream } from "./errors";
import { POOL_KEY, getModel, modelName, type DataClass, type ModelKind } from "./llm";
import { log } from "./log";
import { isLlmMock } from "./mock";
import { supabaseAdmin } from "./supabase-admin";

/**
 * Every AI call goes through `runAi` (DESIGN §10, PLAN §2A): structured output at temperature 0, one retry when
 * the output doesn't match the schema, and one `ai_runs` row per result. Routes never call the AI SDK directly.
 */

export type AiRunStatus = "ok" | "needs_review" | "rejected";

interface RunAiBase<T> {
  /** What this run is for, e.g. "rx_extract", "hospitals_nearby" (stored in ai_runs.feature). */
  feature: string;
  kind: ModelKind;
  /** "public" only when the call sends no patient data (public web pages, a condition name): any wired provider may answer it (ADR-056). Default "patient". */
  data?: DataClass;
  schema: z.ZodType<T>;
  system?: string;
  /** Versioned with the prompt file, e.g. "hospitals-nearby@1". */
  promptVersion: string;
  /** Pages the model was given; stored with the run. */
  sources: SourceLink[];
  userId: string | null;
  /** A storage path or a hash, never the content itself (DATABASE.md). */
  inputRef?: string;
  /** What `LLM_MOCK=1` returns instead of calling a model. */
  mock: T;
  /** The caller's verdict after its own checks (verbatim, citations, blocklists). Default "ok". */
  statusOf?: (object: T) => AiRunStatus;
}

export type RunAiInput<T> = RunAiBase<T> & ({ prompt: string; messages?: never } | { messages: ModelMessage[]; prompt?: never });

export interface RunAiResult<T> {
  object: T;
  ai: AiMeta;
  /** The ai_runs row, or null when it couldn't be written. */
  runId: string | null;
}

/** The one `AiMeta` stamp (issue #543): the run id is included only when the caller passes it (a run row exists). */
export function aiMeta(model: string, promptVersion: string, runId?: string | null): AiMeta {
  const meta: AiMeta = { model, prompt_version: promptVersion, generated_at: new Date().toISOString() };
  return runId === undefined ? meta : { ...meta, run_id: runId };
}

/** Sent to the user when the model's answer can't be used: never a half-guess (PLAN §2A rule 2). */
export const UNREADABLE_MESSAGE = "Couldn't read this. Please enter it manually.";

/** What a call cost: numbers and a provider name only, never a prompt or an answer (issue #342). */
export type AiUsage = { provider: string | null; input_tokens: number | null; output_tokens: number | null; latency_ms: number | null };

/** The provider of a model string: "groq:id" gives "groq", "fallback:nvidia:id" gives "nvidia", "mock" gives "mock". */
export function providerOf(model: string): string | null {
  const parts = model.split(":");
  const provider = parts[0] === "fallback" ? parts[1] : parts.length > 1 ? parts[0] : model;
  return provider && provider !== "none" ? provider : null;
}

async function generate<T>(input: RunAiInput<T>): Promise<{ object: T; fallback: string | null; tokens: Pick<AiUsage, "input_tokens" | "output_tokens"> }> {
  const call = () =>
    generateText({
      model: getModel(input.kind, { data: input.data ?? "patient" }),
      output: Output.object({ schema: input.schema }),
      temperature: 0,
      maxRetries: 1,
      ...(input.system ? { system: input.system } : {}),
      ...(input.messages ? { messages: input.messages } : { prompt: input.prompt as string }),
    });
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await call();
      const used = (result.providerMetadata?.[POOL_KEY] as { fallback?: string } | undefined)?.fallback;
      return { object: result.output as T, fallback: used ?? null, tokens: { input_tokens: result.usage?.inputTokens ?? null, output_tokens: result.usage?.outputTokens ?? null } };
    } catch (err) {
      if (NoObjectGeneratedError.isInstance(err) && attempt === 1) {
        log({ event: "ai_retry", feature: input.feature });
        continue;
      }
      if (NoObjectGeneratedError.isInstance(err)) throw upstream(UNREADABLE_MESSAGE);
      throw err;
    }
  }
}

type RunRecord = Pick<RunAiBase<unknown>, "feature" | "userId" | "promptVersion" | "inputRef" | "sources">;

/** Records one AI run. ai_runs lets a signed-in user update only status and report_note (migration 0002), so the server writes runs as admin. */
async function recordRun(input: RunRecord, model: string, object: unknown, status: AiRunStatus, usage?: AiUsage): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdmin()
      .from("ai_runs")
      .insert({
        user_id: input.userId,
        feature: input.feature,
        model,
        prompt_version: input.promptVersion,
        input_ref: input.inputRef ?? null,
        output_json: object,
        sources: input.sources,
        status,
        ...(usage ?? {}),
      })
      .select("id")
      .single();
    if (error) throw error;
    return (data as { id: string }).id;
  } catch {
    // Traceability must not break the feature; the failure is visible in the logs.
    log({ event: "ai_run_insert_failed", feature: input.feature });
    return null;
  }
}

/**
 * For streamed output (the assistant): the `ai_runs` row is created before streaming, so its id can go to the
 * client for "Report a mistake", then completed by `finishAiRun`.
 */
export async function startAiRun(input: RunRecord, kind: ModelKind): Promise<string | null> {
  return recordRun(input, modelName(kind), null, "ok");
}

export async function finishAiRun(
  runId: string | null,
  result: { output: unknown; sources: SourceLink[]; status: AiRunStatus; usage?: AiUsage; model?: string | null },
): Promise<void> {
  if (!runId) return;
  // The output and token counts are not columns a signed-in user may update (migration 0002), so this goes through the admin client.
  try {
    const { error } = await supabaseAdmin()
      .from("ai_runs")
      // `model` corrects the row when the stream fell back: startAiRun only knew the primary (ADR-056). An
      // explicit null clears it instead: no step of the stream succeeded, so no model answered the reply.
      .update({ output_json: result.output, sources: result.sources, status: result.status, ...(result.model !== undefined ? { model: result.model } : {}), ...(result.usage ?? {}) })
      .eq("id", runId);
    if (error) throw error;
  } catch {
    log({ event: "ai_run_update_failed" });
  }
}

export async function runAi<T>(input: RunAiInput<T>): Promise<RunAiResult<T>> {
  const started = Date.now();
  const configured = modelName(input.kind);
  const out = isLlmMock()
    ? { object: input.schema.parse(input.mock), fallback: null, tokens: { input_tokens: null, output_tokens: null } }
    : await generate(input);
  const object = out.object;
  // The model that actually answered (ADR-056): a fallback shows up in ai_runs as "fallback:<id>".
  const model = out.fallback ? `fallback:${out.fallback}` : configured;
  const status = input.statusOf?.(object) ?? "ok";
  const latency = Date.now() - started;
  const runId = await recordRun(input, model, object, status, { provider: providerOf(model), ...out.tokens, latency_ms: latency });
  log({ event: "ai_run", feature: input.feature, model, status, duration_ms: latency });
  return { object, ai: aiMeta(model, input.promptVersion, runId), runId };
}
