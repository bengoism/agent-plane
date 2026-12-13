import type { ContainerProfile, NormalizedRunEvent, Usage } from "../contracts/index.ts";

export const statuses = ["running", "completed", "failed", "cancelled", "budget_exceeded"] as const;
export type Status = typeof statuses[number];
export type Harness = "codex" | "anthropic-managed";

export interface Run {
  id: string;
  project: string;
  harness: Harness;
  model: string;
  profile: ContainerProfile;
  status: Status;
  evalGroupId?: string;
  externalSessionId?: string;
  usage: Usage;
  maxUsdNanos: number;
  traceBlobKey: string;
  errorMessage?: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  startedAt: string;
  completedAt?: string;
  durationMs: number;
  lastSeq: number;
  toolCalls: number;
  finalText?: string;
}

export type Filters = Partial<Pick<Run, "project" | "status" | "harness" | "evalGroupId">> & { limit?: number };

export interface CleanupHandle {
  runId: string;
  session: string;
  vault?: string;
}

export interface ControlPlaneStore {
  saveHandle(handle: CleanupHandle): Promise<void>;
  handles(): Promise<CleanupHandle[]>;
  removeHandle(id: string): Promise<void>;
  create(run: Run): Promise<void>;
  get(id: string, project?: string): Promise<Run | undefined>;
  list(filters: Filters): Promise<Run[]>;
  // Atomically append and update the materialized view. Single writer per run.
  append(run: Run, event: NormalizedRunEvent): Promise<void>;
  events(id: string, after: number): Promise<NormalizedRunEvent[]>;
}

export interface TraceBlobStore {
  put(key: string, gzip: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
}
