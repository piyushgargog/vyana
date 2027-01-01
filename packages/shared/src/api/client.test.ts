import { describe, expect, it, vi } from "vitest";

import { basketCompareMock, emergencyNearbyMock, resetAgentProposalsMock, resetWaitlistMock, shareMock, singleMedicineJobMock } from "../mocks";
import { ApiError, createApiClient, type ApiClientOptions } from "./client";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function client(fetchImpl: ApiClientOptions["fetch"], token: string | null = "tok-123") {
  return createApiClient({ baseUrl: "https://api.example.com/", getAccessToken: async () => token, fetch: fetchImpl });
}

function mockClient() {
  return createApiClient({ baseUrl: "", getAccessToken: async () => null, useMocks: true, mockDelayMs: [0, 0], fetch: vi.fn() });
}

describe("createApiClient", () => {
  it("posts JSON with the bearer token and returns the validated response", async () => {
    const fetchMock = vi.fn(async () => json(200, singleMedicineJobMock));
    const res = await client(fetchMock).medicines.compare({ medicine: "Dolo", strength: "650" });

    expect(res).toEqual(singleMedicineJobMock);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/api/prescriptions/basket");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
    // A single medicine is a one-item basket job (ADR-038).
    expect(JSON.parse(init.body as string)).toEqual({ items: [{ medicine: "Dolo", strength: "650" }] });
  });

  it("omits the Authorization header when signed out", async () => {
    const fetchMock = vi.fn(async () => json(200, singleMedicineJobMock));
    await client(fetchMock, null).medicines.compare({ medicine: "Dolo" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("maps a server error body to ApiError", async () => {
    const fetchMock = vi.fn(async () => json(504, { error: { code: "UPSTREAM_TIMEOUT", message: "Pharmacies took too long" } }));
    await expect(client(fetchMock).medicines.compare({ medicine: "Dolo" })).rejects.toMatchObject({
      name: "ApiError", code: "UPSTREAM_TIMEOUT", message: "Pharmacies took too long", status: 504,
    });
  });

  it("falls back to a code from the HTTP status when the error body is not JSON", async () => {
    const fetchMock = vi.fn(async () => new Response("<html>Unauthorized</html>", { status: 401 }));
    await expect(client(fetchMock).medicines.compare({ medicine: "Dolo" })).rejects.toMatchObject({ code: "UNAUTHORIZED", status: 401 });
  });

  it("rejects a response that does not match the schema", async () => {
    const fetchMock = vi.fn(async () => json(200, { query: "dolo 650" }));
    // (an old single-compare response is not a basket job)
    await expect(client(fetchMock).medicines.compare({ medicine: "Dolo" })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("reports network failures as NETWORK_ERROR", async () => {
    const fetchMock = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    const err = await client(fetchMock).medicines.compare({ medicine: "Dolo" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "NETWORK_ERROR", status: 0 });
  });

  it("validates the request before sending it", async () => {
    const fetchMock = vi.fn();
    await expect(client(fetchMock).medicines.compare({ medicine: "D" })).rejects.toMatchObject({ code: "BAD_REQUEST", status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns a copy of the fixture in mock mode without calling fetch", async () => {
    const fetchMock = vi.fn();
    const api = createApiClient({ baseUrl: "", getAccessToken: async () => null, useMocks: true, mockDelayMs: [0, 0], fetch: fetchMock });
    const res = await api.medicines.compare({ medicine: "Dolo 650" });

    expect(res).toEqual(singleMedicineJobMock);
    expect(res).not.toBe(singleMedicineJobMock);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retires the routeless plans and AI-usage paths (#530): no such client surface", () => {
    const api = client(vi.fn());
    const surface = api as unknown as Record<string, unknown>;
    expect("plans" in surface).toBe(false);
    expect("aiUsage" in surface).toBe(false);
  });

  it("lists proposals with GET and decides one with POST and the validated body", async () => {
    const fetchMock = vi.fn(async () => json(200, { proposals: [] }));
    const api = client(fetchMock);
    await api.agentProposals.list();
    const [listUrl, listInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(listUrl).toBe("https://api.example.com/api/agent/proposals");
    expect(listInit.method).toBe("GET");

    fetchMock.mockResolvedValueOnce(json(200, { status: "approved", result_text: "Done", undo_seconds: 0 }));
    const res = await api.agentProposals.decide({ id: "proposal-refill-metformin", decision: "approve" });
    expect(res.status).toBe("approved");
    const [decideUrl, decideInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(decideUrl).toBe("https://api.example.com/api/agent/proposals/decide");
    expect(decideInit.method).toBe("POST");
    expect(JSON.parse(decideInit.body as string)).toEqual({ id: "proposal-refill-metformin", decision: "approve" });
  });

  it("decides a proposal through the shared mock path and settles the card", async () => {
    resetAgentProposalsMock();
    const api = mockClient();
    const before = await api.agentProposals.list();
    expect(before.proposals.find((p) => p.id === "proposal-refill-metformin")?.status).toBe("pending");
    const res = await api.agentProposals.decide({ id: "proposal-refill-metformin", decision: "approve" });
    expect(res.status).toBe("approved");
    expect(res.result_text).toBe("Reminder added for Monday 9:00");
    const after = await api.agentProposals.list();
    expect(after.proposals.find((p) => p.id === "proposal-refill-metformin")).toBeUndefined();
    resetAgentProposalsMock();
  });

  it("returns a copy of the decide answer in mock mode", async () => {
    resetAgentProposalsMock();
    const api = mockClient();
    const first = await api.agentProposals.decide({ id: "proposal-refill-metformin", decision: "approve" });
    first.result_text = "mutated";
    const second = await api.agentProposals.decide({ id: "proposal-refill-metformin", decision: "approve" });
    expect(second.result_text).toBe("Reminder added for Monday 9:00");
    resetAgentProposalsMock();
  });

  it("returns a copy of the proposal list in mock mode", async () => {
    resetAgentProposalsMock();
    const api = mockClient();
    const first = await api.agentProposals.list();
    const target = first.proposals.find((p) => p.id === "proposal-refill-metformin");
    expect(target).toBeDefined();
    if (target) target.title = "mutated";
    const second = await api.agentProposals.list();
    expect(second.proposals.find((p) => p.id === "proposal-refill-metformin")?.title).toBe("Your metformin pack: 30 tablets");
    resetAgentProposalsMock();
  });

  it("joins the waitlist through the shared mock path and remembers the email", async () => {
    resetWaitlistMock();
    const api = mockClient();
    expect(await api.waitlist.join({ email: "a@example.com" })).toEqual({ status: "joined" });
    expect(await api.waitlist.join({ email: "a@example.com" })).toEqual({ status: "already_on_list" });
    resetWaitlistMock();
  });

  it("validates the waitlist body in mock mode before answering", async () => {
    const api = mockClient();
    await expect(api.waitlist.join({ email: "not-an-email" })).rejects.toMatchObject({ code: "BAD_REQUEST", status: 400 });
  });

  it("trims any number of trailing slashes from the base URL", () => {
    const api = createApiClient({ baseUrl: "https://api.example.com///", getAccessToken: async () => null });
    expect(api.chatUrl).toBe("https://api.example.com/api/assistant/chat");
  });

  it("exposes the chat URL and auth headers for the chat transport", async () => {
    const api = client(vi.fn());
    expect(api.chatUrl).toBe("https://api.example.com/api/assistant/chat");
    await expect(api.authHeaders()).resolves.toEqual({ Authorization: "Bearer tok-123" });
  });

  it("posts a basket compare request and validates the response", async () => {
    const fetchMock = vi.fn(async () => json(200, basketCompareMock));
    const res = await client(fetchMock).basket.compare({ prescription_id: "28d7de60-7dd9-4769-98ec-a26bfdfaa7a4" });
    expect(res.cheapest_source).toBe("pharmeasy");
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/api/prescriptions/basket");
  });

  it("polls a basket job with GET, auth and an encoded job id", async () => {
    const fetchMock = vi.fn(async () => json(200, basketCompareMock));
    const res = await client(fetchMock).basket.job("abc/DEF_-");
    expect(res.status).toBe("done");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/api/prescriptions/basket/abc%2FDEF_-");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
  });

  it("rejects an empty basket job id without calling the server", async () => {
    const fetchMock = vi.fn();
    await expect(client(fetchMock).basket.job(" ")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a basket request with both prescription_id and items before sending", async () => {
    const fetchMock = vi.fn();
    await expect(
      client(fetchMock).basket.compare({ prescription_id: "28d7de60-7dd9-4769-98ec-a26bfdfaa7a4", items: [{ medicine: "Dolo" }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads a share link with GET, an encoded token and NO auth header", async () => {
    const fetchMock = vi.fn(async () => json(200, shareMock));
    await client(fetchMock).share.get("ab/c d");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/api/share/ab%2Fc%20d");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("rejects an empty share token without calling the server", async () => {
    const fetchMock = vi.fn();
    await expect(client(fetchMock).share.get("  ")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deletes the account with DELETE + auth and expects {ok:true}", async () => {
    const fetchMock = vi.fn(async () => json(200, { ok: true }));
    await expect(client(fetchMock).me.deleteAccount()).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/api/me");
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
  });

  it("exports data with GET + auth", async () => {
    const fetchMock = vi.fn(async () => json(200, { profiles: [{ id: "x" }] }));
    await expect(client(fetchMock).me.exportData()).resolves.toEqual({ profiles: [{ id: "x" }] });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("GET");
  });

  it("handles 429 RATE_LIMITED with Retry-After header and triggers onRateLimit", async () => {
    const onRateLimitMock = vi.fn();
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "180" } },
        ),
    );
    const testClient = createApiClient({
      baseUrl: "https://api.example.com",
      getAccessToken: async () => "tok-123",
      fetch: fetchMock,
      onRateLimit: onRateLimitMock,
    });

    const err = await testClient.medicines.compare({ medicine: "Dolo" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
      retryAfterSeconds: 180,
      message: "Too many requests. Try again in 3 minutes.",
    });
    expect(onRateLimitMock).toHaveBeenCalledWith({
      message: "Too many requests. Try again in 3 minutes.",
      retryAfterSeconds: 180,
    });
  });

  it("handles 429 RATE_LIMITED without Retry-After header gracefully", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: "RATE_LIMITED", message: "Server rate limit" } }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        ),
    );
    const err = await client(fetchMock).medicines.compare({ medicine: "Dolo" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
      retryAfterSeconds: undefined,
      message: "Server rate limit",
    });
  });
});
