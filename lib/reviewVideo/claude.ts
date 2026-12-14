import Anthropic from "@anthropic-ai/sdk";

export const REVIEW_VIDEO_MODEL = "claude-opus-5-5";

// If Claude declines a request, the API retries it on a fallback model it picks
// by refusal category, inside the same call.
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

// Rough USD prices for the cost estimate shown to editors (not a bill).
// Claude Opus 5.5: $4 per million input tokens, $20 per million output tokens.
// Web search: about $10 per 1,000 searches.
const USD_PER_INPUT_TOKEN = 4 / 1_000_000;
const USD_PER_OUTPUT_TOKEN = 20 / 1_000_000;
const USD_PER_WEB_SEARCH = 10 / 1_000;

let client: Anthropic | null = null;

export function getClaude(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is not set in the server's .env file");
  }
  if (!client) client = new Anthropic();
  return client;
}

/**
 * input is counted in "full-price input token" equivalents: cache writes cost
 * 1.25x and cache reads 0.05x ($0.20 per million on Opus 5.5) of normal input.
 */
export type UsageTotals = { input: number; output: number; searches: number };

export function emptyUsage(): UsageTotals {
  return { input: 0, output: 0, searches: 0 };
}

export function addUsage(totals: UsageTotals, usage: Anthropic.Beta.Messages.BetaUsage | null | undefined) {
  if (!usage) return;
  totals.input += Math.round(
    (usage.input_tokens || 0) +
      (usage.cache_creation_input_tokens || 0) * 1.25 +
      (usage.cache_read_input_tokens || 0) * 0.05
  );
  totals.output += usage.output_tokens || 0;
  totals.searches += usage.server_tool_use?.web_search_requests || 0;
}

export function estimateCostUsd(input: number, output: number, searches: number): number {
  return (
    input * USD_PER_INPUT_TOKEN +
    output * USD_PER_OUTPUT_TOKEN +
    searches * USD_PER_WEB_SEARCH
  );
}

/** Attaches usage to an error thrown after an API call, so its cost still gets recorded. */
export function withUsage(err: Error, usage: UsageTotals): Error & { usage: UsageTotals } {
  return Object.assign(err, { usage });
}

export function usageFromError(err: unknown): UsageTotals | null {
  const usage = (err as any)?.usage;
  return usage && typeof usage.input === "number" ? (usage as UsageTotals) : null;
}

/** Turns an error from a pipeline step into a message an editor can act on. */
export function friendlyError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) {
    return "The Anthropic API key was rejected. Check ANTHROPIC_API_KEY in the server's .env file.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return "The Anthropic API key isn't allowed to use this model or feature.";
  }
  if (err instanceof Anthropic.RateLimitError) {
    return "Anthropic's rate limit was reached. Wait a minute and retry.";
  }
  if (err instanceof Anthropic.BadRequestError) {
    return `Claude rejected the request: ${err.message}`.slice(0, 1000);
  }
  if (err instanceof Anthropic.APIError) {
    if (err.status === 529 || (err.status ?? 0) >= 500) {
      return "Anthropic's service is busy or unavailable right now. Retry in a few minutes.";
    }
    return `Claude API error ${err.status ?? ""}: ${err.message}`.slice(0, 1000);
  }
  if (err instanceof Error) return err.message.slice(0, 1000);
  return "Unknown error";
}
