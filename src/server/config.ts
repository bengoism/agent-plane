import { createHash } from "node:crypto";
import { Effect, Schema as S } from "effect";
import { GooglePolicyError, ProvisionError, ValidationError } from "../errors.ts";
import { profileSlug, type Environment } from "../contracts/environments.ts";
import { agyModels, googleManagedModels, openAIManagedModels } from "../contracts/pricing.ts";
import { decode, label, RunContract, type RunnerKind } from "../contracts/index.ts";
import type { HarnessLayer } from "../runner/harness.ts";
import type { Keyring } from "../storage/crypto.ts";
import type { ProjectRecord } from "../storage/index.ts";

export interface LimitEnv {
  MAX_ACTIVE_TURNS?: string;
  MAX_PROJECT_TURNS?: string;
  MAX_SSE_STREAMS?: string;
}

export function capacity(env: LimitEnv) {
  function read(name: keyof LimitEnv, fallback: number) {
    const value = env[name];
    if (value === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new ProvisionError({ message: "Invalid " + name });
    }
    return Number(value);
  }
  return { turns: read("MAX_ACTIVE_TURNS", 4), project: read("MAX_PROJECT_TURNS", 2), streams: read("MAX_SSE_STREAMS", 16) };
}

export interface Options {
  limits?: ReturnType<typeof capacity>;
  encryptionKey: Keyring;
  platform?: { openaiManagedApiKey?: string; codexApiKey?: string; anthropicApiKey?: string; geminiApiKey?: string; googleManagedApiKey?: string };
  adapters: Partial<Record<RunnerKind, HarnessLayer>>;
  runnerAvailable?: (value: Environment) => boolean;
  managed?: HarnessLayer;
  openaiManaged?: HarnessLayer;
  googleManaged?: HarnessLayer;
  retainGoogleInteractions?: boolean;
  adminToken?: string;
  localInspector?: boolean;
  publicOrigin?: string;
  allowLocalWebhooks?: boolean;
}

export const hash = (value: string) => createHash("sha256").update(value).digest();

const fields = RunContract.fields;
export const message = S.Struct({ text: fields.prompt });
export const money = (usd: number) => Number.isSafeInteger(Math.round(usd * 1e9)) && Math.round(usd * 1e9) / 1e9 === usd;
export const models = {
  codex: ["gpt-6.3-astra"],
  agy: agyModels,
  "openai-managed": openAIManagedModels,
  "google-managed": googleManagedModels,
  "claude-sdk": ["claude-opus-5-5", "claude-sonnet-5-5"],
  "anthropic-managed": ["claude-opus-5-5"],
} as const;

export const create = S.Struct({
  harness: fields.harness,
  model: S.Literals([...models.codex, ...models["claude-sdk"], ...models.agy, ...googleManagedModels]).pipe(
    S.withDecodingDefaultKey(Effect.succeed(googleManagedModels[0]))),
  profile: S.optionalKey(profileSlug),
  prompt: fields.prompt,
  mcpServers: fields.mcpServers.check(S.isMaxLength(16)).pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
  budget: fields.budget.check(S.makeFilter(b => money(b.maxUsd) && money(b.softWarnUsd))),
  metadata: S.JsonObject.pipe(S.withDecodingDefaultKey(Effect.succeed({}))),
  evalGroupId: S.optionalKey(label),
  webhookUrl: S.optionalKey(S.Trim.check(S.isMaxLength(2048), S.makeFilter(v => URL.canParse(v)))),
}).check(
  S.makeFilter(v => models[v.harness].some(model => model === v.model)),
  S.makeFilter(v => v.harness === "google-managed" || v.harness === "openai-managed" || v.mcpServers.every(s => !s.transport)),
  S.makeFilter(v => v.harness !== "anthropic-managed" || (Math.round(v.budget.maxUsd * 100) / 100 === v.budget.maxUsd &&
    v.mcpServers.every(s => !Object.keys(s.headers ?? {}).length))),
  S.makeFilter(v => v.mcpServers.every(s => Object.keys(s.headers ?? {}).length <= 8)),
);

const googleServers = S.is(S.Struct({
  harness: S.Literal("google-managed"), mcpServers: S.Array(S.Struct({ name: S.String })),
}));
export const decodeCreate = (body: unknown) =>
  googleServers(body) && body.mcpServers.some(s => !/^[a-z0-9_-]{1,80}$/.test(s.name))
    ? Effect.fail(new GooglePolicyError({ message: "Google requires lowercase MCP names and Streamable HTTP over HTTPS" }))
    : decode(create, body);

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
