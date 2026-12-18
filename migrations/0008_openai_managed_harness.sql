ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_harness_check,
  ADD CONSTRAINT agent_runs_harness_check CHECK (harness IN ('codex','claude-sdk','anthropic-managed','agy','google-managed','openai-managed'));
