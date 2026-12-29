-- Fix round 4 (QA F58/F59): two facts the Directives fallback
-- needs from a run sample and could not get.
--
-- POST /api/directives falls back to the newest run sample when the fleet
-- snapshot is absent or stale. A sample stored only (agent_id, session_id):
--
--   * agent_id is the JetHatch UUID, but Directives targets are LANES. With no
--     snapshot there was no way to say which UUID is "westi", so the fallback
--     looked samples up by lane key and never matched real data (F59).
--   * pickSession() falls back to the newest PLAIN CHAT when an agent has no
--     orchestrator session. The sample kept that chat's id with no record of
--     what it was, so a stale snapshot could post a directive into it (F58).
--
-- So the writer now records the agent's name and whether the session it
-- paired was an orchestrator session (isOrchestratorSession(), 1/0). Both are
-- nullable: rows written before this migration read as "unknown", and
-- unknown is never treated as an orchestrator (fails closed).
ALTER TABLE sdr_agent_run_samples ADD COLUMN agent_name TEXT;
ALTER TABLE sdr_agent_run_samples ADD COLUMN session_orchestrator INTEGER;
