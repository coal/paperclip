-- SYN-2903: support index for the `issue_dependencies_blocked` coalesce lookup.
--
-- That lookup replaced an unconditional insert: the row is an audit trail of a
-- refusal, and the recovery sweep re-derives the same refusal for the same issue
-- roughly every 30s for as long as the blocker stands, so the insert was a
-- generator with no termination condition (~14,900 rows/day, 86% of every wakeup
-- row the platform writes).
--
-- Coalescing needs to find the existing row first, and that probe has no usable
-- index. `agent_wakeup_requests_company_agent_status_idx` is not a substitute:
-- its prefix (company_id, agent_id, status='skipped') already selects ~69k rows
-- for a single agent, so the planner correctly rejects it and sequentially scans
-- the whole table instead. Measured on the live control plane at 636,699 rows:
--
--   without this index   Seq Scan, 124.072 ms, 636,699 rows removed by filter
--   with this index      Index Scan, 0.019 ms
--
-- `payload ->> 'issueId'` is indexed as an expression because it is what makes
-- the probe exact. The blocker-set equality stays an ordinary filter, which is
-- cheap once the scan is narrowed to a single issue.
--
-- Built WITHOUT CONCURRENTLY deliberately. Drizzle applies migrations inside a
-- transaction and CREATE INDEX CONCURRENTLY cannot run in one, which is why no
-- migration in this repo uses it. The cost of the exclusive lock was measured
-- rather than assumed: 446 ms on 636,699 rows, taken at startup before the
-- server accepts requests.
--
-- Caveat recorded rather than hidden: the safety checker scales this table to
-- estimatedRows=13,197,750 for a large deployment, roughly 20x our row count, so
-- the lock there would be on the order of ten seconds rather than half a second.
-- That is acceptable at startup before traffic and is the reason this is ignored
-- inline with a measurement rather than silently baselined; anyone porting this
-- migration upstream should re-time it against their own row count first.
-- paperclip:migration-safety-ignore large-create-index-not-concurrently: CREATE INDEX CONCURRENTLY cannot run inside the transaction drizzle applies migrations in, which is why no migration in this repo uses it. Lock measured at 446 ms on 636,699 live rows, taken at startup before the server accepts requests.
CREATE INDEX IF NOT EXISTS "agent_wakeup_requests_blocked_coalesce_idx"
	ON "agent_wakeup_requests" USING btree ("company_id","agent_id","source",(("payload" ->> 'issueId')))
	WHERE "reason" = 'issue_dependencies_blocked' AND "status" = 'skipped';--> statement-breakpoint
ANALYZE "agent_wakeup_requests";
