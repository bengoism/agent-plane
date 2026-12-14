import { Effect, Schema as S } from "effect";
import { decode } from "../contracts/index.ts";
import { canonicalProfile, environment, stockImage, type Environment } from "../contracts/environments.ts";
import { ConflictError, NotFoundError, ValidationError } from "../errors.ts";
import { ControlPlaneStore } from "../storage/index.ts";
import type { Options } from "./config.ts";

const { slug, name, imageRef, egressMode, allowedHosts, resourceTier, enabled, allowShell } = environment.fields;
const updates = {
  allowShell: S.optionalKey(allowShell),
  name: S.optionalKey(name), imageRef: S.optionalKey(imageRef), egressMode: S.optionalKey(egressMode),
  allowedHosts: S.optionalKey(allowedHosts), resourceTier: S.optionalKey(resourceTier), enabled: S.optionalKey(enabled),
};
const create = S.Struct({ ...updates, slug: slug.check(S.makeFilter(value => canonicalProfile(value) === value)), name, imageRef });
const patch = S.Struct(updates).check(S.makeFilter(value => Object.keys(value).length > 0));

export const requireEnvironment = Effect.fnUntraced(function*(profile: string,
  available: NonNullable<Options["runnerAvailable"]> = stockImage, project?: string) {
  const [value] = yield* (yield* ControlPlaneStore).environments(project, profile);
  if (!value?.enabled || !available(value)) return yield* new ValidationError({ message: "Environment unavailable" });
  return value;
});

export const environmentRequest = Effect.fnUntraced(function*(options: Options, project: string | undefined,
  method: string, path: string, body?: unknown) {
  const store = yield* ControlPlaneStore;
  const available = options.runnerAvailable ?? stockImage;
  const view = (value: Environment) => ({ ...value, runnerAvailable: available(value) });
  if (path === "/v1/environments" && method === "GET") {
    return { environments: (yield* store.environments(project)).map(view) };
  }
  if (project) return yield* new NotFoundError();
  if (path === "/v1/environments" && method === "POST") {
    const input = yield* decode(create, body);
    const value = yield* store.createEnvironment({
      egressMode: "restricted", resourceTier: "standard-1", enabled: true, allowShell: false, allowedHosts: [], ...input,
    });
    if (!value) return yield* new ConflictError({ message: "Environment already exists" });
    return view(value);
  }
  const id = /^\/v1\/environments\/([^/]+)$/.exec(path)?.[1];
  if (id && method === "PATCH") {
    const value = yield* store.patchEnvironment(yield* decode(slug, id), yield* decode(patch, body));
    if (value) return view(value);
  }
  return yield* new NotFoundError();
});
