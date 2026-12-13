import { createHash } from "node:crypto";
import { Effect, Schema as S } from "effect";
import { ValidationError } from "../errors.ts";
import { profileSlug, type Environment } from "../contracts/environments.ts";
import { label, RunContract } from "../contracts/index.ts";
import type { HarnessLayer } from "../runner/harness.ts";
import type { ProjectRecord } from "../storage/index.ts";

export interface Options {
  encryptionKey: CryptoKey;
  platform?: { codexApiKey?: string; anthropicApiKey?: string };
  adapters: Partial<Record<"codex" | "claude-sdk", HarnessLayer>>;
  runnerAvailable?: (value: Environment) => boolean;
  managed?: HarnessLayer;
  adminToken?: string;
  localInspector?: boolean;
  publicOrigin?: string;
  allowLocalWebhooks?: boolean;
}

export const hash = (value: string) => createHash("sha256").update(value).digest();

const fields = RunContract.fields;
export const message = S.Struct({ text: fields.prompt });
export const money = (usd: number) => Number.isSafeInteger(Math.round(usd * 1e9)) && Math.round(usd * 1e9) / 1e9 === usd;
export const create = S.Struct({
  harness: fields.harness,
  model: S.Literals(["gpt-6.3-astra", "claude-opus-5-5", "claude-sonnet-5-5"]),
  profile: S.optionalKey(profileSlug),
  prompt: fields.prompt,
  mcpServers: fields.mcpServers.check(S.isMaxLength(16)).pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
  budget: fields.budget.check(S.makeFilter(b => money(b.maxUsd) && money(b.softWarnUsd))),
  metadata: S.JsonObject.pipe(S.withDecodingDefaultKey(Effect.succeed({}))),
  evalGroupId: S.optionalKey(label),
  webhookUrl: S.optionalKey(S.Trim.check(S.isMaxLength(2048), S.makeFilter(v => URL.canParse(v)))),
}).check(
  S.makeFilter(v => (v.harness === "codex") === (v.model === "gpt-6.3-astra")),
  S.makeFilter(v => v.harness !== "anthropic-managed" || (v.model === "claude-opus-5-5" && Math.round(v.budget.maxUsd * 100) / 100 === v.budget.maxUsd &&
    v.mcpServers.every(s => !Object.keys(s.headers ?? {}).length))),
  S.makeFilter(v => v.mcpServers.every(s => Object.keys(s.headers ?? {}).length <= 8)),
);

export const validateInput = Effect.fnUntraced(function*(input: typeof create.Type, project: ProjectRecord, allowLocal = false) {
  if ((input.profile && input.profile !== project.defaultProfile) || (!allowLocal &&
      (input.webhookUrl && input.webhookUrl !== project.webhookUrl))) {
    return yield* new ValidationError({ message: "Invalid request" });
  }
  for (const server of input.mcpServers) {
    if (!server.url.startsWith("https://") || !project.mcpUrls?.includes(server.url)) {
      return yield* new ValidationError({ message: "Unconfigured MCP URL" });
    }
  }
});
