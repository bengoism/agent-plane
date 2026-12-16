import { parse } from "./format.js";

// The server appends one gzipSync member per turn. Some browsers reject
// trailing members. Accept a boundary only after the decoder verifies it.
export async function decodeTrace(blob, signal) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let start = 0;
  const parts = [];
  for (let i = 1; i <= bytes.length; i++) {
    if (i < bytes.length && (bytes[i] !== 0x1f || bytes[i + 1] !== 0x8b || bytes[i + 2] !== 8 || bytes[i + 3] !== 0)) continue;
    signal.throwIfAborted();
    try {
      const stream = blob.slice(start, i).stream().pipeThrough(new DecompressionStream("gzip"), { signal });
      parts.push(await new Response(stream).text());
      start = i;
    } catch (error) {
      // A header-like sequence inside compressed data isn't a boundary.
      if (i === bytes.length || signal.aborted) throw error;
    }
  }
  return parts.join("").split("\n").filter(Boolean).map(parse);
}

export function rawRow(frame, index, provider) {
  const number = provider ? index + 1 : frame.seq;
  const label = typeof frame?.type === "string" ? frame.type : typeof frame?.event === "string" ? frame.event : "trace";
  const text = JSON.stringify(frame);
  let preview = text;
  if (!provider) {
    const { runId, ts, seq, type, ...fields } = frame;
    preview = JSON.stringify(fields);
  }
  return { id: (provider ? "p" : "f") + number, number, label, frame, text, preview: preview.slice(0, 240) };
}
