import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { RunContract } from "../contracts/index.ts";
import type { HarnessAdapter } from "../runner/harness.ts";
import type { ControlPlaneStore, Harness, TraceBlobStore } from "../storage/index.ts";
import { mask } from "../runner/redact.ts";

export interface Project {
  slug: string;
  apiKeyHash: Buffer;
  defaultProfile: "light-mcp" | "studio-heavy";
  mcpUrls?: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  adapters: Partial<Record<Harness, HarnessAdapter>>;
}

export interface Options {
  store: ControlPlaneStore;
  blobs: TraceBlobStore;
  projects: Project[];
  adminToken?: string;
  localInspector?: boolean;
  allowLocalWebhooks?: boolean;
}

export const hash = (value: string) => createHash("sha256").update(value).digest();
export function authenticate(token: string, projects: Project[]) {
  const digest = hash(token);
  let project: Project | undefined;
  for (const p of projects) if (timingSafeEqual(digest, p.apiKeyHash)) project = p;
  return token ? project : undefined;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const label = z.string().regex(/^[\w-]{1,80}$/);
export const message = z.strictObject({ text: z.string().trim().min(1) });
const money = (usd: number) => Number.isSafeInteger(Math.round(usd * 1e9)) && Math.round(usd * 1e9) / 1e9 === usd;
export const create = z.strictObject({
  harness: z.enum(["codex", "anthropic-managed"]),
  model: z.enum(["gpt-6.3-astra", "claude-opus-5-5"]),
  profile: RunContract.shape.containerProfile.optional(),
  prompt: message.shape.text,
  mcpServers: RunContract.shape.mcpServers.max(16).default([]),
  budget: RunContract.shape.budget.refine(b => money(b.maxUsd) && money(b.softWarnUsd)),
  metadata: z.record(z.string(), z.json()).default({}),
  evalGroupId: label.optional(),
  webhookUrl: z.url().max(2048).optional(),
}).refine(v => (v.harness === "codex") === (v.model === "gpt-6.3-astra"))
  .refine(v => v.harness === "codex" || (Math.round(v.budget.maxUsd * 100) / 100 === v.budget.maxUsd &&
    v.mcpServers.every(s => !Object.keys(s.headers ?? {}).length)))
  .refine(v => new Set(v.mcpServers.map(s => s.name)).size === v.mcpServers.length)
  .refine(v => v.mcpServers.every(s => Object.keys(s.headers ?? {}).length <= 8));

export function validateInput(input: z.infer<typeof create>, project: Project, secrets: string[]) {
  if (input.evalGroupId && mask(input.evalGroupId, secrets) !== input.evalGroupId) {
    throw new ApiError(400, "Invalid eval group");
  }
  for (const server of input.mcpServers) {
    if (!server.url.startsWith("https://") || !project.mcpUrls?.includes(server.url)) {
      throw new ApiError(400, "Unconfigured MCP URL");
    }
  }
}
