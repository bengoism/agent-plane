BEGIN;
ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_harness_check;
ALTER TABLE agent_runs ADD CHECK (harness IN ('codex','claude-sdk','anthropic-managed'));
ALTER TABLE projects ADD CHECK (id <> '');

-- The Hyperdrive login must be NOINHERIT, without ownership or BYPASSRLS.
-- Give it membership in these roles only. Every transaction explicitly switches.
CREATE ROLE agent_plane_tenant NOLOGIN;
CREATE ROLE agent_plane_admin NOLOGIN;
GRANT USAGE ON SCHEMA public TO agent_plane_tenant, agent_plane_admin;
GRANT SELECT ON projects, agent_runs, agent_run_events TO agent_plane_tenant, agent_plane_admin;
GRANT INSERT, UPDATE ON agent_runs TO agent_plane_tenant;
GRANT INSERT ON agent_run_events TO agent_plane_tenant;
GRANT UPDATE(cleanup_handle) ON agent_runs TO agent_plane_admin;

CREATE POLICY directory ON projects FOR SELECT TO agent_plane_admin USING (true);
CREATE POLICY inspect_runs ON agent_runs FOR SELECT TO agent_plane_admin USING (true);
CREATE POLICY inspect_events ON agent_run_events FOR SELECT TO agent_plane_admin USING (true);
CREATE POLICY reconcile ON agent_runs FOR UPDATE TO agent_plane_admin USING (true);

CREATE POLICY tenant_project ON projects FOR SELECT TO agent_plane_tenant
  USING (id = current_setting('app.project_id', true));
CREATE POLICY tenant_run ON agent_runs TO agent_plane_tenant
  USING (project_id = current_setting('app.project_id', true))
  WITH CHECK (project_id = current_setting('app.project_id', true));
-- The subquery is itself subject to tenant_run.
CREATE POLICY tenant_events ON agent_run_events TO agent_plane_tenant
  USING (EXISTS (SELECT FROM agent_runs WHERE id = run_id))
  WITH CHECK (EXISTS (SELECT FROM agent_runs WHERE id = run_id));
COMMIT;
