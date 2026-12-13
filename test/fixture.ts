export function batch(input: number, id = "1") {
  const values = {
    "event.kind": "response.completed", input_token_count: String(input),
    cached_token_count: "0", cache_write_token_count: "0", output_token_count: "0",
  };
  return JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{
    timeUnixNano: "0", observedTimeUnixNano: id,
    attributes: Object.entries(values).map(([key, n]) => ({
      key, value: key.includes("cache") ? { intValue: n } : { stringValue: n },
    })),
  }] }] }] });
}
