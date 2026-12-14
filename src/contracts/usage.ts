import type { Tokens, Usage } from "./index.ts";
import { priceUsdNanos } from "./pricing.ts";

export function emptyUsage(): Usage {
  return { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, costUsdNanos: 0 };
}

export function addUsage(model: string, previous: Usage, delta: Tokens, tierInputTokens?: number): Usage {
  const amount = priceUsdNanos(model, delta, tierInputTokens);
  const next = {
    inputTokens: previous.inputTokens + delta.inputTokens,
    cachedInputTokens: previous.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteInputTokens: previous.cacheWriteInputTokens + delta.cacheWriteInputTokens,
    outputTokens: previous.outputTokens + delta.outputTokens,
    costUsdNanos: previous.costUsdNanos + amount,
  };
  if (!Number.isSafeInteger(next.costUsdNanos)) throw new Error("Cost overflow");
  return next;
}
