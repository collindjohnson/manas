import { serialized } from "../integrations/credentials";
import { refreshDiscovery } from "./integration-discovery";
import type { BrainStore } from "./store";
import type { BrainRepository } from "./repository";
import { YieldJobError, recordSourceCheckpoint, type BrainJob } from "./jobs";
import {
  lockIntegrationSource,
  setIntegrationSchedule,
  type IntegrationTarget,
} from "./integration-schedules";
import { queuePostIngestionWork, queueProcessingJob } from "./post-ingestion";
import { detectHighConfidenceSecret } from "../sources/extractors";
import { applyJournalPage } from "../sources/sync";
import {
  digest,
  IntegrationError,
  type Batch,
  type Checkpoint,
  type Reader,
  type Selection,
} from "../integrations/types";

type Dependencies = Pick<
  Parameters<typeof queuePostIngestionWork>[0],
  "store" | "repository" | "embeddingProvider" | "generationProvider"
> & {
  workerId: string;
  read: Reader;
  discover?: import("./integration-management").NativeProviders["discover"];
  assertAccess?: (s: Selection) => Promise<void>;
  now?: () => Date;
  afterWrite?: () => Promise<void>;
};
const namespace = (s: Selection) =>
  "integration:" + s.provider + ":" + digest(s.connection_id, s.client);
const key = (s: Selection, id: string) => digest(namespace(s), id);
export function startScan(previous: Checkpoint | null, now: Date): Checkpoint {
  if (previous && !previous.complete) return previous;
  return {
    scan: crypto.randomUUID(),
    started: now.toISOString(),
    cursor: previous?.cursor,
    complete: false,
    coverage: {
      records: 0,
      skips: 0,
      gaps: [],
      first: previous?.coverage.first,
      last: previous?.coverage.last,
      final: previous?.coverage.final,
    },
  };
}

export async function integrationProjection(
  store: BrainStore,
  repository: BrainRepository,
) {
  if (!(await repository.listPages(true)).length) return null;
  const snapshot = await repository.snapshot();
  return (
    await queueProcessingJob(store, {
      type: "projection",
      priority: 100,
      maxAttempts: 8,
      payload: { repositoryRoot: repository.root },
      idempotencyKey:
        "post-ingestion-projection:" + snapshot.brainId + ":" + snapshot.commit,
    })
  ).id;
}

// Another approved root can keep the same record active.
export async function archiveMembers(
  tx: BrainStore,
  repository: BrainRepository,
  s: Selection,
  filter?: { scan?: string; removed?: string[] },
) {
  const rows = await tx.query<{ external_id: string; document_key: string }>(
    `DELETE FROM brain_integration_members WHERE source_id=$1
 AND ($2 OR scan_id<>$3 OR external_id IN (SELECT jsonb_array_elements_text($4::jsonb)))
 RETURNING external_id,document_key`,
    [
      s.id,
      !filter,
      filter?.scan ?? null,
      JSON.stringify(filter?.removed ?? []),
    ],
  );
  for (const row of rows) {
    if (
      !(
        await tx.query(
          "SELECT 1 FROM brain_integration_members WHERE document_key=$1 LIMIT 1",
          [row.document_key],
        )
      ).length
    )
      await repository.markStaleBySource(namespace(s), row.external_id);
  }
}

async function apply(
  deps: Dependencies,
  s: Selection,
  cp: Checkpoint,
  b: Batch,
  job: BrainJob,
  check: () => Promise<void>,
) {
  const { repository, store } = deps;
  const id = namespace(s);
  const docs = b.records.map((item) => {
    const link = new URL(item.url);
    if (link.protocol !== "https:" || link.username || link.password)
      throw new IntegrationError("invalid_response");
    const metadata = {
      ...(item.github
        ? {
            githubRepository: item.github.repoId,
            githubCommit: item.github.commit,
          }
        : {}),
      provider: s.provider,
      project: s.client,
      account: s.account_name,
      accountId: s.account_id,
      sourceUrl: link.href,
      contentType: item.kind,
    };
    const content = [
      "# " + item.title,
      "Client: " + s.client,
      "Account: " + s.account_name + " (" + s.provider + ")",
      "Source: " + link.href,
      "",
      item.body,
    ]
      .join("\n")
      .replaceAll("<!-- brain:managed:", "&lt;!-- brain:managed:");
    return {
      externalId: item.id,
      suggestedPath:
        "integrations/" + s.provider + "/" + key(s, item.id) + ".md",
      content,
      deleted: false,
      visibilityLabels: ["client:" + s.client],
      updatedAt: item.updated,
      externalRevision: item.version,
      provenance: {
        sourceType: s.provider,
        sourcePath: link.href,
        retrievedAt: cp.started,
        metadata,
      },
    };
  });
  await check();
  const result = await applyJournalPage(repository, id, docs, undefined, check);
  if (result.quarantined) throw new IntegrationError("invalid_response");
  await deps.afterWrite?.();
  await check();
  const ids = new Set(docs.map((d) => d.externalId));
  const documents = (await repository.listPages())
    .filter((p) => p.source?.type === id && ids.has(p.source.externalId))
    .map((p) => {
      const m = p.source!.provenance!.metadata!;
      return {
        documentId: p.id,
        properties: {
          source: s.provider,
          contentType: m.contentType,
          sourceUrl: m.sourceUrl,
          project: s.client,
        },
      };
    });
  if (documents.length !== ids.size)
    throw new IntegrationError("persistence_failed");
  if (documents.length) await queuePostIngestionWork({ ...deps, documents });
  const c = cp.coverage,
    delta = b.coverage;
  const coverage = {
    ...c,
    ...delta,
    first: [c.first, delta?.first].sort()[0],
    last: [c.last, delta?.last].filter(Boolean).sort().at(-1),
    final: [c.final, delta?.final].filter(Boolean).sort().at(-1),
    records: c.records + docs.length,
    skips: c.skips + (delta?.skips ?? 0),
    gaps: Array.isArray(b.cursor?.gaps)
      ? b.cursor.gaps.filter((gap): gap is string => typeof gap === "string")
      : [...new Set([...c.gaps, ...(delta?.gaps ?? [])])],
  };
  const next: Checkpoint = {
    ...cp,
    scan: b.restartInventory ? crypto.randomUUID() : cp.scan,
    coverage: b.restartInventory
      ? { records: 0, skips: 0, gaps: [] }
      : coverage,
    cursor: b.cursor,
    complete: b.complete,
  };
  const target = { sourceId: s.id, brainId: s.brain_id, revision: s.revision };
  await store.transaction(async (tx) => {
    const source = await lockIntegrationSource(tx, target);
    if ((b.reconcile && b.complete) || b.removed?.length)
      await archiveMembers(tx, repository, s, {
        scan: b.reconcile && b.complete ? cp.scan : undefined,
        removed: b.removed,
      });
    const now = deps.now?.() ?? new Date();
    await tx.query(
      `UPDATE brain_integration_sources SET checkpoint=$2::jsonb,coverage=$3::jsonb,last_error=NULL,
    last_success_at=COALESCE($4::timestamptz,last_success_at),projection_job_id=$5,pending_batch=NULL WHERE id=$1`,
      [
        s.id,
        JSON.stringify(next),
        JSON.stringify(coverage),
        b.complete ? now.toISOString() : null,
        await integrationProjection(tx, repository),
      ],
    );
    if (
      !(await recordSourceCheckpoint(tx, job, deps.workerId, {
        integrationCheckpointCommitted: b.complete,
        records: coverage.records,
        skips: coverage.skips,
      }))
    )
      throw new IntegrationError("cancelled");
    if (b.complete && source.daily_requested && !source.last_success_at)
      await setIntegrationSchedule(tx, target, true, now);
  });
}

export async function runIntegrationJob(deps: Dependencies, job: BrainJob) {
  const { store, repository } = deps,
    target = job.payload as IntegrationTarget;
  if (
    job.tenantId !== "local" ||
    !target?.sourceId ||
    target.brainId !== (await repository.getIdentity()).brainId
  )
    throw new IntegrationError("cancelled");
  const check = async () => {
    const rows = await store.query(
      `UPDATE brain_jobs SET lease_expires_at=now()+interval '90 seconds'
 WHERE id=$1 AND tenant_id='local' AND status='running' AND worker_id=$2 AND attempts=$3 AND lease_expires_at>now()
 AND EXISTS(SELECT 1 FROM brain_integration_sources s JOIN brain_integration_connections c ON c.id=s.connection_id
 WHERE s.id=$4 AND s.revision=$5 AND c.connected AND s.brain_id=$6) RETURNING id`,
      [
        job.id,
        deps.workerId,
        job.attempts,
        target.sourceId,
        target.revision,
        target.brainId,
      ],
    );
    if (!rows.length) throw new IntegrationError("cancelled");
  };
  await check();
  const [receipt] = await store.query<{ done: string }>(
    "SELECT progress->>'integrationCheckpointCommitted' AS done FROM brain_jobs WHERE id=$1",
    [job.id],
  );
  if (receipt?.done === "true") return;
  const [s] = await store.query<Selection & { pending_batch: Batch | null }>(
    `SELECT s.*,c.account_name,c.account_id FROM brain_integration_sources s
 JOIN brain_integration_connections c ON c.id=s.connection_id WHERE s.id=$1 AND s.revision=$2 AND c.connected`,
    [target.sourceId, target.revision],
  );
  if (!s) throw new IntegrationError("cancelled");
  const timer = setInterval(() => void check().catch(() => {}), 20000);
  try {
    const cp = startScan(s.checkpoint, deps.now?.() ?? new Date());
    if (
      !s.pending_batch &&
      ["asana", "linear", "github", "sentry", "vercel"].includes(s.provider)
    ) {
      const members = await store.query<{ external_id: string }>(
        "SELECT external_id FROM brain_integration_members WHERE source_id=$1",
        [s.id],
      );
      s.known = new Set(members.map((row) => row.external_id));
    }
    if (!s.pending_batch && s.provider === "drive") {
      const versions = new Map<string, string>();
      for (const page of await repository.listPages()) {
        if (
          !page.stale &&
          page.source?.type === namespace(s) &&
          page.source.externalRevision
        )
          versions.set(page.source.externalId, page.source.externalRevision);
      }
      s.versions = versions;
    }
    if (s.pending_batch) await deps.assertAccess?.(s);
    if (deps.discover && (!s.checkpoint || s.checkpoint.complete)) {
      await refreshDiscovery(
        store,
        s,
        deps.discover,
        deps.now?.() ?? new Date(),
      );
      await check();
    }
    const batch = s.pending_batch ?? (await deps.read(s, cp));
    if (!s.pending_batch) {
      const excluded = batch.records.filter(
        (item) =>
          detectHighConfidenceSecret(item.body) ||
          detectHighConfidenceSecret(item.title),
      );
      if (excluded.length) {
        batch.records = batch.records.filter(
          (item) => !excluded.includes(item),
        );
        batch.retained = [
          ...(batch.retained ?? []),
          ...excluded.map((item) => item.id),
        ];
        batch.coverage = {
          ...batch.coverage,
          skips: (batch.coverage?.skips ?? 0) + excluded.length,
          gaps: [
            ...(batch.coverage?.gaps ?? []),
            "Possible credentials excluded",
          ],
        };
      }
      const json = JSON.stringify(batch);
      if (
        Buffer.byteLength(json) > 32 * 1024 * 1024 ||
        (!batch.complete && !batch.cursor)
      )
        throw new IntegrationError("invalid_response");
      await check();
      await store.transaction(async (tx) => {
        await lockIntegrationSource(tx, target);
        await tx.query(
          "UPDATE brain_integration_sources SET pending_batch=$2::jsonb,checkpoint=$3::jsonb WHERE id=$1",
          [s.id, json, JSON.stringify(cp)],
        );
        for (const external of [
          ...batch.records.map((r) => r.id),
          ...(batch.retained ?? []),
        ]) {
          await tx.query(
            `INSERT INTO brain_integration_members(source_id,document_key,external_id,scan_id)
    VALUES ($1,$2,$3,$4) ON CONFLICT(source_id,external_id) DO UPDATE SET scan_id=EXCLUDED.scan_id`,
            [s.id, key(s, external), external, cp.scan],
          );
        }
      });
    }
    await serialized("write:" + s.connection_id, () =>
      apply(deps, s, cp, batch, job, check),
    );
    if (!batch.complete) throw new YieldJobError();
  } catch (error) {
    if (error instanceof YieldJobError) throw error;
    const failure =
      error instanceof IntegrationError
        ? error
        : new IntegrationError("persistence_failed");
    if (failure.code !== "cancelled") {
      await check();
      await store.transaction(async (tx) => {
        await lockIntegrationSource(tx, target);
        if (failure.code === "revoked") {
          await archiveMembers(tx, repository, s);
          await tx.query(
            "UPDATE brain_integration_sources SET checkpoint=NULL,pending_batch=NULL,last_success_at=NULL,projection_job_id=$2 WHERE id=$1",
            [s.id, await integrationProjection(tx, repository)],
          );
        }
        if (!failure.retryable || job.attempts >= job.maxAttempts) {
          await tx.query(
            "UPDATE brain_integration_sources SET daily_requested=false WHERE id=$1",
            [s.id],
          );
          await tx.query(
            "UPDATE brain_job_schedules SET enabled=false WHERE id=$1",
            ["integration:" + s.id],
          );
        }
        await tx.query(
          "UPDATE brain_integration_sources SET last_error=$2 WHERE id=$1",
          [s.id, failure.code],
        );
      });
    }
    throw failure;
  } finally {
    clearInterval(timer);
  }
}
