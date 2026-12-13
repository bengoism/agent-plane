ALTER TABLE projects
  ADD COLUMN api_key_prefix text NOT NULL DEFAULT '',
  ADD COLUMN mcp_urls jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(mcp_urls) = 'array'),
  ADD COLUMN provider_keys_enc bytea,
  -- Public presence flags allow inspection without opening the provider envelope.
  ADD COLUMN provider_flags jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN monthly_budget_nanodollars bigint CHECK (monthly_budget_nanodollars > 0),
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN revision bigint NOT NULL DEFAULT 1;

GRANT INSERT, UPDATE ON projects TO agent_plane_admin;
CREATE POLICY provision ON projects FOR INSERT TO agent_plane_admin WITH CHECK (true);
CREATE POLICY configure ON projects FOR UPDATE TO agent_plane_admin USING (true) WITH CHECK (true);
