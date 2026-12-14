import { Schema as S, SchemaGetter } from "effect";

export const slugPattern = /^[a-z0-9][a-z0-9-]{1,48}$/;
export const environmentSlug = S.String.check(S.isPattern(slugPattern));

// Older clients can continue sending the pre-migration profile.
export const canonicalProfile = (value: string) => value === "light-mcp" ? "minimal" : value;
export const profileSlug = environmentSlug.pipe(S.decode({
  decode: SchemaGetter.transform(canonicalProfile), encode: SchemaGetter.transform(value => value),
}));

// Require exact, canonical DNS names. URL parsing also rejects numeric IPv4 aliases.
export function validHost(host: string) {
  return host.length <= 253 && /\.[a-z][a-z0-9-]*$/.test(host) &&
    !/\.(localhost|local|internal|lan|home|arpa|onion)$/.test(host) &&
    host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) &&
    URL.parse("https://" + host)?.hostname === host;
}

export const stockImage = ({ imageRef }: { imageRef: string }) => imageRef === "minimal" || imageRef === "dev" || imageRef === "browser-office";

// Allow registry ports, tags and digest pins, never URL schemes or userinfo.
const image = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?::[0-9]+(?=\/))?(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*(?::[a-zA-Z0-9_][a-zA-Z0-9._-]*)?(?:@sha256:[a-f0-9]{64})?$/;
export const runnerPolicy = S.Struct({
  imageRef: S.String.check(S.isMaxLength(256), S.isPattern(image)),
  egressMode: S.Literals(["restricted", "unrestricted"]),
  allowedHosts: S.Array(S.String.check(S.makeFilter(validHost))).check(S.isMaxLength(32),
    S.makeFilter(hosts => new Set(hosts).size === hosts.length)),
  resourceTier: S.Literals(["standard-1", "standard-2", "standard-3"]),
});
export type RunnerPolicy = typeof runnerPolicy.Type;

export const environment = S.Struct({
  slug: environmentSlug,
  name: S.Trim.check(S.isMinLength(1), S.isMaxLength(120), S.isPattern(/^[^\x00-\x1f]+$/u)),
  ...runnerPolicy.fields,
  enabled: S.Boolean,
  allowShell: S.Boolean,
});
export type Environment = typeof environment.Type;
export type EnvironmentPatch = Partial<Omit<Environment, "slug">>;
