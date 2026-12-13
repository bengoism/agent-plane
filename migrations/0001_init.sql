BEGIN;
CREATE TABLE projects (
  id text PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  default_profile text NOT NULL CHECK (default_profile IN ('studio-heavy','light-mcp')),
  api_key_hash bytea NOT NULL UNIQUE CHECK (octet_length(api_key_hash) = 32),
  webhook_url text,
  webhook_secret_enc bytea,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agent_runs (
  id uuid PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id),
  harness text NOT NULL CHECK (harness IN ('codex','anthropic-managed')),
  model text NOT NULL,
  profile text NOT NULL CHECK (profile IN ('studio-heavy','light-mcp')),
  status text NOT NULL CHECK (status IN ('running','completed','failed','cancelled','budget_exceeded')),
  eval_group_id text,
  external_session_id text,
  cleanup_handle jsonb,
  input_tokens bigint NOT NULL DEFAULT 0,
  cached_input_tokens bigint NOT NULL DEFAULT 0,
  cache_write_input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cost_nanodollars bigint NOT NULL DEFAULT 0 CHECK (cost_nanodollars >= 0),
  max_usd_nanodollars bigint NOT NULL CHECK (max_usd_nanodollars > 0),
  trace_blob_key text NOT NULL UNIQUE,
  error_message text,
  metadata_json jsonb NOT NULL DEFAULT '{}',
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  duration_ms bigint NOT NULL DEFAULT 0,
  last_seq bigint NOT NULL DEFAULT 0,
  tool_calls integer NOT NULL DEFAULT 0,
  final_text text
);
CREATE INDEX runs_by_project ON agent_runs(project_id, created_at DESC);
CREATE INDEX runs_by_eval ON agent_runs(project_id, eval_group_id, created_at DESC);

CREATE TABLE agent_run_events (
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq bigint NOT NULL CHECK (seq > 0),
  ts timestamptz NOT NULL,
  type text NOT NULL,
  payload_json jsonb NOT NULL,
  PRIMARY KEY (run_id, seq)
);
-- Private to the control-plane backend. No direct Data API access.
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_run_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON projects, agent_runs, agent_run_events FROM PUBLIC;
COMMIT;
