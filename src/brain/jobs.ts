import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, dirname } from "node:path";

type Store = {
	query<T extends Record<string, unknown>>(sql: string, parameters?: Array<string | number | boolean | null | Uint8Array>): Promise<T[]>;
	transaction<T>(action: (store: Store) => Promise<T>): Promise<T>;
};

// Service listeners are scoped to the store. Polling remains a fallback for
// externally scheduled work and transactions that enqueue through a child store.
const wakeups = new WeakMap<Store, () => void>();
export function listenForJobs(store: Store, wake: () => void) {
 wakeups.set(store, wake);
 return () => { if (wakeups.get(store) === wake) wakeups.delete(store); };
}
export async function nextWorkerDelay(store: Store, delay: number, tenantId = "local") {
 const [next] = await store.query<{ms:number|null}>(
  "SELECT ceil(extract(epoch FROM (min(due) - now())) * 1000)::int AS ms FROM (SELECT LEAST(min(next_run_at),now()+interval '1 hour') AS due FROM brain_job_schedules WHERE tenant_id=$1 AND enabled UNION ALL SELECT min(available_at) FROM brain_jobs WHERE tenant_id=$1 AND status='pending' AND available_at>now() AND available_at<=now()+interval '5 seconds') deadlines",
  [tenantId]);
 return next?.ms !== undefined && next.ms !== null && next.ms <= 0 ? 250 : Math.max(1, Math.min(delay, next?.ms ?? delay));
}

export type JobStatus = "pending" | "running" | "complete" | "failed" | "cancelled";
export type DependencyFailurePolicy = "cancel" | "dead-letter" | "degraded";
export class YieldJobError extends Error {
	constructor(message = "job yielded to higher-priority work", readonly availableAt?: Date) { super(message); this.name = "YieldJobError"; }
}
export interface BrainJob<T = unknown> {
	id: string;
	tenantId: string;
	type: string;
	payload: T;
	status: JobStatus;
	priority: number;
	attempts: number;
	maxAttempts: number;
	workerId?: string;
	leaseExpiresAt?: string;
	availableAt: string;
	lastError?: string;
	idempotencyKey?: string;
	dependencyIds: string[];
	dependencyFailurePolicy: DependencyFailurePolicy;
	degradedInput?: boolean;
	deadLettered?: boolean;
	progress?: Record<string, unknown>;
}

/** Fence the checkpoint and its recovery receipt in the same transaction. */
export async function recordSourceCheckpoint(tx:Store, job:BrainJob, workerId:string, progress:Record<string,unknown>) {
 const rows = await tx.query("UPDATE brain_jobs SET progress=$4::jsonb WHERE id=$1 AND tenant_id='local' AND worker_id=$2 AND attempts=$3 AND status='running' AND lease_expires_at>now() RETURNING id",[job.id,workerId,job.attempts,JSON.stringify(progress)]);
 return rows.length===1;
}

export interface BrainJobEvent { id: string; tenantId: string; jobId: string; eventType: string; metadata: Record<string, unknown>; createdAt: string; }
export interface BrainJobAttachment { id: string; tenantId: string; jobId: string; name: string; contentHash: string; byteCount: number; createdAt: string; }

export interface BrainJobSchedule<T = unknown> {
	id: string;
	tenantId: string;
	type: string;
	payload: T;
	intervalSeconds: number;
	nextRunAt: string;
	enabled: boolean;
}

type JobRow = { id: string; tenant_id: string; type: string; payload: unknown; status: JobStatus; priority: number; attempts: number; max_attempts: number; worker_id: string | null; lease_expires_at: string | null; available_at: string; last_error: string | null; idempotency_key?: string | null; dependency_ids: unknown; dependency_failure_policy: DependencyFailurePolicy; degraded_input?: boolean; dead_lettered?: boolean; progress?: unknown };
type ScheduleRow = { id: string; tenant_id: string; type: string; payload: unknown; interval_seconds: number; next_run_at: string; enabled: boolean };

function toJob<T>(row: JobRow): BrainJob<T> {
	const dependencies = typeof row.dependency_ids === "string" ? JSON.parse(row.dependency_ids) : row.dependency_ids;
	if (!Array.isArray(dependencies) || dependencies.some((dependency) => typeof dependency !== "string")) throw new Error("invalid job dependencies");
	const progress = typeof row.progress === "string" ? JSON.parse(row.progress) : row.progress;
	if (progress !== undefined && (!progress || typeof progress !== "object" || Array.isArray(progress))) throw new Error("invalid job progress");
	if (!["cancel", "dead-letter", "degraded"].includes(row.dependency_failure_policy)) throw new Error("invalid dependency failure policy");
	return { id: row.id, tenantId: row.tenant_id, type: row.type, payload: typeof row.payload === "string" ? JSON.parse(row.payload) as T : row.payload as T, status: row.status, priority: row.priority, attempts: row.attempts, maxAttempts: row.max_attempts, workerId: row.worker_id ?? undefined, leaseExpiresAt: row.lease_expires_at ?? undefined, availableAt: row.available_at, lastError: row.last_error ?? undefined, ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}), dependencyIds: dependencies, dependencyFailurePolicy: row.dependency_failure_policy, ...(row.degraded_input ? { degradedInput: true } : {}), ...(row.dead_lettered ? { deadLettered: true } : {}), ...(progress ? { progress: progress as Record<string, unknown> } : {}) };
}

const jobColumns = "id, tenant_id, type, payload, status, priority, attempts, max_attempts, worker_id, lease_expires_at, available_at, last_error, idempotency_key, dependency_ids, dependency_failure_policy, degraded_input, dead_lettered, progress";

function toSchedule<T>(row: ScheduleRow): BrainJobSchedule<T> {
	const payload = typeof row.payload === "string" ? JSON.parse(row.payload) as T : row.payload as T;
	const nextRunAt = new Date(row.next_run_at).toISOString();
	return { id: row.id, tenantId: row.tenant_id, type: row.type, payload, intervalSeconds: row.interval_seconds, nextRunAt, enabled: row.enabled };
}

function withScheduleRevision<T>(schedule: BrainJobSchedule<T>): BrainJobSchedule<T> & { revision: string } {
	return { ...schedule, revision: createHash("sha256").update(JSON.stringify(schedule)).digest("hex") };
}

export async function createJobSchedule<T>(store: Store, input: { type: string; payload: T; intervalSeconds: number; tenantId?: string; nextRunAt?: Date }): Promise<BrainJobSchedule<T>> {
	if (!input.type.trim() || !(input.tenantId ?? "local").trim() || !Number.isInteger(input.intervalSeconds) || input.intervalSeconds < 1) throw new Error("invalid job schedule");
	const rows = await store.query<ScheduleRow>("INSERT INTO brain_job_schedules (id, tenant_id, type, payload, interval_seconds, next_run_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id, tenant_id, type, payload, interval_seconds, next_run_at, enabled", [randomUUID(), input.tenantId ?? "local", input.type, JSON.stringify(input.payload), input.intervalSeconds, (input.nextRunAt ?? new Date()).toISOString()]);
	wakeups.get(store)?.();
	return toSchedule<T>(rows[0]!);
}

export async function listJobSchedules(store: Store, tenantId = "local"): Promise<BrainJobSchedule[]> {
	const rows = await store.query<ScheduleRow>("SELECT id, tenant_id, type, payload, interval_seconds, next_run_at, enabled FROM brain_job_schedules WHERE tenant_id = $1 ORDER BY next_run_at ASC", [tenantId]);
	return rows.map(toSchedule);
}

export async function listProjectionSchedules(store: Store, input: { repositoryRoot: string; tenantId?: string }): Promise<Array<BrainJobSchedule & { revision: string }>> {
	const tenantId = input.tenantId ?? "local";
	if (!input.repositoryRoot.trim() || !tenantId.trim()) throw new Error("invalid projection schedule scope");
	const rows = await store.query<ScheduleRow>("SELECT id,tenant_id,type,payload,interval_seconds,next_run_at,enabled FROM brain_job_schedules WHERE tenant_id=$1 AND type='index' AND payload->>'repositoryRoot'=$2 ORDER BY next_run_at ASC", [tenantId, input.repositoryRoot]);
	return rows.map((row) => withScheduleRevision(toSchedule(row)));
}

export async function updateProjectionSchedule(store: Store, input: { id: string; tenantId?: string; repositoryRoot: string; expectedRevision: string; enabled: boolean; intervalSeconds?: number }): Promise<BrainJobSchedule & { revision: string }> {
	const tenantId = input.tenantId ?? "local";
	if (!input.id.trim() || !tenantId.trim() || !input.repositoryRoot.trim() || input.expectedRevision.length !== 64 || typeof input.enabled !== "boolean") throw new Error("invalid projection schedule update");
	if (input.intervalSeconds !== undefined && (!Number.isInteger(input.intervalSeconds) || input.intervalSeconds < 3600 || input.intervalSeconds > 604800)) throw new Error("search update cadence must be between one hour and one week");
	return store.transaction(async (transaction) => {
		const rows = await transaction.query<ScheduleRow>("SELECT id,tenant_id,type,payload,interval_seconds,next_run_at,enabled FROM brain_job_schedules WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [input.id, tenantId]);
		if (!rows[0]) throw new Error("scheduled work was not found");
		const current = toSchedule(rows[0]);
		if (current.type !== "index" || (current.payload as { repositoryRoot?: string } | null)?.repositoryRoot !== input.repositoryRoot) throw new Error("scheduled search updates were not found");
		if (withScheduleRevision(current).revision !== input.expectedRevision) throw new Error("scheduled work changed. Refresh the page and review it again.");
		const intervalSeconds = input.intervalSeconds ?? current.intervalSeconds;
		const cadenceChanged = intervalSeconds !== current.intervalSeconds;
		const nextRunAt = input.enabled && (!current.enabled || cadenceChanged) ? new Date(Date.now() + intervalSeconds * 1000).toISOString() : current.nextRunAt;
		const updated = await transaction.query<ScheduleRow>("UPDATE brain_job_schedules SET enabled=$3,interval_seconds=$4,next_run_at=$5,updated_at=now() WHERE id=$1 AND tenant_id=$2 RETURNING id,tenant_id,type,payload,interval_seconds,next_run_at,enabled", [input.id, tenantId, input.enabled, intervalSeconds, nextRunAt]);
		if (!updated[0]) throw new Error("scheduled work was not found");
		return withScheduleRevision(toSchedule(updated[0]));
	});
}

export async function ensureProjectionSchedule(store: Store, input: { repositoryRoot: string; tenantId?: string; intervalSeconds: number }): Promise<BrainJobSchedule<{ repositoryRoot: string }> & { revision: string }> {
	const tenantId = input.tenantId ?? "local";
	if (!input.repositoryRoot.trim() || !tenantId.trim() || !Number.isInteger(input.intervalSeconds) || input.intervalSeconds < 3600 || input.intervalSeconds > 604800) throw new Error("invalid projection schedule");
	return store.transaction(async (transaction) => {
		const existing = await transaction.query<ScheduleRow>("SELECT id,tenant_id,type,payload,interval_seconds,next_run_at,enabled FROM brain_job_schedules WHERE tenant_id=$1 AND type='index' AND payload->>'repositoryRoot'=$2 ORDER BY created_at ASC LIMIT 1 FOR UPDATE", [tenantId, input.repositoryRoot]);
		const nextRunAt = new Date(Date.now() + input.intervalSeconds * 1000).toISOString();
		if (existing[0]) {
			const current = toSchedule<{ repositoryRoot: string }>(existing[0]);
			const updateNextRun = !current.enabled || current.intervalSeconds !== input.intervalSeconds;
			const rows = await transaction.query<ScheduleRow>("UPDATE brain_job_schedules SET enabled=true,interval_seconds=$3,next_run_at=$4,updated_at=now() WHERE id=$1 AND tenant_id=$2 RETURNING id,tenant_id,type,payload,interval_seconds,next_run_at,enabled", [current.id, tenantId, input.intervalSeconds, updateNextRun ? nextRunAt : current.nextRunAt]);
			return withScheduleRevision(toSchedule<{ repositoryRoot: string }>(rows[0]!));
		}
		const id = "ui-index:" + createHash("sha256").update(tenantId + "\0" + input.repositoryRoot).digest("hex").slice(0, 32);
		const rows = await transaction.query<ScheduleRow>("INSERT INTO brain_job_schedules (id,tenant_id,type,payload,interval_seconds,next_run_at,enabled) VALUES ($1,$2,'index',$3::jsonb,$4,$5,true) ON CONFLICT (id) DO UPDATE SET interval_seconds=EXCLUDED.interval_seconds,next_run_at=CASE WHEN brain_job_schedules.enabled THEN brain_job_schedules.next_run_at ELSE EXCLUDED.next_run_at END,enabled=true,updated_at=now() RETURNING id,tenant_id,type,payload,interval_seconds,next_run_at,enabled", [id, tenantId, JSON.stringify({ repositoryRoot: input.repositoryRoot }), input.intervalSeconds, nextRunAt]);
		return withScheduleRevision(toSchedule<{ repositoryRoot: string }>(rows[0]!));
	});
}

export async function acquireSchedulerLease(store: Store, ownerId: string, leaseMs = 60_000, tenantId = "local", now = new Date()): Promise<boolean> {
	if (!ownerId.trim() || !tenantId.trim() || !Number.isInteger(leaseMs) || leaseMs < 1) throw new Error("invalid scheduler lease");
	const rows = await store.query<{ tenant_id: string }>("INSERT INTO brain_scheduler_leases (tenant_id, owner_id, lease_expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, lease_expires_at = EXCLUDED.lease_expires_at, updated_at = now() WHERE brain_scheduler_leases.owner_id = $2 OR brain_scheduler_leases.lease_expires_at < $4 RETURNING tenant_id", [tenantId, ownerId, new Date(now.getTime() + leaseMs).toISOString(), now.toISOString()]);
	return rows.length > 0;
}

export async function renewSchedulerLease(store: Store, ownerId: string, leaseMs = 60_000, tenantId = "local", now = new Date()): Promise<boolean> {
	if (!ownerId.trim() || !tenantId.trim() || !Number.isInteger(leaseMs) || leaseMs < 1) throw new Error("invalid scheduler lease");
	const rows = await store.query<{ tenant_id: string }>("UPDATE brain_scheduler_leases SET lease_expires_at = $3, updated_at = now() WHERE tenant_id = $1 AND owner_id = $2 RETURNING tenant_id", [tenantId, ownerId, new Date(now.getTime() + leaseMs).toISOString()]);
	return rows.length > 0;
}

export async function releaseSchedulerLease(store: Store, ownerId: string, tenantId = "local"): Promise<boolean> {
	if (!ownerId.trim() || !tenantId.trim()) throw new Error("invalid scheduler lease");
	const rows = await store.query<{ tenant_id: string }>("DELETE FROM brain_scheduler_leases WHERE tenant_id = $1 AND owner_id = $2 RETURNING tenant_id", [tenantId, ownerId]);
	return rows.length > 0;
}

export async function materializeDueSchedules(store: Store, tenantId = "local", now = new Date(), schedulerId?: string): Promise<BrainJob[]> {
	if (schedulerId) {
  // The authoritative check is still inside the transaction after acquiring ownership.
  const due = await store.query("SELECT 1 FROM brain_job_schedules WHERE tenant_id=$1 AND enabled AND next_run_at <= $2 LIMIT 1", [tenantId,now.toISOString()]);
  if (!due.length || !await acquireSchedulerLease(store, schedulerId, 60_000, tenantId, now)) return [];
 }
	return store.transaction(async (transaction) => {
		const schedules = await transaction.query<ScheduleRow>("SELECT id, tenant_id, type, payload, interval_seconds, next_run_at, enabled FROM brain_job_schedules WHERE tenant_id = $1 AND enabled = true AND next_run_at <= $2 ORDER BY next_run_at ASC", [tenantId, now.toISOString()]);
		const jobs: BrainJob[] = [];
        const resource = (row: ScheduleRow) => {
            const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
            return row.type === "google-source-sync" ? "google:" + JSON.stringify([payload?.brainId, payload?.sourceId]) + ":" + row.id : "other:" + row.id;
        };
        schedules.sort((left, right) => resource(left).localeCompare(resource(right)));
        for (const candidate of schedules) {
            const candidatePayload = typeof candidate.payload === "string" ? JSON.parse(candidate.payload) : candidate.payload;
            // Match the source -> schedule lock order used by owner controls. Stable resource
            // ordering also prevents competing scheduler transactions from reversing source locks.
            if (candidate.type === "google-source-sync" && candidatePayload && typeof candidatePayload.brainId === "string" && typeof candidatePayload.sourceId === "string") await transaction.query("SELECT id FROM brain_google_sources WHERE tenant_id=$1 AND brain_id=$2 AND id=$3 FOR UPDATE", [tenantId, candidatePayload.brainId, candidatePayload.sourceId]);
            if (candidate.type === "integration-sync" && typeof candidatePayload?.sourceId === "string") await transaction.query("SELECT id FROM brain_integration_sources WHERE id=$1 FOR UPDATE", [candidatePayload.sourceId]);
            const locked = await transaction.query<ScheduleRow>("SELECT id,tenant_id,type,payload,interval_seconds,next_run_at,enabled FROM brain_job_schedules WHERE id=$1 AND tenant_id=$2 AND enabled=true AND next_run_at<=$3 FOR UPDATE", [candidate.id, tenantId, now.toISOString()]);
            const schedule = locked[0];
            if (!schedule || resource(schedule) !== resource(candidate)) continue;
            const payload = typeof schedule.payload === "string" ? JSON.parse(schedule.payload) : schedule.payload;
            let busy = false;
            let chatCursor: { phase: string; page?: string } | undefined;
            if (schedule.type === "google-source-sync") {
                if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
                    await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id=$2", [schedule.id, tenantId]);
                    continue;
                }
                const selection = payload as { brainId?: string; sourceId?: string; revision?: string };
                if (![selection.brainId, selection.sourceId, selection.revision].every((value) => typeof value === "string" && value.length > 0 && value.length <= 512)) {
                    await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id=$2", [schedule.id, tenantId]);
                    continue;
                }
                const valid = await transaction.query("SELECT id FROM brain_google_sources WHERE tenant_id=$1 AND brain_id=$2 AND id=$3 AND revision=$4 AND enabled=true", [tenantId, selection.brainId ?? "", selection.sourceId ?? "", selection.revision ?? ""]);
                if (!valid.length) {
                    await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id=$2", [schedule.id, tenantId]);
                    continue;
                }
                busy = (await transaction.query("SELECT id FROM brain_jobs WHERE tenant_id=$1 AND type='google-source-sync' AND status IN ('pending','running') AND payload->>'brainId'=$2 AND payload->>'sourceId'=$3 AND payload->>'revision'=$4 LIMIT 1", [tenantId, selection.brainId!, selection.sourceId!, selection.revision!])).length > 0;
            }
            if (schedule.type === "chat-source-sync") {
                const selection = payload as { brainId?: string; connectionId?: string; provider?: string; cursor?: { phase?: string; page?: unknown; offset?: unknown }; limit?: number; full?: boolean };
                const cursor = selection.cursor;
                const cursorShapeValid = Boolean(cursor && ["active", "archived"].includes(cursor.phase ?? "") && (cursor.page === undefined || typeof cursor.page === "string" && cursor.page.length <= 8192) && (cursor.offset === undefined || Number.isInteger(cursor.offset) && Number(cursor.offset) > 0 && Number(cursor.offset) <= 100) && (selection.provider !== "chatgpt" || cursor.page === undefined || typeof cursor.page === "string" && /^\d+$/u.test(cursor.page)));
                if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof selection.brainId !== "string" || typeof selection.connectionId !== "string" || !["chatgpt", "claude", "grok", "cursor"].includes(selection.provider ?? "") || !cursorShapeValid || !Number.isInteger(selection.limit) || selection.limit! < 1 || selection.limit! > 100) {
                    await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id=$2", [schedule.id, tenantId]);
                    continue;
                }
                const valid = await transaction.query<{ id: string; workspace_id: string | null; backfill_cursor: unknown }>("SELECT id,workspace_id,backfill_cursor FROM brain_chat_connections WHERE tenant_id=$1 AND brain_id=$2 AND id=$3 AND provider=$4 AND health='connected'", [tenantId, selection.brainId, selection.connectionId, selection.provider!]);
                if (!valid.length) {
                    await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id=$2", [schedule.id, tenantId]);
                    await transaction.query("UPDATE brain_chat_schedules SET enabled=false,next_run_at=NULL,updated_at=now() WHERE tenant_id=$1 AND brain_id=$2 AND connection_id=$3", [tenantId, selection.brainId, selection.connectionId]);
                    continue;
                }
                const connection = valid[0]!;
                const initialCursor = { phase: "active", ...(selection.provider === "claude" && connection.workspace_id ? { page: connection.workspace_id + ":" } : {}) };
                let durableCursor = initialCursor;
                if (connection.backfill_cursor) {
                    try {
                        const saved = (typeof connection.backfill_cursor === "string" ? JSON.parse(connection.backfill_cursor) : connection.backfill_cursor) as { phase?: string; page?: string; offset?: number };
                        const savedShapeValid = Boolean(saved && ["active", "archived"].includes(saved.phase ?? "") && (saved.page === undefined || typeof saved.page === "string" && saved.page.length <= 8192) && (saved.offset === undefined || Number.isInteger(saved.offset) && saved.offset > 0 && saved.offset <= 100) && (selection.provider !== "chatgpt" || saved.page === undefined || /^\d+$/u.test(saved.page)));
                        if (savedShapeValid && (selection.provider !== "claude" || Boolean(connection.workspace_id && typeof saved.page === "string" && saved.page.startsWith(connection.workspace_id + ":")))) durableCursor = saved as typeof initialCursor;
                    } catch { /* A malformed checkpoint restarts a safe full listing. */ }
                }
                chatCursor = durableCursor;
                busy = (await transaction.query("SELECT id FROM brain_jobs WHERE tenant_id=$1 AND type='chat-source-sync' AND status IN ('pending','running') AND payload->>'brainId'=$2 AND payload->>'connectionId'=$3 LIMIT 1", [tenantId, selection.brainId, selection.connectionId])).length > 0;
            }
            if (schedule.type === "integration-sync") {
                const valid = tenantId === "local" && typeof payload?.sourceId === "string" && typeof payload.brainId === "string" && typeof payload.revision === "string" && schedule.id === "integration:"+payload.sourceId &&
                    (await transaction.query("SELECT s.id FROM brain_integration_sources s JOIN brain_integration_connections c ON c.id=s.connection_id AND c.brain_id=s.brain_id AND c.connected WHERE s.id=$1 AND s.brain_id=$2 AND s.revision=$3 AND s.daily_requested AND s.last_success_at IS NOT NULL", [payload.sourceId,payload.brainId,payload.revision])).length;
                if (!valid) {
                    await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id=$2", [schedule.id,tenantId]);
                    continue;
                }
                busy = (await transaction.query("SELECT id FROM brain_jobs WHERE tenant_id=$1 AND type='integration-sync' AND status IN ('pending','running') AND payload->>'brainId'=$2 AND payload->>'sourceId'=$3 LIMIT 1", [tenantId,payload.brainId,payload.sourceId])).length > 0;
            }
            let jobPayload = payload;
            if (schedule.type === "chat-source-sync" && payload && typeof payload === "object" && !Array.isArray(payload)) {
                const selection = payload as { brainId?: string; connectionId?: string; provider?: string; full?: boolean; cursor?: { phase?: string; page?: string; offset?: number } };
                const progress = await transaction.query<{ successful_runs: number }>("SELECT successful_runs FROM brain_chat_schedules WHERE tenant_id=$1 AND brain_id=$2 AND connection_id=$3 AND enabled=true", [tenantId, selection.brainId ?? "", selection.connectionId ?? ""]);
                const nextSuccessfulRun = (progress[0]?.successful_runs ?? 0) + 1;
                const reconciliation = nextSuccessfulRun % 7 === 0;
                const durableCursor = chatCursor;
                jobPayload = { ...payload as Record<string, unknown>, cursor: reconciliation ? { phase: "active", ...(selection.provider === "claude" && durableCursor?.page ? { page: durableCursor.page.split(":", 1)[0] + ":" } : {}) } : durableCursor ?? selection.cursor, full: reconciliation };
            }
            if (!busy) jobs.push(await enqueueJob(transaction, { tenantId: schedule.tenant_id, type: schedule.type, payload: jobPayload, priority: schedule.type === "fathom-source-sync" ? 80 : 0, availableAt: now, maxAttempts: ["google-source-sync", "chat-source-sync", "fathom-source-sync", "integration-sync"].includes(schedule.type) ? 8 : 3, idempotencyKey: "schedule:" + createHash("sha256").update(schedule.id + ":" + new Date(schedule.next_run_at).toISOString()).digest("hex") }));
            const previous = new Date(schedule.next_run_at).getTime(), interval = schedule.interval_seconds * 1000;
            const next = new Date(previous + (Math.floor((now.getTime() - previous) / interval) + 1) * interval);
			await transaction.query("UPDATE brain_job_schedules SET next_run_at = $2, updated_at = now() WHERE id = $1", [schedule.id, next.toISOString()]);
			if (schedule.type === "chat-source-sync" && payload && typeof payload.brainId === "string" && typeof payload.connectionId === "string") await transaction.query("UPDATE brain_chat_schedules SET next_run_at=$4,updated_at=now() WHERE tenant_id=$1 AND brain_id=$2 AND connection_id=$3 AND enabled=true", [tenantId, payload.brainId, payload.connectionId, next.toISOString()]);
		}
		return jobs;
	});
}

export async function enqueueJob<T>(store: Store, input: { type: string; payload: T; tenantId?: string; priority?: number; maxAttempts?: number; availableAt?: Date; dependencyIds?: string[]; dependencyFailurePolicy?: DependencyFailurePolicy; idempotencyKey?: string }): Promise<BrainJob<T>> {
	if (!input.type.trim() || !(input.tenantId ?? "local").trim() || input.idempotencyKey !== undefined && (!input.idempotencyKey.trim() || input.idempotencyKey.length > 256) || !Number.isInteger(input.priority ?? 0) || !Number.isInteger(input.maxAttempts ?? 3) || (input.maxAttempts ?? 3) < 1 || input.dependencyFailurePolicy !== undefined && !["cancel", "dead-letter", "degraded"].includes(input.dependencyFailurePolicy)) throw new Error("invalid job");
	const dependencyIds = input.dependencyIds ?? [];
	if (dependencyIds.some((id) => !id.trim()) || new Set(dependencyIds).size !== dependencyIds.length) throw new Error("invalid job dependencies");
	const tenantId = input.tenantId ?? "local";
	if (dependencyIds.length) {
		const rows = await store.query<{ id: string }>("SELECT id FROM brain_jobs WHERE tenant_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb))", [tenantId, JSON.stringify(dependencyIds)]);
		if (rows.length !== dependencyIds.length) throw new Error("job dependencies must belong to the same tenant");
	}
	const id = randomUUID();
	const rows = await store.query<JobRow>(`INSERT INTO brain_jobs (id, tenant_id, type, payload, status, priority, max_attempts, available_at, idempotency_key, dependency_ids, dependency_failure_policy) VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $6, $7, $8, $9::jsonb, $10) ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING ${jobColumns}`, [id, tenantId, input.type, JSON.stringify(input.payload), input.priority ?? 0, input.maxAttempts ?? 3, (input.availableAt ?? new Date()).toISOString(), input.idempotencyKey ?? null, JSON.stringify(dependencyIds), input.dependencyFailurePolicy ?? "cancel"]);
	if (rows[0]) { wakeups.get(store)?.(); return toJob<T>(rows[0]); }
	if (input.idempotencyKey) {
		const existing = await store.query<JobRow>(`SELECT ${jobColumns} FROM brain_jobs WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, input.idempotencyKey]);
		if (existing[0]) return toJob<T>(existing[0]);
	}
	throw new Error("job was not created");
}

export async function claimJob(store: Store, workerId: string, leaseMs = 60_000, now = new Date(), tenantId = "local", holdTopicLabeling = false): Promise<BrainJob | undefined> {
	if (!workerId.trim() || !Number.isInteger(leaseMs) || leaseMs < 1) throw new Error("invalid job claim");
	return store.transaction(async (transaction) => {
		await transaction.query("UPDATE brain_jobs AS dependent SET status = CASE WHEN dependent.dependency_failure_policy = 'cancel' THEN 'cancelled' ELSE 'failed' END, dead_lettered = dependent.dependency_failure_policy = 'dead-letter', last_error = 'dependency failed or was cancelled', updated_at = now() WHERE dependent.tenant_id = $1 AND dependent.status = 'pending' AND dependent.dependency_failure_policy IN ('cancel', 'dead-letter') AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(dependent.dependency_ids) dependency(id) JOIN brain_jobs prerequisite ON prerequisite.id = dependency.id AND prerequisite.tenant_id = dependent.tenant_id WHERE prerequisite.status IN ('failed', 'cancelled'))", [tenantId]);
		const candidates = await transaction.query<JobRow>(`SELECT ${jobColumns} FROM brain_jobs job WHERE tenant_id = $1 AND dead_lettered = false AND (NOT $3::boolean OR job.type <> 'topic-labeling') AND ((status = 'pending' AND available_at <= $2) OR (status = 'running' AND lease_expires_at < $2)) AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(job.dependency_ids) dependency(id) LEFT JOIN brain_jobs prerequisite ON prerequisite.id = dependency.id AND prerequisite.tenant_id = job.tenant_id WHERE prerequisite.id IS NULL OR (prerequisite.status <> 'complete' AND NOT (job.dependency_failure_policy = 'degraded' AND prerequisite.status IN ('failed', 'cancelled')))) ORDER BY priority DESC, created_at ASC LIMIT 1`, [tenantId, now.toISOString(), holdTopicLabeling]);
		const candidate = candidates[0];
		if (!candidate) return undefined;
		const lease = new Date(now.getTime() + leaseMs).toISOString();
		const rows = await transaction.query<JobRow>(`UPDATE brain_jobs SET status = 'running', worker_id = $2, lease_expires_at = $3, attempts = attempts + 1, degraded_input = dependency_failure_policy = 'degraded' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(dependency_ids) dependency(id) JOIN brain_jobs prerequisite ON prerequisite.id = dependency.id AND prerequisite.tenant_id = brain_jobs.tenant_id WHERE prerequisite.status IN ('failed', 'cancelled')), updated_at = now() WHERE id = $1 AND tenant_id = $4 AND dead_lettered = false AND ((status = 'pending' AND available_at <= $5) OR (status = 'running' AND lease_expires_at < $5)) RETURNING ${jobColumns}`, [candidate.id, workerId, lease, tenantId, now.toISOString()]);
		return rows[0] ? toJob(rows[0]) : undefined;
	});
}

export async function completeJob(store: Store, id: string, workerId: string, tenantId = "local", attempts?: number): Promise<void> {
	const rows = await store.query<{ id: string }>("UPDATE brain_jobs SET status = 'complete', worker_id = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'running' AND worker_id = $3 AND ($4::integer IS NULL OR attempts = $4) RETURNING id", [id, tenantId, workerId, attempts ?? null]);
	if (!rows.length) throw new Error("job is not leased by this worker");
}

export async function renewJobLease(store: Store, id: string, workerId: string, leaseMs = 60_000, now = new Date(), tenantId = "local"): Promise<BrainJob> {
	if (!Number.isInteger(leaseMs) || leaseMs < 1) throw new Error("invalid job lease");
	const lease = new Date(now.getTime() + leaseMs).toISOString();
	const rows = await store.query<JobRow>(`UPDATE brain_jobs SET lease_expires_at = $4, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'running' AND worker_id = $3 AND dead_lettered = false RETURNING ${jobColumns}`, [id, tenantId, workerId, lease]);
	if (!rows.length) throw new Error("job is not leased by this worker");
	return toJob(rows[0]!);
}

const executionCancellationCtes = ", stopped AS (\n UPDATE brain_catalog_executions SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,retryable=false,last_error='execution_cancelled',completed_at=now(),updated_at=now()\n WHERE tenant_id=$2 AND current_job_id IN (SELECT id FROM cancelled) AND status IN ('pending','running') RETURNING id,tenant_id,brain_id\n), stopped_steps AS (\n UPDATE brain_catalog_execution_steps step SET status='failed',error_code='execution_cancelled' FROM stopped run\n WHERE step.execution_id=run.id AND step.tenant_id=run.tenant_id AND step.brain_id=run.brain_id AND step.status='running' RETURNING step.execution_id\n) SELECT id FROM cancelled";

export async function retryFailedJob(store: Store, input: { jobId: string; tenantId?: string; idempotencyKey: string }): Promise<BrainJob> {
 const tenantId = input.tenantId ?? "local";
 if (!input.jobId.trim() || !input.idempotencyKey.trim()) throw new Error("invalid failed-job retry request");
 const rows = await store.query<JobRow>(`SELECT ${jobColumns} FROM brain_jobs WHERE id=$1 AND tenant_id=$2`, [input.jobId, tenantId]);
 const row = rows[0];
 if (!row) throw new Error("job not found");
 if (row.status !== "failed") throw new Error("only failed jobs can be retried");
 const failed = toJob(row);
 return enqueueJob(store, { type: failed.type, payload: failed.payload, tenantId, idempotencyKey: `manual-retry:${failed.id}:${input.idempotencyKey}` });
}

export async function cancelJobRun(store: Store, activityRunId: string, tenantId = "local"): Promise<number> {
	if (!activityRunId.trim() || activityRunId.length > 128 || !tenantId.trim()) throw new Error("invalid job run cancellation");
	const rows = await store.query<{ id: string }>("WITH cancelled AS (UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE tenant_id=$2 AND payload->>'activityRunId'=$1 AND status IN ('pending','running') RETURNING id)" + executionCancellationCtes, [activityRunId, tenantId]);
	return rows.length;
}

export async function cancelJob(store: Store, id: string, tenantId = "local"): Promise<void> {
	const rows = await store.query<{ id: string }>("WITH cancelled AS (UPDATE brain_jobs SET status = 'cancelled', worker_id = NULL, lease_expires_at = NULL, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status IN ('pending', 'running') RETURNING id,payload)" + executionCancellationCtes, [id, tenantId]);
	if (!rows.length) throw new Error("job cannot be cancelled");
	const payloadRows = await store.query<{ payload: unknown }>("SELECT payload FROM brain_jobs WHERE id=$1 AND tenant_id=$2", [id, tenantId]);
	const rawPayload = payloadRows[0]?.payload;
	const payload = typeof rawPayload === "string" ? JSON.parse(rawPayload) as Record<string, unknown> : rawPayload as Record<string, unknown>;
	const path = typeof payload?.path === "string" ? payload.path : "";
	if (payload?.stagedUpload === true && basename(dirname(path)) === "owner-imports" && /^[a-f0-9]{32}\.(?:zip|json)$/u.test(basename(path))) await rm(path, { force: true });
}
export async function listJobs(store: Store, limit = 100, tenantId = "local", status?: string, documentId?: string): Promise<BrainJob[]> {
	if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new Error("invalid job limit");
	if (status !== undefined && !["pending", "running", "complete", "failed", "cancelled"].includes(status)) throw new Error("invalid job status");
	if (documentId !== undefined && (!documentId.trim() || documentId.length > 256)) throw new Error("invalid job document ID");
	const rows = await store.query<JobRow>(`SELECT ${jobColumns} FROM brain_jobs WHERE tenant_id = $2 AND ($3::text IS NULL OR status=$3) AND ($4::text IS NULL OR payload->>'documentId'=$4) ORDER BY created_at DESC LIMIT $1`, [limit, tenantId, status ?? null, documentId ?? null]);
	return rows.map(toJob);
}

export async function runOneJob(store: Store, workerId: string, handlers: Record<string, (job: BrainJob) => Promise<void>>, options: { leaseMs?: number; now?: Date; retryAt?: Date; tenantId?: string; holdTopicLabeling?: boolean } = {}): Promise<BrainJob | undefined> {
	const tenantId = options.tenantId ?? "local";
	await materializeDueSchedules(store, tenantId, options.now, workerId);
	const job = await claimJob(store, workerId, options.leaseMs, options.now, tenantId, options.holdTopicLabeling);
	if (!job) return undefined;
	try {
		const handler = handlers[job.type];
		if (!handler) throw new Error(`no handler registered for job type: ${job.type}`);
		await handler(job);
		await completeJob(store, job.id, workerId, tenantId, job.attempts);
		return { ...job, status: "complete", workerId: undefined, leaseExpiresAt: undefined };
	} catch (error) {
        const cancelled = async () => {
            const rows = await store.query<JobRow>(`SELECT ${jobColumns} FROM brain_jobs WHERE id=$1 AND tenant_id=$2`, [job.id, tenantId]);
            return rows[0]?.status === "cancelled" ? toJob(rows[0]) : undefined;
        };
        const stopped = await cancelled();
        if (stopped) return stopped;
		if (error instanceof YieldJobError) {
			const yielded = await store.query<JobRow>(`UPDATE brain_jobs SET status='pending', attempts=GREATEST(0,attempts-1), worker_id=NULL, lease_expires_at=NULL, available_at=$4, created_at=$4, last_error=NULL, updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$5 RETURNING ${jobColumns}`, [job.id, tenantId, workerId, (error.availableAt ?? new Date()).toISOString(), job.attempts]);
			if (yielded[0]) return toJob(yielded[0]);
			const stoppedDuringYield = await cancelled();
			if (stoppedDuringYield) return stoppedDuringYield;
			throw new Error("job could not yield because its lease was lost");
		}
		const permanent = Boolean(error && typeof error === "object" && "retryable" in error && (error as { retryable?: unknown }).retryable === false);
		try { await failJob(store, job.id, workerId, error instanceof Error ? error.message : "job handler failed", (options.retryAt ?? (error && typeof error === "object" && "retryAfterMs" in error && typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0 ? new Date(Date.now() + Math.min(3_600_000, error.retryAfterMs)) : undefined)), tenantId, job.attempts, permanent); }
        catch {
            const stoppedDuringFailure = await cancelled();
            if (stoppedDuringFailure) return stoppedDuringFailure;
            // A lost lease cannot authorize this worker to modify the replacement run.
        }
        throw error;
	}
}

export async function failJob(store: Store, id: string, workerId: string, error: string, retryAt = new Date(), tenantId = "local", attempts?: number, permanent = false): Promise<JobStatus> {
	if (!error.trim()) throw new Error("job failure must include an error");
	const rows = await store.query<{ status: JobStatus }>("UPDATE brain_jobs SET status = CASE WHEN $7::boolean OR attempts >= max_attempts THEN 'failed' ELSE 'pending' END, dead_lettered = $7::boolean OR attempts >= max_attempts, worker_id = NULL, lease_expires_at = NULL, available_at = $4, last_error = $5, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'running' AND worker_id = $3 AND ($6::integer IS NULL OR attempts = $6) RETURNING status", [id, tenantId, workerId, retryAt.toISOString(), error.slice(0, 4_000), attempts ?? null, permanent]);
	if (!rows.length) throw new Error("job is not leased by this worker");
	return rows[0]!.status;
}

export async function updateJobProgress(store: Store, id: string, workerId: string, progress: Record<string, unknown>, tenantId = "local", attempts?: number): Promise<void> {
	if (!progress || Array.isArray(progress) || Object.values(progress).some((value) => typeof value === "function")) throw new Error("invalid job progress");
	const rows = await store.query<{ id: string }>("UPDATE brain_jobs SET progress = $4::jsonb, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'running' AND worker_id = $3 AND dead_lettered = false AND ($5::integer IS NULL OR attempts = $5) RETURNING id", [id, tenantId, workerId, JSON.stringify(progress), attempts ?? null]);
	if (!rows.length) throw new Error("job is not leased by this worker");
}

export async function recordJobEvent(store: Store, input: { jobId: string; tenantId?: string; eventType: string; metadata?: Record<string, unknown> }): Promise<BrainJobEvent> {
	const tenantId = input.tenantId ?? "local";
	if (!input.jobId.trim() || !tenantId.trim() || !input.eventType.trim()) throw new Error("invalid job event");
	const id = randomUUID();
	const rows = await store.query<{ id: string; created_at: string }>("INSERT INTO brain_job_events (id, tenant_id, job_id, event_type, metadata) SELECT $1, $2, $3, $4, $5::jsonb WHERE EXISTS (SELECT 1 FROM brain_jobs WHERE id = $3 AND tenant_id = $2) RETURNING id, created_at", [id, tenantId, input.jobId, input.eventType, JSON.stringify(input.metadata ?? {})]);
	if (!rows[0]) throw new Error("job is not in the tenant");
	return { id, tenantId, jobId: input.jobId, eventType: input.eventType, metadata: input.metadata ?? {}, createdAt: new Date(rows[0].created_at).toISOString() };
}

export async function attachJob(store: Store, input: { jobId: string; tenantId?: string; name: string; bytes: number; contentHash?: string }): Promise<BrainJobAttachment> {
	const tenantId = input.tenantId ?? "local";
	if (!input.jobId.trim() || !tenantId.trim() || !input.name.trim() || !Number.isInteger(input.bytes) || input.bytes < 0 || input.bytes > 256 * 1024 * 1024) throw new Error("invalid job attachment");
	const contentHash = input.contentHash ?? createHash("sha256").update(`${input.jobId}\0${input.name}\0${input.bytes}`).digest("hex");
	const id = randomUUID();
	const rows = await store.query<{ id: string; created_at: string }>("INSERT INTO brain_job_attachments (id, tenant_id, job_id, name, content_hash, byte_count) SELECT $1, $2, $3, $4, $5, $6 WHERE EXISTS (SELECT 1 FROM brain_jobs WHERE id = $3 AND tenant_id = $2) RETURNING id, created_at", [id, tenantId, input.jobId, input.name, contentHash, input.bytes]);
	if (!rows[0]) throw new Error("job is not in the tenant");
	return { id, tenantId, jobId: input.jobId, name: input.name, contentHash, byteCount: input.bytes, createdAt: new Date(rows[0].created_at).toISOString() };
}

export async function cancelJobTree(store: Store, id: string, tenantId = "local"): Promise<number> {
	if (!id.trim() || !tenantId.trim()) throw new Error("invalid job cancellation");
	const rows = await store.query<{ count: string }>("WITH RECURSIVE tree AS (SELECT id FROM brain_jobs WHERE id = $1 AND tenant_id = $2 UNION ALL SELECT child.id FROM brain_jobs child JOIN tree parent ON child.tenant_id = $2 AND child.dependency_ids ? parent.id), cancelled AS (UPDATE brain_jobs SET status = 'cancelled', worker_id = NULL, lease_expires_at = NULL, updated_at = now() WHERE tenant_id = $2 AND id IN (SELECT id FROM tree) AND status IN ('pending', 'running') RETURNING id)" + executionCancellationCtes, [id, tenantId]);
	return rows.length;
}
