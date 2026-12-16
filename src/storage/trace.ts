import { gunzipSync, gzipSync } from "node:zlib";
import { traceFrameBytes } from "../contracts/stream.ts";
import { redact } from "../runner/redact.ts";

export const turnBytes = 2 * 1024 * 1024;
export const truncated = '{"truncated":true}\n';

// Keep byte counts exact even for multi-byte text and many tiny records.
// Reserve room for one complete marker. Never retain a partial JSON line.
export class TraceBuffer {
  private data = Buffer.alloc(0);
  private limit: number;
  length = 0;
  full = false;

  constructor(limit = turnBytes) { this.limit = limit; }

  append(raw: unknown, secrets: readonly string[]) {
    if (this.full) return;
    const encoded = JSON.stringify(raw) + "\n";
    if (Buffer.byteLength(encoded) > traceFrameBytes) return this.truncate();
    // A secret may overlap the marker key. Only this whole fixed record is public.
    const line = encoded === truncated ? truncated : JSON.stringify(redact(raw, secrets)) + "\n";
    const bytes = Buffer.byteLength(line);
    if (bytes > traceFrameBytes || this.length + bytes + truncated.length > this.limit) return this.truncate();
    this.write(line, bytes);
  }

  truncate() {
    if (!this.full) this.write(truncated, truncated.length);
    this.full = true;
  }

  private write(line: string, bytes: number) {
    if (this.length + bytes > this.data.length) {
      const capacity = Math.max(this.length + bytes, this.data.length * 2, 4096);
      const next = Buffer.alloc(Math.min(this.limit, capacity));
      this.data.copy(next);
      this.data = next;
    }
    this.length += this.data.write(line, this.length);
  }

  gzip() { return gzipSync(this.data.subarray(0, this.length)); }
}

// Allow one full new turn after a capped object, including gzip overhead.
const storedBytes = 2 * turnBytes;
const inputBytes = storedBytes + turnBytes;
export const maxStoredBytes = storedBytes + 64 * 1024;

export function cleanTrace(data: Uint8Array, secrets: readonly string[]) {
  if (data.byteLength > maxStoredBytes + turnBytes) return gzipSync(truncated);
  let raw: Buffer;
  try {
    raw = gunzipSync(data, { maxOutputLength: inputBytes });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return gzipSync(truncated);
    throw error;
  }
  const clean = new TraceBuffer(storedBytes);
  for (let start = 0; start < raw.length && !clean.full;) {
    const newline = raw.indexOf(10, start);
    const end = newline < 0 ? raw.length : newline;
    if (end - start + 1 > traceFrameBytes) clean.truncate();
    else if (end > start) clean.append(JSON.parse(raw.toString("utf8", start, end)), secrets);
    start = end + 1;
  }
  return clean.gzip();
}
