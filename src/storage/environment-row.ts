import { Schema as S } from "effect";
import { environment, type EnvironmentPatch } from "../contracts/environments.ts";

export function environmentRow(row: Record<string, unknown>) {
  return S.decodeUnknownSync(environment)({
    slug: row.slug, name: row.name, imageRef: row.image_ref, egressMode: row.egress_mode,
    resourceTier: row.resource_tier, enabled: row.enabled === 1 || row.enabled === true,
    allowShell: row.allow_shell === 1 || row.allow_shell === true,
    allowedHosts: typeof row.allowed_hosts === "string" ? JSON.parse(row.allowed_hosts) : row.allowed_hosts,
  });
}

export function environmentParams(slug: string, value: EnvironmentPatch) {
  return [slug, value.name ?? null, value.imageRef ?? null, value.egressMode ?? null,
    value.allowedHosts ? JSON.stringify(value.allowedHosts) : null, value.resourceTier ?? null,
    value.enabled === undefined ? null : Number(value.enabled),
    value.allowShell === undefined ? null : Number(value.allowShell)];
}
