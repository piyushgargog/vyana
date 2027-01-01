import { afterEach, describe, expect, it, vi } from "vitest";
import { isLlmMock, isMockRun, isTinyFishMock, isWebMock } from "@/lib/server/mock";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("mock flags", () => {
  it("answers each flag on its own and requires LLM plus a web/TinyFish mock for isMockRun", () => {
    vi.stubEnv("LLM_MOCK", "1");
    vi.stubEnv("WEB_MOCK", "0");
    vi.stubEnv("TINYFISH_MOCK", "0");
    expect(isLlmMock()).toBe(true);
    expect(isWebMock()).toBe(false);
    expect(isTinyFishMock()).toBe(false);
    expect(isMockRun()).toBe(false);

    vi.stubEnv("LLM_MOCK", "0");
    vi.stubEnv("WEB_MOCK", "1");
    vi.stubEnv("TINYFISH_MOCK", "0");
    expect(isLlmMock()).toBe(false);
    expect(isWebMock()).toBe(true);
    expect(isMockRun()).toBe(false);

    vi.stubEnv("LLM_MOCK", "1");
    vi.stubEnv("WEB_MOCK", "1");
    vi.stubEnv("TINYFISH_MOCK", "0");
    expect(isMockRun()).toBe(true);

    vi.stubEnv("LLM_MOCK", "1");
    vi.stubEnv("WEB_MOCK", "0");
    vi.stubEnv("TINYFISH_MOCK", "1");
    expect(isTinyFishMock()).toBe(true);
    expect(isMockRun()).toBe(true);
  });

  it("is not a mock run when all flags are off", () => {
    vi.stubEnv("LLM_MOCK", "0");
    vi.stubEnv("WEB_MOCK", "");
    vi.stubEnv("TINYFISH_MOCK", "");
    expect(isLlmMock()).toBe(false);
    expect(isWebMock()).toBe(false);
    expect(isTinyFishMock()).toBe(false);
    expect(isMockRun()).toBe(false);
  });
});
