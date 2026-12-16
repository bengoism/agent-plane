const sensitive = /authorization|api[-_ ]?key|bearer|password|secret|token$|cookie|signature|credential/i;

export function mask(text: string, secrets: readonly string[]) {
  // Determine every sensitive interval on the original input. Never substitute
  // inside a previous replacement or break a prefix before matching it.
  const ranges: [number, number][] = [];
  for (const pattern of [
    /(?:authorization|x-api-key|api[-_ ]?key|access[-_ ]?token|secret|password)["']?\s*[:=]\s*[^\r\n]+/gi,
    /bearer\s+[^\s"']+/gi,
    /AIza[\w-]{35}/g,
    /(?:ap_live_|(?<![a-z0-9])[a-z0-9]+_run_|sk-|ah_proj_|whsec_|gh[pousr]_)[\w.+/~=-]+/gi,
    /https?:\/\/[^\s"'?]+\?[^\s"']+/gi,
    /data:image\/[\w.+-]+;base64,[\w+/=-]+|[\w+\/=-]{256,}/gi,
  ]) {
    for (const match of text.matchAll(pattern)) {
      if (ranges.length >= 2048) return "[redacted]";
      ranges.push([match.index, match.index + match[0].length]);
    }
  }
  return maskKnownSecrets(text, secrets, ranges);
}

// For replayable prompts, match only known values and preserve ordinary URLs and data.
export function maskKnownSecrets(text: string, secrets: readonly string[], ranges: [number, number][] = []) {
  for (const secret of new Set(secrets)) {
    if (!secret) continue;
    for (let i = text.indexOf(secret); i !== -1; i = text.indexOf(secret, i + 1)) {
      if (ranges.length >= 2048) return "[redacted]";
      ranges.push([i, i + secret.length]);
    }
  }
  let result = "";
  let end = 0;
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    if (from >= end) result += text.slice(end, from) + "[redacted]";
    end = Math.max(to, end);
  }
  return result + text.slice(end);
}

// Sanitize before truncation, including unknown raw fields and object keys.
export function redact(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 48) return "[redacted]";
  if (typeof value === "string") return mask(value, secrets);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(v => redact(v, secrets, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [
    mask(k, secrets), sensitive.test(k) || (k === "data" && "type" in value && value.type === "image")
      ? "[redacted]" : redact(v, secrets, depth + 1),
  ]));
}
