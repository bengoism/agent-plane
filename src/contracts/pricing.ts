import type { Tokens } from "./index.ts";

export const openAIManagedModels = ["gpt-6.3-astra"] as const;
export const googleManagedModels = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"] as const;
export const isGoogleManagedModel = (model: string) => googleManagedModels.some(id => id === model);

// Exact CLI ids reported by agy models with the Gemini API provider.
export const agyModels = [
  "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh",
  "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
  "gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high",
] as const;
export const isAgyModel = (model: string) => agyModels.some(id => id === model);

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
      if (!isAgyModel(model) && !isGoogleManagedModel(model)) throw new Error("Unknown model");
      // Gemini 4 supports implicit caching only.
      if (writes) throw new Error("Invalid token counts");
      rates = model.startsWith("gemini-4-hydrogen") ? [1500, 75, 0, 7500]
        : model.startsWith("gemini-4-neon") ? [3000, 150, 0, 15000] : [4000, 200, 0, 20000];
  }
  const total = (input - cached - writes) * rates[0] + cached * rates[1] + writes * rates[2] + output * rates[3];
  if (!Number.isSafeInteger(total)) throw new Error("Cost overflow");
  return total;
}
