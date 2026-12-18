import { HarnessError } from "../errors.ts";

// Bound incomplete lines as well as multi-line events, including ignored fields.
// Never pass raw provider frames (signatures, headers, binary deltas) to trace.
export function sseFrames<A>(known: Set<string>, parse: (raw: unknown, name: string) => A | undefined) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "", name = "", data = "", size = 0;
  return function* feed(chunk: Uint8Array) {
    for (let offset = 0; offset < chunk.length; offset += 16384) {
      const part = decoder.decode(chunk.subarray(offset, offset + 16384), { stream: true });
      let start = 0;
      while (start < part.length) {
        const end = part.indexOf("\n", start);
        const segment = part.slice(start, end < 0 ? undefined : end);
        if ((size += segment.length + 1) > 1024 * 1024) throw new HarnessError();
        line += segment;
        if (end < 0) break;
        start = end + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) {
          if (data && data.trim() !== "[DONE]" && (!name || known.has(name))) {
            const event = parse(JSON.parse(data), name);
            if (event) yield event;
          }
          data = name = "";
          size = 0;
        } else if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5) + "\n";
        line = "";
      }
    }
  };
}
