import { Effect, Schema as S } from "effect";
import { profileSlug as defaultProfile } from "../contracts/environments.ts";
import { decode, type HostedKind } from "../contracts/index.ts";
import { ConflictError, CryptoError, NotFoundError, type StorageError } from "../errors.ts";
import { ControlPlaneStore, type ProjectRecord } from "../storage/index.ts";
import { newCredentials, open, seal, type Keyring } from "../storage/crypto.ts";
import { requireEnvironment } from "./environments.ts";
import { hash, money, type Options } from "./config.ts";
import { WebhookDispatcher } from "./dispatcher.ts";

const slug = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9-]{1,48}$/));
const name = S.Trim.check(S.isMinLength(1), S.isMaxLength(120), S.isPattern(/^[^\x00-\x1f]+$/u));
const https = S.String.check(S.isMaxLength(2048), S.makeFilter(raw => {
  const url = URL.parse(raw);
  return !!url && /^https:\/\/[^/\\\s?#]/.test(raw) && !/[\s\\#\x00-\x1f]/.test(raw) &&
    !url.username && !url.password && !url.hash && !url.search;
}));
const mcpUrls = S.optionalKey(S.Array(https).check(S.isMaxLength(16)));
const budget = S.Finite.check(S.isGreaterThan(0), S.makeFilter(money));
const token = S.String.check(S.isPattern(/^[!-~]{1,4096}$/));
const resource = S.String.check(S.isPattern(/^[\w-]{1,256}$/));
const keys = S.Struct({
  openaiApiKey: S.optionalKey(token), codexApiKey: S.optionalKey(token), anthropicApiKey: S.optionalKey(token), geminiApiKey: S.optionalKey(token),
  managedAgentId: S.optionalKey(resource), managedEnvironmentId: S.optionalKey(resource),
});
const create = S.Struct({
  slug, name, defaultProfile, mcpUrls, webhookUrl: S.optionalKey(https),
  monthlyBudgetUsd: S.optionalKey(budget), providerKeys: S.optionalKey(keys),
});
const patch = S.Struct({
  name: S.optionalKey(name), defaultProfile: S.optionalKey(defaultProfile), mcpUrls,
  status: S.optionalKey(S.Literals(["active", "suspended"])),
  webhookUrl: S.optionalKey(S.NullOr(https)), monthlyBudgetUsd: S.optionalKey(S.NullOr(budget)),
  providerKeys: S.optionalKey(S.Struct({
    openaiApiKey: S.optionalKey(S.NullOr(token)), codexApiKey: S.optionalKey(S.NullOr(token)), anthropicApiKey: S.optionalKey(S.NullOr(token)),
    geminiApiKey: S.optionalKey(S.NullOr(token)),
    managedAgentId: S.optionalKey(S.NullOr(resource)), managedEnvironmentId: S.optionalKey(S.NullOr(resource)),
  })),
}).check(S.makeFilter(v => Object.keys(v).length > 0));

export const providerKeys = Effect.fnUntraced(function*(key: Keyring, p: ProjectRecord) {
  if (!p.providerKeysEnc) return {} as typeof keys.Type;
  const raw = yield* open(key, p.id, "provider_keys", p.providerKeysEnc);
  return yield* Effect.try({
    try: () => S.decodeUnknownSync(keys)(JSON.parse(raw)),
    catch: () => new CryptoError(),
  });
});

function view(p: ProjectRecord) {
  const { slug, name, status, defaultProfile, apiKeyPrefix, mcpUrls, webhookUrl, providers, createdAt, updatedAt } = p;
  return { slug, name, status, defaultProfile, apiKeyPrefix, mcpUrls, webhookUrl, providers, createdAt, updatedAt,
    hasWebhookSecret: !!p.webhookSecretEnc, monthSpendUsd: p.monthSpendNanos / 1e9,
    monthlyBudgetUsd: p.monthlyBudgetNanos === null ? null : p.monthlyBudgetNanos / 1e9 };
}

const lookup = Effect.fnUntraced(function*(slug: string) {
  const store = yield* ControlPlaneStore;
  const [project] = yield* store.projects({ slug });
  if (!project) return yield* new NotFoundError();
  return project;
});

const configure = Effect.fnUntraced(function*(key: Keyring, p: ProjectRecord, input: typeof patch.Type) {
  if (input.webhookUrl) yield* (yield* WebhookDispatcher).destination(input.webhookUrl);
  if (input.webhookUrl !== undefined) p.webhookUrl = input.webhookUrl;
  if (input.monthlyBudgetUsd !== undefined) {
    p.monthlyBudgetNanos = input.monthlyBudgetUsd === null ? null : Math.round(input.monthlyBudgetUsd * 1e9);
  }
  p.status = input.status ?? p.status;
  p.name = input.name ?? p.name;
  p.defaultProfile = input.defaultProfile ?? p.defaultProfile;
  p.mcpUrls = input.mcpUrls ?? p.mcpUrls;
  if (input.providerKeys) {
    const previous = yield* providerKeys(key, p);
    const merged = { ...previous, ...input.providerKeys };
    const filtered = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null));
    p.providerKeysEnc = Object.keys(filtered).length ? yield* seal(key, p.id, "provider_keys", JSON.stringify(filtered)) : null;
    p.providers = { openaiByok: !!merged.openaiApiKey, codexByok: !!merged.codexApiKey, anthropicByok: !!merged.anthropicApiKey, geminiByok: !!merged.geminiApiKey,
      anthropicManaged: !!(merged.managedAgentId && merged.managedEnvironmentId) };
    const changed: HostedKind[] = [];
    if ((["anthropicApiKey", "managedAgentId", "managedEnvironmentId"] as const)
      .some(k => previous[k] !== (merged[k] ?? undefined))) changed.push("anthropic-managed");
    if (previous.openaiApiKey !== (merged.openaiApiKey ?? undefined)) changed.push("openai-managed");
    if (previous.geminiApiKey !== (merged.geminiApiKey ?? undefined)) changed.push("google-managed");
    return changed;
  }
  return [];
});

export const provision = Effect.fnUntraced(function*(key: Keyring, body: unknown, available?: Options["runnerAvailable"]) {
  const input = yield* decode(create, body);
  const { slug, name, defaultProfile } = input;
  yield* requireEnvironment(defaultProfile, available);
  const { apiKey, webhookSecret } = newCredentials();
  const id = crypto.randomUUID();
  const p: ProjectRecord = {
    id, slug, name, defaultProfile, status: "active", apiKeyHash: hash(apiKey), apiKeyPrefix: apiKey.slice(0, 12),
    webhookSecretEnc: yield* seal(key, id, "webhook_secret", webhookSecret), webhookUrl: null, mcpUrls: [],
    providerKeysEnc: null, providers: { openaiByok: false, codexByok: false, geminiByok: false, anthropicByok: false, anthropicManaged: false },
    monthlyBudgetNanos: null, monthSpendNanos: 0, createdAt: "", updatedAt: "", revision: 0,
  };
  yield* configure(key, p, input);
  if (!(yield* (yield* ControlPlaneStore).saveProject(p))) {
    return yield* new ConflictError({ message: "Project already exists" });
  }
  return { project: view(yield* lookup(slug)), apiKey, webhookSecret };
});

export const projectRequest = Effect.fnUntraced(function*(options: Options,
  save: (p: ProjectRecord, managedChanged: HostedKind[]) => Effect.Effect<boolean, ConflictError | StorageError>,
  method: string, path: string, body?: unknown) {
  const { encryptionKey: key, runnerAvailable } = options;
  if (path === "/v1/projects") {
    if (method === "GET") return { projects: (yield* (yield* ControlPlaneStore).projects()).map(view) };
    if (method === "POST") return yield* provision(key, body, runnerAvailable);
    return yield* new NotFoundError();
  }
  const match = /^\/v1\/projects\/([\w-]+)(?:\/(rotate-key|rotate-webhook-secret))?$/.exec(path);
  if (!match) return yield* new NotFoundError();
  const p = yield* lookup(match[1]!);
  const action = match[2];
  if (!action && method === "GET") return view(p);
  let result;
  let managedChanged: HostedKind[] = [];
  if (!action && method === "PATCH") {
    const input = yield* decode(patch, body);
    if (input.defaultProfile) yield* requireEnvironment(input.defaultProfile, runnerAvailable);
    managedChanged = yield* configure(key, p, input);
  } else if (method === "POST" && action === "rotate-key") {
    const { apiKey } = newCredentials();
    p.apiKeyHash = hash(apiKey);
    p.apiKeyPrefix = apiKey.slice(0, 12);
    result = { apiKey, apiKeyPrefix: p.apiKeyPrefix };
  } else if (method === "POST" && action === "rotate-webhook-secret") {
    const { webhookSecret } = newCredentials();
    p.webhookSecretEnc = yield* seal(key, p.id, "webhook_secret", webhookSecret);
    result = { webhookSecret };
  } else return yield* new NotFoundError();
  if (!(yield* save(p, managedChanged))) {
    return yield* new ConflictError({ message: "Project changed, retry" });
  }
  return result ?? view(yield* lookup(p.slug));
});
