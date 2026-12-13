import { randomBytes } from "node:crypto";
import { AnthropicManagedHarnessAdapter } from "../runner/anthropic-managed-adapter.ts";
import { CodexHarnessAdapter } from "../runner/codex-adapter.ts";
import { LocalBlobs, LocalStore } from "../storage/local-store.ts";
import { hash, type Project } from "./config.ts";
import { recover } from "./control-plane.ts";
import { createControlServer } from "./http.ts";

const env = process.env;
const dir = env.AGENT_PLANE_DIR ?? ".agent-plane";
const store = new LocalStore(dir);
const blobs = new LocalBlobs(dir);
const projects = ["bengt", "zaga"].map((slug): Project => {
  const setting = (key: string) => env[slug.toUpperCase() + "_" + key];
  const apiKey = env.ANTHROPIC_API_KEY;
  const agentId = setting("AGENT_ID");
  const environmentId = setting("ENVIRONMENT_ID");
  return {
    slug, apiKeyHash: hash(setting("API_KEY") || randomBytes(32).toString("hex")),
    defaultProfile: slug === "bengt" ? "studio-heavy" : "light-mcp",
    mcpUrls: setting("MCP_URLS")?.split(","),
    webhookSecret: setting("WEBHOOK_SECRET"), webhookUrl: setting("WEBHOOK_URL"),
    adapters: {
      codex: new CodexHarnessAdapter(),
      "anthropic-managed": apiKey && agentId && environmentId
        ? new AnthropicManagedHarnessAdapter({ apiKey, agentId, environmentId }) : undefined,
    },
  };
});

const options = { projects, store, blobs, localInspector: true, adminToken: env.AGENT_PLANE_ADMIN_TOKEN };
await recover(options);
const app = createControlServer(options);
app.server.listen(Number(env.PORT ?? 8787), "127.0.0.1", () => {
  const address = app.server.address();
  if (address && typeof address !== "string") console.log("http://127.0.0.1:" + address.port + "/ui");
});
async function stop() {
  await app.close();
  store.close();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
