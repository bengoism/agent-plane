// Match the wire units throughout: milliseconds and billionths of a dollar.
const pad = n => String(n).padStart(2, "0");

export function dur(ms) {
  if (ms > 0 && ms < 1000) return Math.round(ms) + "ms";
  const seconds = Math.round(ms / 1000);
  if (ms < 10000) return Math.round(ms / 100) / 10 + "s";
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + pad(seconds % 60) + "s";
}

export function clock(ms) {
  return pad(Math.floor(ms / 60000)) + ":" + pad(Math.floor(ms / 1000) % 60);
}

export function money(nanos) {
  if (nanos > 0 && nanos < 5_000_000) return "<$0.01";
  return "$" + (Math.round(nanos / 1e7) / 100).toFixed(2);
}

export const tok = n => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
export const pct = (part, total) => total ? Math.round(part / total * 100) + "%" : "—";
export const stamp = ts => new Date(ts).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "medium" });
export const title = r => [r.metadata?.title, r.metadata?.task, r.metadata?.name].find(v => typeof v === "string" && v.trim()) || r.id;

export function parse(value) {
  try { return JSON.parse(value); } catch { return value; } // previews can be truncated
}
