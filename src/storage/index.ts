import type { OpenAISession, GoogleSession } from "../runner/harness.ts";
import type { Environment, EnvironmentPatch } from "../contracts/environments.ts";
import { Context, type Effect } from "effect";
import type { StorageError } from "../errors.ts";
import type { ContainerProfile, HarnessKind, NormalizedRunEvent, Usage } from "../contracts/index.ts";

export const statuses = ["running", "completed", "failed", "cancelled", "budget_exceeded"] as const;
export type Status = typeof statuses[number];
export type Harness = HarnessKind;

export interface Run {
  id: string;
  project: string;
  harness: Harness;
  model: string;
  profile: ContainerProfile;
  status: Status;
  evalGroupId?: string;
  externalSessionId?: string;
  externalEnvironmentId?: string;
  usage: Usage;
  maxUsdNanos: number;
  monthBaseNanos?: number;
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
  google?: GoogleSession;
  openai?: OpenAISession;
}

type Stored<A> = Effect.Effect<A, StorageError>;
export const ControlPlaneStore = Context.Service<ControlPlaneStore>("agent-plane/ControlPlaneStore");
export const TraceBlobStore = Context.Service<TraceBlobStore>("agent-plane/TraceBlobStore");

export interface ProjectRecord {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  defaultProfile: ContainerProfile;
  apiKeyHash: Buffer;
  apiKeyPrefix: string;
  mcpUrls: readonly string[];
  webhookUrl: string | null;
  webhookSecretEnc: Buffer | null;
  providerKeysEnc: Buffer | null;
  providers: { openaiByok?: boolean; codexByok: boolean; geminiByok: boolean; anthropicByok: boolean; anthropicManaged: boolean };
  monthlyBudgetNanos: number | null;
  monthSpendNanos: number;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

// Only admission counts outstanding run ceilings against the available balance.
export type ProjectFilter = { slug?: string; digest?: Buffer; includeReservations?: boolean };

export interface ControlPlaneStore {
  environments(project?: string, slug?: string): Stored<Environment[]>;
  createEnvironment(value: Environment): Stored<Environment | undefined>;
  patchEnvironment(slug: string, values: EnvironmentPatch): Stored<Environment | undefined>;
  projects(filter?: ProjectFilter): Stored<ProjectRecord[]>;
  // Revision 0 inserts, subsequent writes compare and advance the revision.
  saveProject(record: ProjectRecord): Stored<boolean>;
  saveHandle(handle: CleanupHandle, project: string): Stored<void>;
  handles(project?: string): Stored<CleanupHandle[]>;
  removeHandle(id: string, project?: string): Stored<void>;
  create(run: Run): Stored<void>;
  get(id: string, project?: string): Stored<Run | undefined>;
  list(filters: Filters): Stored<Run[]>;
  // Atomically append and update the materialized view. Single writer per run.
  append(run: Run, event: NormalizedRunEvent): Stored<void>;
  events(id: string, after: number, project?: string): Stored<NormalizedRunEvent[]>;
}

export interface TraceBlobStore {
  put(key: string, gzip: Uint8Array, secrets?: readonly string[]): Stored<void>;
  get(key: string): Stored<Uint8Array | undefined>;
}
