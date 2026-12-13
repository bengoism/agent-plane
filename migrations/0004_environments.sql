CREATE TABLE environments (
  slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}$'),
  name text NOT NULL,
  image_ref text NOT NULL,
  egress_mode text NOT NULL CHECK (egress_mode IN ('restricted','unrestricted')),
  allowed_hosts jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(allowed_hosts) = 'array'),
  resource_tier text NOT NULL DEFAULT 'standard-1' CHECK (resource_tier IN ('standard-1','standard-2','standard-3')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier) VALUES
  ('minimal','Minimal','minimal','restricted','standard-1'),
  ('dev','Development','dev','restricted','standard-2')
ON CONFLICT (slug) DO NOTHING;

-- Preserve the identity of browser workloads. Require an explicit backend before resuming.
INSERT INTO environments(slug,name,image_ref,egress_mode,resource_tier,enabled)
SELECT 'studio-heavy','Browser and office','browser-office','restricted','standard-3',false
WHERE EXISTS (SELECT FROM projects WHERE default_profile='studio-heavy')
   OR EXISTS (SELECT FROM agent_runs WHERE profile='studio-heavy')
ON CONFLICT (slug) DO NOTHING;

ALTER TABLE projects DROP CONSTRAINT projects_default_profile_check,
  ADD CHECK (default_profile ~ '^[a-z0-9][a-z0-9-]{1,48}$');
ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_profile_check,
  ADD CHECK (profile ~ '^[a-z0-9][a-z0-9-]{1,48}$');
UPDATE projects SET default_profile='minimal' WHERE default_profile='light-mcp';
UPDATE agent_runs SET profile='minimal' WHERE profile='light-mcp';

ALTER TABLE environments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON environments FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON environments TO agent_plane_admin;
GRANT SELECT ON environments TO agent_plane_tenant;
CREATE POLICY manage_environments ON environments TO agent_plane_admin USING (true) WITH CHECK (true);
CREATE POLICY available_environments ON environments FOR SELECT TO agent_plane_tenant USING (enabled);
