import "server-only";

/**
 * Mock mode, the one place that reads the mock flags. Tests and local development run with no network and no
 * provider keys: `LLM_MOCK=1` answers model calls from fixtures, `WEB_MOCK=1` answers web reads from fixture
 * pages, and `TINYFISH_MOCK=1` answers TinyFish calls from fixtures. A new mock flag belongs here, so callers
 * never read `process.env` for mock mode themselves.
 */

/** Model calls are answered from fixtures instead of calling a provider. */
export const isLlmMock = (): boolean => process.env.LLM_MOCK === "1";

/** Web reads are answered from fixture pages instead of fetching. */
export const isWebMock = (): boolean => process.env.WEB_MOCK === "1";

/** TinyFish calls are answered from fixtures instead of spending credits. */
export const isTinyFishMock = (): boolean => process.env.TINYFISH_MOCK === "1";

/**
 * A run is not counted by the rate limiter only when every paid upstream it can reach is mocked: the LLM
 * (`LLM_MOCK=1`) and the web layer (`TINYFISH_MOCK=1` or `WEB_MOCK=1`). A single mock flag is not enough —
 * with only `TINYFISH_MOCK=1` the assistant still calls the real LLM, and its calls must stay counted.
 */
export const isMockRun = (): boolean => isLlmMock() && (isTinyFishMock() || isWebMock());
