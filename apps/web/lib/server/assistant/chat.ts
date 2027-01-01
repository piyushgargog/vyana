import "server-only";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  toUIMessageStream,
  type LanguageModel,
  type ModelMessage,
  type UIMessageChunk,
} from "ai";
import type { ChatBody } from "@vyana/shared";
import { finishAiRun, providerOf, startAiRun } from "../ai";
import type { AuthedUser } from "../auth";
import { badRequest, notFound } from "../errors";
import { resolveLanguage } from "../language";
import { getModel, isLlmMock, modelName, streamStepsOf } from "../llm";
import { log } from "../log";
import { findDosePatterns } from "../safety/blocklists";
import { BRAND_SALTS } from "../safety/brand-salts";
import { matchRedFlags } from "../safety/red-flags";
import { knownNamesOf, redact } from "../safety/redact";
import { ReplyGuard } from "./guard";
import { scriptedAssistantModel } from "./mock-model";
import { ASSISTANT_PROMPT_VERSION, EMERGENCY_NOTICE, assistantSystemPrompt } from "./system-prompt";
import { assistantTools } from "./tools";

/** The assistant chat (SPEC Â§11, PLAN Â§6.4, ADR-043). */

const HISTORY = 20;
const MAX_TEXT = 4_000;
/**
 * The history sent to the model is cut to this many characters (about 1,500 tokens), newest turns first. Patient data may
 * only go to Groq, whose free tier refuses a request over 8,000 tokens (413) and a tool loop sends the history again at
 * every step, so a long chat would otherwise fail on every key.
 */
const HISTORY_CHARS = 6_000;
/** Separates messages while the whole history is redacted in one pass (one placeholder per person). */
const SEPARATOR = "\n\nâž\n\n";
/**
 * Words that put a bare change or quantity word next to a medicine: dose words, medicine forms, and the brand and salt
 * names the interaction table already verifies (`pnpm verify:brands`). A medicine the table does not list cannot anchor
 * a bare change word, so the strong signals above stay the backstop for those.
 */
const DOSE_ANCHOR = new Set<string>([
  "dose",
  "dosage",
  "medicine",
  "medicines",
  "meds",
  "tablet",
  "tablets",
  "capsule",
  "capsules",
  "pill",
  "pills",
  "injection",
  "insulin",
  "syrup",
  "drop",
  "drops",
  "dawai",
  "à¤¦à¤µà¤¾",
  "à¤¦à¤µà¤¾à¤ˆ",
  "goli",
  "à¤—à¥‹à¤²à¥€",
  "à¤—à¥‹à¤²à¤¿à¤¯à¤¾à¤‚",
  "goliyan",
  "mg",
  "ml",
  "unit",
  "units",
  ...BRAND_SALTS.flatMap((b) => [...b.salts, ...(b.match.includes(" ") ? [] : [b.match])]),
]);

/** Bare change or quantity words: on their own they also match walking, sugar and time, so they need a medicine nearby. */
const WEAK_DOSE_WORD = new Set([
  "double",
  "skip",
  "halve",
  "increase",
  "reduce",
  "kitna",
  "kitne",
  "kitni",
  "badha",
  "chhod",
  "à¤•à¤¿à¤¤à¤¨à¥€",
  "à¤•à¤¿à¤¤à¤¨à¤¾",
  "à¤–à¥à¤°à¤¾à¤•",
]);

/** Words, keeping Devanagari vowel signs attached (they are marks, not letters). */
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
/** How far a bare change or quantity word may sit from a medicine word and still count. */
const ANCHOR_WINDOW = 5;

/** A bare change or quantity word within a few words of a medicine word. */
function hasWeakDoseWordNearMedicine(q: string): boolean {
  const words = q.toLowerCase().match(WORD) ?? [];
  const anchors: number[] = [];
  words.forEach((w, i) => {
    if (DOSE_ANCHOR.has(w)) anchors.push(i);
  });
  if (anchors.length === 0) return false;
  for (let i = 0; i < words.length; i++) {
    const weak = WEAK_DOSE_WORD.has(words[i]) || (words[i] === "kam" && words[i + 1] === "kar");
    if (!weak) continue;
    if (anchors.some((a) => Math.abs(a - i) <= ANCHOR_WINDOW)) return true;
  }
  return false;
}

/** The question asks how much or how often to take a medicine, or whether to change it (ADR-065). */
export const isDoseQuestion = (q: string): boolean => {
  // "What does dose mean?" asks for a definition, not about the patient's dose.
  if (/\bwhat does (?:the |a )?(?:dose|dosage) mean\b/i.test(q)) return false;
  return (
    findDosePatterns(q).length > 0 ||
    /\b(?:how (?:much|many)|what dose|dosage|dose|stop taking|take (?:\d|two|three|half)|instead of \d)\b/iu.test(q) ||
    hasWeakDoseWordNearMedicine(q)
  );
};

const SAFE_ERROR = "The answer could not be finished. Please try again.";

type Turn = { role: "user" | "assistant"; text: string };

/** Only the text of the last 20 user/assistant messages; tool, file and data parts from the client are ignored. */
export function historyFrom(messages: ChatBody["messages"]): Turn[] {
  const turns = messages
    .filter((m): m is typeof m & { role: Turn["role"] } => m.role === "user" || m.role === "assistant")
    .slice(-HISTORY)
    .map((m) => ({ role: m.role, text: m.parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("").trim() }))
    .filter((t) => t.text.length > 0);
  const last = turns.at(-1);
  if (!last || last.role !== "user" || messages.at(-1)?.role !== "user") throw badRequest("The last message must be a question from the user.");
  if (turns.some((t) => t.text.length > MAX_TEXT)) throw badRequest(`A message can be at most ${MAX_TEXT} characters.`);
  return fitHistory(turns);
}

/** The newest turns that fit `HISTORY_CHARS` (the last question is always kept); a history that had to be cut starts with a user turn again. */
function fitHistory(turns: Turn[]): Turn[] {
  let total = 0;
  const kept: Turn[] = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    total += turns[i].text.length;
    if (kept.length > 0 && total > HISTORY_CHARS) break;
    kept.unshift(turns[i]);
  }
  if (kept.length < turns.length) while (kept.length > 1 && kept[0].role !== "user") kept.shift(); // only a cut history needs a new start
  return kept;
}

/** Redacts the whole history at once (rule 9). Falls back to the last message alone if the split doesn't line up. */
function redactHistory(turns: Turn[], knownNames: string[]): { messages: ModelMessage[]; placeholders: Record<string, string> } {
  const all = redact(turns.map((t) => t.text).join(SEPARATOR), { knownNames });
  const texts = all.text.split(SEPARATOR);
  if (texts.length === turns.length) {
    return { messages: turns.map((t, i) => ({ role: t.role, content: texts[i] })), placeholders: all.map };
  }
  const last = redact(turns[turns.length - 1].text, { knownNames });
  return { messages: [{ role: "user", content: last.text }], placeholders: last.map };
}

function chatModel(): LanguageModel {
  return isLlmMock() ? scriptedAssistantModel() : getModel("text");
}

/**
 * The title of a new chat session: the first 60 code points of the question.
 * The cap counts code points, not UTF-16 units: slicing at 60 units can split
 * an astral character in half, and the lone surrogate left behind has no UTF-8
 * encoding, so Postgres rejects the insert and the whole chat request errors.
 */
export const sessionTitle = (text: string): string => [...text].slice(0, 60).join("");

/**
 * What the `ai_runs` row of a streamed reply records (ADR-056), from the per-step attribution of `streamStepsOf`
 * (null entry = the primary answered that step, else the fallback's label; the list itself is null for a model
 * the pool does not track, e.g. the mock):
 * - untracked: the configured model, as before the pool recorded anything;
 * - no completed step (every candidate failed): no model and no provider â€” nothing answered the reply;
 * - every step answered by the same model: that model (`fallback:<id>` for a fallback, like `runAi`);
 * - steps answered by different models: each step's label in order, joined with "," â€” the row names every
 *   model that produced part of the reply, and the provider stays empty unless all steps share one.
 */
export function streamAnswerOf(steps: (string | null)[] | null, primary: string): { model: string | null; provider: string | null } {
  if (steps === null) return { model: primary, provider: providerOf(primary) };
  if (steps.length === 0) return { model: null, provider: null };
  const labels = steps.map((s) => (s === null ? primary : `fallback:${s}`));
  const providers = [...new Set(labels.map((l) => providerOf(l)))];
  return {
    model: labels.length === 1 || labels.every((l) => l === labels[0]) ? labels[0] : labels.join(","),
    provider: providers.length === 1 ? providers[0] : null,
  };
}

async function openSession({ sb, user }: AuthedUser, sessionId: string | undefined, firstText: string): Promise<string> {
  if (sessionId) {
    const { data, error } = await sb.from("chat_sessions").select("id").eq("id", sessionId).maybeSingle();
    if (error) throw error;
    if (!data) throw notFound("This conversation was not found.");
    return sessionId;
  }
  const { data, error } = await sb.from("chat_sessions").insert({ user_id: user.id, title: sessionTitle(firstText) }).select("id").single();
  if (error || !data) throw error ?? new Error("chat session not created");
  return (data as { id: string }).id;
}

export async function assistantChat(authed: AuthedUser, body: ChatBody): Promise<Response> {
  const { sb, user, profile } = authed;
  const turns = historyFrom(body.messages);
  const question = turns[turns.length - 1].text;
  const language = resolveLanguage(undefined, profile.preferred_language);

  const sessionId = await openSession(authed, body.session_id, question);
  const { error: saveError } = await sb
    .from("chat_messages")
    .insert({ session_id: sessionId, user_id: user.id, role: "user", parts: [{ type: "text", text: question }] });
  if (saveError) throw saveError;

  const emergency = matchRedFlags(question).length > 0;
  const { messages, placeholders } = redactHistory(turns, knownNamesOf(profile.full_name));
  const guard = new ReplyGuard({ language, placeholders, doseQuestion: isDoseQuestion(question) });
  // The reply streams after the route has logged its line, so the AI run is recorded here, with its token counts.
  const started = Date.now();
  let tokens = { input_tokens: null as number | null, output_tokens: null as number | null };
  const runId = await startAiRun(
    { feature: "assistant_chat", userId: user.id, promptVersion: ASSISTANT_PROMPT_VERSION, inputRef: `chat_sessions/${sessionId}`, sources: [] },
    "text",
  );

  // Only a stream error fails the reply. A bad tool call is reported to the model, which carries on.
  let failed = false;
  const errorText = (err: unknown) => {
    log({ event: "assistant_stream_error", error: err instanceof Error ? err.name : "Error" });
    return SAFE_ERROR;
  };
  const onError = (err: unknown) => {
    failed = true;
    return errorText(err);
  };

  const writeText = (writer: { write: (chunk: UIMessageChunk) => void }, id: string, text: string) => {
    writer.write({ type: "text-start", id });
    writer.write({ type: "text-delta", id, delta: text });
    writer.write({ type: "text-end", id });
  };

  // Built once per request so onEnd can ask which model answered each step of the stream (ADR-056).
  const model = chatModel();

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageMetadata: { ai_run_id: runId } });
      // Written by the server before the model runs, so it is always first (Â§2A rule 4).
      if (emergency) writeText(writer, "emergency-notice", EMERGENCY_NOTICE[language]);
      const result = streamText({
        model,
        instructions: assistantSystemPrompt(language, { emergency }),
        messages,
        tools: assistantTools({ userId: user.id, sb, guard }),
        stopWhen: isStepCount(5),
        temperature: 0,
        experimental_transform: guard.transform(),
      });
      // Copied chunk by chunk (not merged) so the notes can follow the model's last chunk and come before "finish".
      const reader = toUIMessageStream({ stream: result.stream, sendStart: false, sendFinish: false, onError: errorText }).getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (next.value.type === "error") {
          failed = true;
          // Shown as text too, so the patient never sees an empty answer (P24).
          writeText(writer, "vyana-error", SAFE_ERROR);
        }
        writer.write(next.value);
      }
      // Numbers only (issue #342); a usage that cannot be read leaves the columns empty.
      try {
        const usage = await result.usage;
        tokens = { input_tokens: usage.inputTokens ?? null, output_tokens: usage.outputTokens ?? null };
      } catch {
        /* the reply is already on its way; usage is only for our own cost record */
      }
      if (failed) return;
      const note = guard.closingNotes();
      if (note) writeText(writer, "vyana-note", note);
      writer.write({ type: "finish" });
    },
    onError,
    onEnd: async ({ responseMessage, isAborted }) => {
      const status = failed || isAborted ? "rejected" : guard.needsReview ? "needs_review" : "ok";
      // The models that actually answered (ADR-056), per step: a fallback step shows up as "fallback:<id>",
      // like runAi does for generate calls, and a stream no candidate could answer records no model at all.
      // Without this the row would credit the primary (or the last failed candidate) for another model's work.
      const answered = streamAnswerOf(streamStepsOf(model), modelName("text"));
      await finishAiRun(runId, {
        output: { text: guard.text, notes: guard.notes, removed_urls: guard.removed, emergency_notice: emergency },
        sources: guard.sources,
        status,
        model: answered.model,
        usage: { provider: answered.provider, ...tokens, latency_ms: Date.now() - started },
      });
      log({ event: "assistant_reply", status, links: guard.sources.length, removed: guard.removed.length });
      if (failed || isAborted) return; // nothing half-written is saved
      const { error } = await sb
        .from("chat_messages")
        .insert({ session_id: sessionId, user_id: user.id, role: "assistant", parts: responseMessage.parts });
      if (error) log({ event: "assistant_save_failed" });
    },
  });

  return createUIMessageStreamResponse({ stream, headers: { "x-session-id": sessionId } });
}
