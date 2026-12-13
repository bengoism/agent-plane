import { canonicalProfile, slugPattern } from "../contracts/environments.ts";
import { ProvisionError } from "../errors.ts";

export function runnerOrigins(raw: string | undefined) {
  const invalid = () => new ProvisionError({ message: "Invalid or missing RUNNER_ENVIRONMENTS" });
  if (!raw || !/^[!-~]{1,4096}$/.test(raw)) throw invalid();
  const origins: Record<string, string> = Object.create(null);
  for (const pair of raw.split(",")) {
    const [slug, value, extra] = pair.split("=");
    const url = value && URL.parse(value);
    if (!slug || !slugPattern.test(slug) || canonicalProfile(slug) !== slug || Object.hasOwn(origins, slug) ||
        extra !== undefined || !url || !/^https?:\/\/[^/?#@\\]+\/?$/.test(value)) throw invalid();
    origins[slug] = url.origin;
  }
  return origins;
}
