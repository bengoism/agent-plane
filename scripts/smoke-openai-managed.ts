// The Agents API spend limit is best effort. Keep the hard cap by making
// read-only requests that never provision compute or submit model input.
import { Effect, Schema as S } from "effect";
import { HarnessError } from "../src/errors.ts";
import { openaiUsage, resource, turnSchema } from "../src/runner/openai-managed-sse.ts";

const key = process.env.OPENAI_API_KEY;
const session = process.env.OPENAI_SMOKE_SESSION_ID;
const probe = Effect.tryPromise({
  try: async signal => {
    if (!key || !/^[!-~]+$/.test(key) || (session && !S.is(resource)(session))) throw new HarnessError();
    const path = session ? "/" + session + "/turns?limit=1&order=desc"
      : "?limit=1&metadata[request_id]=" + crypto.randomUUID();
    const response = await fetch("https://api.openai.com/v1/agents/sessions" + path, {
      method: "GET", signal, redirect: "error", headers: { Authorization: "Bearer " + key, "OpenAI-Beta": "agents=v1" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HarnessError();
    }
    const raw: unknown = await response.json();
    if (!session) return S.decodeUnknownSync(S.Struct({ data: S.Array(S.Unknown), has_more: S.Boolean }))(raw).data.length === 0;
    const [turn] = S.decodeUnknownSync(S.Struct({ data: S.Array(turnSchema) }))(raw).data;
    if (!turn?.usage || turn.session_id !== session) return false;
    openaiUsage("gpt-6.3-astra", turn.usage);
    return true;
  },
  catch: () => new HarnessError(),
});
const ok = await Effect.runPromise(probe.pipe(Effect.timeout(10000), Effect.orElseSucceed(() => false)));
if (ok) console.log("Agents API read-only probe passed.");
else {
  console.error("Agents API probe failed. Check OPENAI_API_KEY, access and optional smoke session.");
  process.exitCode = 1;
}
