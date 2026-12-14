export function batch(input: number, id = "1", { cached = 0, writes = 0, output = 0 } = {}) {
  const values = {
    "event.kind": "response.completed", input_token_count: String(input),
    cached_token_count: String(cached), cache_write_token_count: String(writes), output_token_count: String(output),
  };
  return JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{
    timeUnixNano: "0", observedTimeUnixNano: id,
    attributes: Object.entries(values).map(([key, n]) => ({
      key, value: key.includes("cache") ? { intValue: n } : { stringValue: n },
    })),
  }] }] }] });
}
