import { sql } from "drizzle-orm";

/** Read-only reporting overlay. Never changes the receipt, pricing, or token basis.
 * Run metadata is server-owned; a company-bound PK lookup cannot fan out receipts.
 * Mixed/incomplete evidence stays unknown: no invented token or cash allocation.
 */
export const attributedCostModel = sql<string>`coalesce((
  select case when r.result_json->'modelAttribution'->>'status' = 'resolved'
    then nullif(r.result_json->'modelAttribution'->>'model', '') else 'unknown' end
  from heartbeat_runs r
  where r.id = "cost_events"."heartbeat_run_id" and r.company_id = "cost_events"."company_id"
    and "cost_events"."provider" = 'openai'
    and r.result_json->'modelAttribution'->>'schema' = 'paperclip.codex-model-attribution.v1'
), "cost_events"."model")`;
