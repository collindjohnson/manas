import type { BrainStore } from "./store";
import { enqueueJob } from "./jobs";

export const integrationJob = "integration-sync";
export type IntegrationTarget = {
  brainId: string;
  sourceId: string;
  revision: string;
};

export async function lockIntegrationSource(
  tx: BrainStore,
  target: IntegrationTarget,
) {
  const [source] = await tx.query<{
    daily_requested: boolean;
    last_success_at: string | null;
  }>(
    `SELECT s.daily_requested,s.last_success_at FROM brain_integration_sources s
   JOIN brain_integration_connections c ON c.id=s.connection_id AND c.brain_id=s.brain_id AND c.provider=s.provider
   WHERE s.id=$1 AND s.brain_id=$2 AND s.revision=$3 AND c.connected FOR UPDATE OF s`,
    [target.sourceId, target.brainId, target.revision],
  );
  if (!source)
    throw Object.assign(
      new Error("Integration selection changed or disconnected"),
      { retryable: false },
    );
  return source;
}

// Called inside the same transaction as the baseline checkpoint or owner change.
export async function setIntegrationSchedule(
  tx: BrainStore,
  target: IntegrationTarget,
  daily: boolean,
  now: Date,
) {
  const source = await lockIntegrationSource(tx, target);
  await tx.query(
    "UPDATE brain_integration_sources SET daily_requested=$2 WHERE id=$1",
    [target.sourceId, daily],
  );
  const enabled = daily && Boolean(source.last_success_at);
  const next = new Date(now.getTime() + 86400000).toISOString();
  const [row] = await tx.query<{ next_run_at: string }>(
    `INSERT INTO brain_job_schedules (id,tenant_id,type,payload,interval_seconds,next_run_at,enabled)
   VALUES ($1,'local','integration-sync',$2::jsonb,86400,$3,$4)
   ON CONFLICT(id) DO UPDATE SET payload=EXCLUDED.payload,enabled=EXCLUDED.enabled,
   next_run_at=CASE WHEN brain_job_schedules.enabled THEN brain_job_schedules.next_run_at ELSE EXCLUDED.next_run_at END, updated_at=now()
   RETURNING next_run_at`,
    [
      "integration:" + target.sourceId,
      JSON.stringify({
        brainId: target.brainId,
        sourceId: target.sourceId,
        revision: target.revision,
      }),
      next,
      enabled,
    ],
  );
  if (!daily)
    await tx.query(
      `UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,updated_at=now()
  WHERE tenant_id='local' AND type='integration-sync' AND payload->>'sourceId'=$1 AND payload->>'brainId'=$2
  AND status IN ('pending','running') AND idempotency_key LIKE 'schedule:%'`,
      [target.sourceId, target.brainId],
    );
  return {
    enabled,
    waitingForBaseline: daily && !enabled,
    nextRunAt: enabled ? row.next_run_at : null,
  };
}

export async function requestIntegrationSync(
  store: BrainStore,
  target: IntegrationTarget,
  daily?: boolean,
  now = new Date(),
  range?: { from: string; to: string },
) {
  return store.transaction(async (tx) => {
    await lockIntegrationSource(tx, target);
    if (daily !== undefined)
      await setIntegrationSchedule(tx, target, daily, now);
    const [active] = await tx.query<{ id: string }>(
      `SELECT id FROM brain_jobs WHERE tenant_id='local' AND type='integration-sync'
   AND payload->>'brainId'=$1 AND payload->>'sourceId'=$2 AND status IN ('pending','running') LIMIT 1`,
      [target.brainId, target.sourceId],
    );
    if (range) {
      if (active)
        throw Error("Wait for the active sync before reconciling a date range");
      const updated = await tx.query(
        `UPDATE brain_integration_sources
       SET checkpoint=jsonb_set(checkpoint,'{cursor}',COALESCE(checkpoint->'cursor','{}'::jsonb)||$2::jsonb)
       WHERE id=$1 AND last_success_at IS NOT NULL AND checkpoint->>'complete'='true' AND pending_batch IS NULL RETURNING id`,
        [
          target.sourceId,
          JSON.stringify({ next: range.from, rangeEnd: range.to }),
        ],
      );
      if (!updated.length)
        throw Error(
          "Complete or resume the baseline before reconciling a date range",
        );
    }
    if (active) return { jobId: active.id, coalesced: true };
    const job = await enqueueJob(tx, {
      type: integrationJob,
      tenantId: "local",
      maxAttempts: 8,
      payload: {
        brainId: target.brainId,
        sourceId: target.sourceId,
        revision: target.revision,
      },
      availableAt: now,
    });
    return { jobId: job.id, coalesced: false };
  });
}
