import { capacity } from "./config.ts";
import { Effect } from "effect";
import { registry } from "../runner/registry.ts";
import { encryptionKey } from "../storage/crypto.ts";
import { ControlPlaneStore } from "../storage/index.ts";
import { LocalStoreLayer } from "../storage/local-store.ts";
import { createControlServer } from "./http.ts";
import { provision } from "./projects.ts";
import { NodeWebhooks } from "./webhooks.ts";

const env = process.env;
const dir = env.AGENT_PLANE_DIR ?? ".agent-plane";
if (!env.ADMIN_TOKEN) throw new Error("Set ADMIN_TOKEN");
const key = await Effect.runPromise(encryptionKey(env.ENCRYPTION_KEY ?? "")).catch(() => {
  throw new Error("Set ENCRYPTION_KEY to a 32-byte base64 or hex key or a comma-separated kid:key list");
});
const storage = LocalStoreLayer(dir);
await Effect.runPromise(Effect.gen(function*() {
  const store = yield* ControlPlaneStore;
  if (!(yield* store.projects()).length && !(yield* store.list({ limit: 1 })).length) {
    yield* provision(key, { slug: "demo", name: "Demo", defaultProfile: "minimal" });
  }
}).pipe(Effect.provide(storage), Effect.provide(NodeWebhooks)));

const app = await createControlServer({
  encryptionKey: key, adapters: registry, adminToken: env.ADMIN_TOKEN,
  limits: capacity(env),
  retainGoogleInteractions: env.GOOGLE_MANAGED_RETAIN_INTERACTIONS === "true",
  platform: { codexApiKey: env.CODEX_API_KEY, anthropicApiKey: env.ANTHROPIC_API_KEY, geminiApiKey: env.GEMINI_API_KEY,
    openaiManagedApiKey: env.OPENAI_MANAGED_API_KEY, googleManagedApiKey: env.GOOGLE_MANAGED_API_KEY },
}, storage);
app.server.listen(Number(env.PORT ?? 8787), "127.0.0.1", () => {
  const address = app.server.address();
  if (address && typeof address !== "string") console.log("http://127.0.0.1:" + address.port + "/ui");
});
process.once("SIGTERM", app.close);
process.once("SIGINT", app.close);
