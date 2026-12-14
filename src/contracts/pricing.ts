import type { Tokens } from "./index.ts";

// Nanodollars per token. Price each request before summing, never round cache reads.
export function priceUsdNanos(model: string, tokens: Tokens, tierInputTokens = tokens.inputTokens): number {
  const { inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: writes, outputTokens: output } = tokens;
  if (![input, cached, writes, output].every(n => Number.isSafeInteger(n) && n >= 0) || cached + writes > input) {
    throw new Error("Invalid token counts");
  }
  let rates: [number, number, number, number];
  switch (model) {
    case "gpt-6.3-astra":
      rates = Math.max(input, tierInputTokens) <= 272_000 ? [8000, 400, 10000, 40000] : [16000, 800, 20000, 60000];
      break;
    case "claude-opus-5-5":
      rates = [4000, 200, 5000, 20000];
      break;
    case "claude-sonnet-5-5":
      rates = [2000, 100, 2500, 10000];
      break;
    case "claude-haiku-4-5":
      rates = [1000, 100, 1250, 5000];
      break;
    default:
      throw new Error("Unknown model");
  }
  const total = (input - cached - writes) * rates[0] + cached * rates[1] + writes * rates[2] + output * rates[3];
  if (!Number.isSafeInteger(total)) throw new Error("Cost overflow");
  return total;
}
