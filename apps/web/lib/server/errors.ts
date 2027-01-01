import "server-only";
import { ZodError } from "zod";
import type { ApiErrorBody, ErrorCode } from "@vyana/shared";
import { log, newRequestId } from "./log";
import type { RateLimit } from "./rate-limit";

/** Health-data answers are never stored by a cache. */
export const NO_STORE = "no-store";

/** An error whose code, status and message are safe to send to the client. */
export class AppError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status: number,
    /** Extra response headers, for example `retry-after` on a 429. */
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (message = "Invalid request") => new AppError("BAD_REQUEST", message, 400);
export const unauthorized = (message = "Sign in to continue") => new AppError("UNAUTHORIZED", message, 401);
export const forbidden = (message = "You don't have access to this") => new AppError("FORBIDDEN", message, 403);
export const notFound = (message = "Not found") => new AppError("NOT_FOUND", message, 404);
/** Over a per-user limit (issue 138): 429 with a plain message and a `Retry-After` header in seconds. */
export const rateLimited = (retryAfterSeconds: number) => {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return new AppError(
    "RATE_LIMITED",
    `You've reached the limit for now. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
    429,
    { "retry-after": String(Math.max(1, Math.ceil(retryAfterSeconds))) },
  );
};
export const upstream = (message = "A source we depend on failed. Try again.") => new AppError("UPSTREAM_ERROR", message, 502);

/** Facts a handler can add to its single log line. Never put tokens or health data here. */
export interface RouteContext {
  requestId: string;
  userId?: string;
  cache?: "hit" | "miss";
  tinyfishCalls: number;
  /** The route's rate limit, set by withRoute from its `rateLimit` option. */
  rateLimit?: RateLimit;
  /** Set once the call has been counted, so a second count in the same request is a no-op. */
  rateLimited?: boolean;
}

type Handler<P> = (req: Request, ctx: RouteContext, params: P) => Promise<Response>;

function errorResponse(code: ErrorCode, message: string, status: number, requestId: string, headers: Record<string, string> = {}): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return Response.json(body, { status, headers: { ...headers, "x-request-id": requestId } });
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** True when the database refused a save as a duplicate (Postgres 23505). */
export const isUniqueViolation = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";

/**
 * Maps any thrown error to the documented error shape (SPEC §0). `headers` adds headers the caller must keep on
 * the error too (the share page's 404 carries its no-store headers); an `AppError`'s own headers win on a clash.
 */
export function toErrorResponse(err: unknown, requestId: string, headers: Record<string, string> = {}): Response {
  if (err instanceof AppError) return errorResponse(err.code, err.message, err.status, requestId, { ...headers, ...err.headers });
  if (err instanceof ZodError) {
    const message = err.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
    return errorResponse("BAD_REQUEST", message || "Invalid request", 400, requestId, headers);
  }
  if (isTimeout(err)) return errorResponse("UPSTREAM_TIMEOUT", "A source we depend on took too long. Try again.", 504, requestId, headers);
  return errorResponse("INTERNAL", "The request could not be finished. Please try again.", 500, requestId, headers);
}

/**
 * Wraps a route handler: catches errors, maps them to `ApiErrorBody` and writes one log line per request.
 *
 * ```ts
 * export const POST = withRoute("prescriptions/basket", async (req, ctx) => { ... });
 * ```
 *
 * With `rateLimit` the route counts as a call of the signed-in user, but only once the handler says so: the handler
 * calls `enforceRateLimit` after the body parses and the role check passes and before the work, so a request that
 * ends in 400 or 403 never touches the counter, while an over-limit request still never reaches a model or a web
 * agent. The sign-in check comes first (an unknown caller never uses up a counter). Over the limit: 429
 * `RATE_LIMITED` with `Retry-After`. If the counter cannot be reached the request goes through (fail open, logged).
 * See `lib/server/rate-limit.ts`.
 *
 * ```ts
 * export const POST = withRoute("triage", handler, { rateLimit: rateLimitOf("ai_other") });
 * ```
 */
export interface RouteOptions {
  rateLimit?: RateLimit;
}

export function withRoute<P = unknown>(route: string, handler: Handler<P>, options: RouteOptions = {}) {
  return async (req: Request, params: P): Promise<Response> => {
    const ctx: RouteContext = { requestId: newRequestId(), tinyfishCalls: 0, rateLimit: options.rateLimit };
    const started = Date.now();
    let res: Response;
    let error: unknown;
    try {
      res = await handler(req, ctx, params);
    } catch (err) {
      error = err;
      res = toErrorResponse(err, ctx.requestId);
    }
    log({
      route,
      request_id: ctx.requestId,
      user_id: ctx.userId,
      status: res.status,
      duration_ms: Date.now() - started,
      cache: ctx.cache,
      tinyfish_calls: ctx.tinyfishCalls,
      // Unexpected errors keep their class name for debugging; the message may hold data, so it is not logged.
      error: error && !(error instanceof AppError) && !(error instanceof ZodError) ? (error as Error).name ?? "Error" : undefined,
    });
    return res;
  };
}

/**
 * Counts one call of the signed-in user in the route's bucket and throws 429 when it is over the limit. A handler
 * calls this after the body parses and the role check passes and before the work, so a request that ends in 400 or
 * 403 never touches the counter. Calling it twice in one request counts once.
 */
export async function enforceRateLimit(req: Request, ctx: RouteContext): Promise<void> {
  const limit = ctx.rateLimit;
  if (!limit) throw new Error("enforceRateLimit called on a route with no rateLimit option");
  if (ctx.rateLimited) return;
  // Imported here, not at the top: auth.ts imports this file for its errors.
  const { requireUser } = await import("./auth");
  const { checkRateLimit } = await import("./rate-limit");
  const { user } = await requireUser(req); // remembered per request: the handler's own call does not ask Supabase again
  ctx.userId = user.id;
  const verdict = await checkRateLimit(user.id, limit);
  ctx.rateLimited = true;
  if (verdict && !verdict.allowed) throw rateLimited(verdict.retryAfterSeconds);
}

/** A body over this size is rejected before it is parsed. Every POST schema is tiny (ids, short texts, a file
 * path) except chat history, which realistically stays far below this: no route needs a megabyte of JSON, so a
 * single caller cannot make the server parse and hold an unbounded body inside their rate-limit quota. */
export const MAX_REQUEST_BODY_CHARS = 1_000_000;

/** 413 for a body over MAX_REQUEST_BODY_CHARS. */
export const payloadTooLarge = (message = "Request body is too large") => new AppError("PAYLOAD_TOO_LARGE", message, 413);

/** Reads and validates a JSON body. Oversized → 413 `PAYLOAD_TOO_LARGE`; invalid JSON or schema → 400 `BAD_REQUEST`. */
export async function parseBody<T>(req: Request, schema: { parse(data: unknown): T }): Promise<T> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_REQUEST_BODY_CHARS) throw payloadTooLarge();
  let text: string;
  try {
    text = await req.text();
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  if (text.length > MAX_REQUEST_BODY_CHARS) throw payloadTooLarge();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  return schema.parse(data);
}

/**
 * Builds the JSON success response for a route. Outside production the payload is validated against its contract
 * before it leaves the server, so a drift between code and contract fails loudly in dev and CI instead of in
 * front of a patient; production skips the extra parse (the contract already held where it was tested).
 */
export function jsonRes<T>(contract: { parse(data: unknown): T }, res: unknown, init?: ResponseInit): Response {
  return Response.json(process.env.NODE_ENV === "production" ? res : contract.parse(res), init);
}
