import { StorageError } from "../errors.ts";
import type { ProjectRecord } from "./index.ts";

export const time = (value: unknown) => new Date(value instanceof Date ? value : String(value)).toISOString();
export function number(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new StorageError();
  return n;
}
const bytes = (v: unknown) => v instanceof Uint8Array ? Buffer.from(v) : Buffer.from(String(v), "hex");
const json = (v: unknown) => typeof v === "string" ? JSON.parse(v) : v;

export function projectRow(r: Record<string, unknown>): ProjectRecord {
  const flags = json(r.provider_flags);
  return {
    id: String(r.id), slug: String(r.slug), name: String(r.name), status: r.status as ProjectRecord["status"],
    defaultProfile: r.default_profile as ProjectRecord["defaultProfile"],
    apiKeyHash: bytes(r.digest), apiKeyPrefix: String(r.api_key_prefix), mcpUrls: json(r.mcp_urls),
    webhookUrl: r.webhook_url as string | null, webhookSecretEnc: r.hook == null ? null : bytes(r.hook),
    providerKeysEnc: r.keys_enc == null ? null : bytes(r.keys_enc),
    providers: { openaiByok: !!flags.openaiByok, codexByok: !!flags.codexByok, anthropicByok: !!flags.anthropicByok,
      geminiByok: !!flags.geminiByok, anthropicManaged: !!flags.anthropicManaged },
    monthlyBudgetNanos: r.monthly_budget_nanodollars == null ? null : number(r.monthly_budget_nanodollars),
    monthSpendNanos: number(r.spend), createdAt: time(r.created_at), updatedAt: time(r.updated_at), revision: number(r.revision),
  };
}
