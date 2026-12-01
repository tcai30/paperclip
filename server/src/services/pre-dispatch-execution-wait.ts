import { and, eq, sql } from "drizzle-orm";
import { agentWakeupRequests, environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, issueRecoveryActions, type Db } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { executionStartedEventPredicate, noRetainedExecutionPredicate } from "./pre-dispatch-execution-evidence.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

/** Admission denied by an existing hold is not a provider attempt. Require the
 * dispatcher's receipt and absence of execution authority, resources and events. */
function preDispatchExecutionWaitPredicate() {
  return sql`coalesce(
    ${heartbeatRuns.runtimeMode} = 'legacy' AND ${heartbeatRuns.status} = 'cancelled'
    AND ${heartbeatRuns.finishedAt} IS NOT NULL
    AND ${heartbeatRuns.errorCode} = 'execution_reconciliation_required'
    AND ${heartbeatRuns.resultJson}->>'stopReason' = 'execution_reconciliation_required'
    AND ${heartbeatRuns.resultJson}->>'timeoutSource' = 'stale_queued_run_gate'
    AND ${canonicalExecutionUuid(sql`${heartbeatRuns.resultJson}->'executionWait'->>'issueId'`)}
      = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
    AND (${heartbeatRuns.issueId} IS NULL OR ${heartbeatRuns.issueId}
      = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)})
    AND ${canonicalExecutionUuid(sql`${heartbeatRuns.resultJson}->'executionWait'->>'recoveryActionId'`)} IS NOT NULL
    AND ${noRetainedExecutionPredicate()}, false)`;
}

/** This repair enters local preparation before the dispatch gate records that
 * the source already has a disposition. Its skipped wake is a positive receipt.
 * A missing PID alone cannot establish that provider execution never began. */
function skippedDispositionRepairPredicate() {
  const r = heartbeatRuns, w = agentWakeupRequests;
  return sql`coalesce(
    ${r.runtimeMode} = 'legacy' and ${r.status} = 'cancelled'
    and ${r.errorCode} = 'legacy_disposition_repair_suppressed'
    and ${r.contextSnapshot}->>'source' = 'issue.deliberate_wait_disposition_repair'
    and ${r.executionStage} = 'settled' and ${r.finishedAt} is not null
    and ${r.controllerLeaseExpiresAt} is null
    and ${r.usageJson}->'accountingProviderWorkStarted' = 'false'::jsonb
    and ${r.processPid} is null and ${r.processGroupId} is null and ${r.processStartedAt} is null
    and ${r.nativeIssueId} is null and ${r.nativeSessionId} is null
    and ${r.externalRunId} is null and ${r.sessionIdAfter} is null
    and coalesce(${r.resultJson}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
    and not (coalesce(${r.resultJson}, '{}'::jsonb) ? 'workspaceRestoreRecovery')
    and not (coalesce(${r.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'nativeWorkspaceFinalizationOwner', 'remoteWorkspace', 'sessionCheckpoint'])
    and exists (select 1 from ${w} where ${w.companyId} = ${r.companyId}
      and ${w.agentId} = ${r.agentId} and ${w.id} = ${r.wakeupRequestId} and ${w.runId} = ${r.id}
      and ${w.status} = 'skipped' and ${w.error} = 'recorded_disposition' and ${w.finishedAt} is not null)
    and not exists (select 1 from ${nativeRunFinalizations} where ${nativeRunFinalizations.runId} = ${r.id})
    and not exists (select 1 from ${environmentLeases} where ${environmentLeases.heartbeatRunId} = ${r.id}
      and (${environmentLeases.provider} <> 'local' or ${environmentLeases.releasedAt} is null
        or coalesce(${environmentLeases.cleanupStatus}, 'success') <> 'success'))
    and not exists (select 1 from ${heartbeatRunEvents}
      where ${heartbeatRunEvents.companyId} = ${r.companyId} and ${heartbeatRunEvents.runId} = ${r.id}
        and ${executionStartedEventPredicate()}), false)`;
}

export async function isSkippedDispositionRepairVerified(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "errorCode">) {
  if (run.errorCode !== "legacy_disposition_repair_suppressed") return false;
  const [row] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), skippedDispositionRepairPredicate(),
  )).limit(1);
  return Boolean(row);
}

export async function isPreDispatchExecutionWaitVerified(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "errorCode" | "runtimeMode">): Promise<boolean> {
  if (run.errorCode !== "execution_reconciliation_required" || run.runtimeMode !== "legacy") return false;
  const [verified] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), preDispatchExecutionWaitPredicate(),
  )).limit(1);
  return Boolean(verified);
}

/** Re-evaluate old false incidents with the same proof; retain their audit rows
 * and leave the original execution/workspace hold to its own recovery policy. */
export function preDispatchExecutionWaitRecoveryActionPredicate() {
  return sql`(${issueRecoveryActions.cause} = 'legacy_execution_requires_reconciliation'
    AND coalesce(${issueRecoveryActions.evidence}->>'workspaceRestoreFailure', '') <> 'restore_unsafe_archive'
    AND coalesce(${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema', '') <> ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}
    AND EXISTS (SELECT 1 FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.companyId} = ${issueRecoveryActions.companyId}
        AND ${heartbeatRuns.id} = ${canonicalExecutionUuid(sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId')`)}
        AND ${issueRecoveryActions.sourceIssueId} = ${canonicalExecutionUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`)}
        AND (${preDispatchExecutionWaitPredicate()} or ${skippedDispositionRepairPredicate()})))`;
}
