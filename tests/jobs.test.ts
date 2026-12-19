import { describe, expect, test } from "bun:test";

const storeModule = ["..", "src", "brain", "store"].join(String.fromCharCode(47));
const jobsModule = ["..", "src", "brain", "jobs"].join(String.fromCharCode(47));
const { openPgliteBrainStore } = await import(storeModule);
const { acquireSchedulerLease, attachJob, cancelJob, cancelJobTree, claimJob, completeJob, createJobSchedule, enqueueJob, failJob, listJobs, listJobSchedules, materializeDueSchedules, recordJobEvent, retryFailedJob, releaseSchedulerLease, renewJobLease, renewSchedulerLease, runOneJob, updateJobProgress } = await import(jobsModule);

describe("durable brain jobs", () => {
	test("leases jobs once, retries failures, and completes only for the owning worker", async () => {
		const store = await openPgliteBrainStore();
		try {
			const queued = await enqueueJob(store, { type: "index", payload: { commit: "abc" }, maxAttempts: 2 });
			expect(await listJobs(store)).toMatchObject([{ id: queued.id, status: "pending" }]);
			const first = await claimJob(store, "worker-a", 60_000);
			expect(first).toMatchObject({ id: queued.id, status: "running", attempts: 1, payload: { commit: "abc" } });
			expect((await renewJobLease(store, queued.id, "worker-a", 60_000)).leaseExpiresAt).toBeDefined();
			expect(await claimJob(store, "worker-b", 60_000)).toBeUndefined();
			await expect(completeJob(store, queued.id, "worker-b")).rejects.toThrow("not leased");
			expect(await failJob(store, queued.id, "worker-a", "temporary", new Date(0))).toBe("pending");
			const retried = await claimJob(store, "worker-b", 60_000);
			expect(retried).toMatchObject({ id: queued.id, attempts: 2, workerId: "worker-b" });
			await completeJob(store, queued.id, "worker-b");
			expect(await claimJob(store, "worker-c", 60_000)).toBeUndefined();
			const cancelled = await enqueueJob(store, { type: "embed", payload: {} });
			await cancelJob(store, cancelled.id);
			expect(await claimJob(store, "worker-c", 60_000)).toBeUndefined();
		} finally { await store.close(); }
	});

	test("manually retries a failed job as a new idempotent queue item", async () => {
		const store = await openPgliteBrainStore();
		try {
			const failed = await enqueueJob(store, { type: "source-sync", payload: { sourceId: "fathom" }, maxAttempts: 1 });
			await expect(runOneJob(store, "worker", { "source-sync": async () => { throw new Error("temporary source failure"); } })).rejects.toThrow("temporary source failure");
			const retry = await retryFailedJob(store, { jobId: failed.id, idempotencyKey: "click-1" });
			expect(retry).toMatchObject({ type: "source-sync", payload: { sourceId: "fathom" }, status: "pending" });
			expect(await retryFailedJob(store, { jobId: failed.id, idempotencyKey: "click-1" })).toMatchObject({ id: retry.id });
			await expect(retryFailedJob(store, { jobId: retry.id, idempotencyKey: "click-2" })).rejects.toThrow("only failed jobs can be retried");
		} finally { await store.close(); }
	});

	test("manual retry preserves the Sync all activity run identity", async () => {
		const store = await openPgliteBrainStore();
		try {
			const failed = await enqueueJob(store, { type: "google-source-sync", payload: { sourceId: "google-calendar", activityRunId: "sync-run-42" }, maxAttempts: 1 });
			await expect(runOneJob(store, "worker", { "google-source-sync": async () => { throw new Error("temporary source failure"); } })).rejects.toThrow("temporary source failure");
			const retry = await retryFailedJob(store, { jobId: failed.id, idempotencyKey: "retry-run-42" });
			expect(retry).toMatchObject({ type: "google-source-sync", status: "pending", payload: { sourceId: "google-calendar", activityRunId: "sync-run-42" } });
		} finally { await store.close(); }
	});

	test("runs a claimed handler once and records handler failures for retry", async () => {
		const store = await openPgliteBrainStore();
		try {
			await enqueueJob(store, { type: "ok", payload: {} });
			await expect(runOneJob(store, "worker", { ok: async () => undefined })).resolves.toMatchObject({ status: "complete" });
			const failed = await enqueueJob(store, { type: "bad", payload: {} });
			await expect(runOneJob(store, "worker", { bad: async () => { throw new Error("boom"); } }, { retryAt: new Date(0) })).rejects.toThrow("boom");
			const stored = await listJobs(store);
			expect(stored.find((job: { id: string }) => job.id === failed.id)).toMatchObject({ status: "pending", lastError: "boom" });
		} finally { await store.close(); }
	});

	test("does not retry errors explicitly marked permanent", async () => {
		const store = await openPgliteBrainStore();
		try {
			const queued = await enqueueJob(store, { type: "permanent", payload: {}, maxAttempts: 8 });
			await expect(runOneJob(store, "worker", { permanent: async () => { throw Object.assign(new Error("credential missing"), { retryable: false }); } })).rejects.toThrow("credential missing");
			expect((await listJobs(store)).find((job: { id: string }) => job.id === queued.id)).toMatchObject({ status: "failed", attempts: 1, deadLettered: true, lastError: "credential missing" });
		} finally { await store.close(); }
	});

	test("persists idempotency keys across enqueue retries and tenant scopes", async () => {
		const store = await openPgliteBrainStore();
		try {
			const first = await enqueueJob(store, { type: "report", payload: { version: 1 }, tenantId: "tenant-a", idempotencyKey: "report-1" });
			const duplicate = await enqueueJob(store, { type: "report", payload: { version: 2 }, tenantId: "tenant-a", idempotencyKey: "report-1" });
			const otherTenant = await enqueueJob(store, { type: "report", payload: { version: 2 }, tenantId: "tenant-b", idempotencyKey: "report-1" });
			expect(duplicate).toMatchObject({ id: first.id, payload: { version: 1 }, idempotencyKey: "report-1" });
			expect(otherTenant.id).not.toBe(first.id);
			const rows = await store.query("SELECT count(*) AS count FROM brain_jobs WHERE idempotency_key = $1", ["report-1"]);
			expect(rows[0]!.count).toBe(2);
		} finally { await store.close(); }
	});

	test("same-worker stale attempts cannot update or complete a newer lease", async () => {
		const store = await openPgliteBrainStore();
		try {
			const queued = await enqueueJob(store, { type: "label", payload: {}, maxAttempts: 4 });
			const firstAt = new Date();
			const first = await claimJob(store, "same-worker", 1_000, firstAt);
			expect(first?.id).toBe(queued.id);
			await failJob(store, queued.id, "same-worker", "retry", new Date(0), "local", first!.attempts);
			const second = await claimJob(store, "same-worker", 1_000, new Date(firstAt.getTime() + 1_000));
			expect(second).toMatchObject({ id: queued.id, attempts: 2 });
			await expect(updateJobProgress(store, queued.id, "same-worker", { stale: true }, "local", first!.attempts)).rejects.toThrow("not leased");
			await expect(completeJob(store, queued.id, "same-worker", "local", first!.attempts)).rejects.toThrow("not leased");
			await expect(failJob(store, queued.id, "same-worker", "stale failure", new Date(0), "local", first!.attempts)).rejects.toThrow("not leased");
			expect(await completeJob(store, queued.id, "same-worker", "local", second!.attempts)).toBeUndefined();
		} finally { await store.close(); }
	});

	test("reclaims work after an expired worker lease", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z");
			const queued = await enqueueJob(store, { type: "index", payload: {}, availableAt: now });
			expect((await claimJob(store, "crashed-worker", 1_000, now))?.id).toBe(queued.id);
			const reclaimed = await claimJob(store, "replacement-worker", 1_000, new Date(now.getTime() + 1_001));
			expect(reclaimed).toMatchObject({ id: queued.id, workerId: "replacement-worker", attempts: 2 });
		} finally { await store.close(); }
	});

	test("does not claim scheduled work before its availability time", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z");
			const queued = await enqueueJob(store, { type: "index", payload: {}, availableAt: new Date(now.getTime() + 60_000) });
			expect(await claimJob(store, "worker", 60_000, now)).toBeUndefined();
			expect(await claimJob(store, "worker", 60_000, new Date(now.getTime() + 60_000))).toMatchObject({ id: queued.id, status: "running" });
		} finally { await store.close(); }
	});

	test("waits for same-tenant dependency jobs before claiming a child", async () => {
		const store = await openPgliteBrainStore();
		try {
			const parent = await enqueueJob(store, { type: "parent", payload: {} });
			const child = await enqueueJob(store, { type: "child", payload: {}, dependencyIds: [parent.id] });
			expect(await claimJob(store, "worker", 60_000)).toMatchObject({ id: parent.id });
			await completeJob(store, parent.id, "worker");
			expect(await claimJob(store, "worker", 60_000)).toMatchObject({ id: child.id, dependencyIds: [parent.id] });
			await expect(enqueueJob(store, { type: "invalid", payload: {}, dependencyIds: ["missing"] })).rejects.toThrow("same tenant");
		} finally { await store.close(); }
	});

	test("applies an explicit dependency failure policy", async () => {
		const store = await openPgliteBrainStore();
		try {
			const cancelledParent = await enqueueJob(store, { type: "parent", payload: {}, maxAttempts: 1 });
			const cancelledChild = await enqueueJob(store, { type: "child", payload: {}, dependencyIds: [cancelledParent.id], dependencyFailurePolicy: "cancel" });
			const cancelledClaim = await claimJob(store, "worker", 60_000);
			await failJob(store, cancelledClaim!.id, "worker", "permanent");
			expect(await claimJob(store, "worker")).toBeUndefined();
			expect((await listJobs(store)).find((job: { id: string }) => job.id === cancelledChild.id)).toMatchObject({ status: "cancelled", dependencyFailurePolicy: "cancel" });

			const deadParent = await enqueueJob(store, { type: "parent", payload: {}, maxAttempts: 1 });
			const deadChild = await enqueueJob(store, { type: "child", payload: {}, dependencyIds: [deadParent.id], dependencyFailurePolicy: "dead-letter" });
			const deadClaim = await claimJob(store, "worker", 60_000);
			await failJob(store, deadClaim!.id, "worker", "permanent");
			expect(await claimJob(store, "worker")).toBeUndefined();
			expect((await listJobs(store)).find((job: { id: string }) => job.id === deadChild.id)).toMatchObject({ status: "failed", deadLettered: true, dependencyFailurePolicy: "dead-letter" });

			const degradedParent = await enqueueJob(store, { type: "parent", payload: {}, maxAttempts: 1 });
			const degradedChild = await enqueueJob(store, { type: "child", payload: {}, dependencyIds: [degradedParent.id], dependencyFailurePolicy: "degraded" });
			const degradedClaim = await claimJob(store, "worker", 60_000);
			await failJob(store, degradedClaim!.id, "worker", "permanent");
			expect(await claimJob(store, "worker")).toMatchObject({ id: degradedChild.id, degradedInput: true, dependencyFailurePolicy: "degraded" });
		} finally { await store.close(); }
	});

	test("scopes listings and worker claims to a tenant", async () => {
		const store = await openPgliteBrainStore();
		try {
			const tenantA = await enqueueJob(store, { type: "index", payload: {}, tenantId: "tenant-a" });
			await enqueueJob(store, { type: "index", payload: {}, tenantId: "tenant-b" });
			expect(await listJobs(store, 100)).toEqual([]);
			expect(await listJobs(store, 100, "tenant-a")).toMatchObject([{ id: tenantA.id, tenantId: "tenant-a" }]);
			expect(await claimJob(store, "worker", 60_000, new Date(), "tenant-b")).toMatchObject({ tenantId: "tenant-b" });
			expect(await claimJob(store, "worker", 60_000, new Date(), "tenant-a")).toMatchObject({ id: tenantA.id, tenantId: "tenant-a" });
			await enqueueJob(store, { type: "index", payload: {}, tenantId: "tenant-a" });
			expect(await listJobs(store, 1, "tenant-a", "running")).toMatchObject([{ id: tenantA.id, status: "running" }]);
			expect(await listJobs(store, 100, "local", "running")).toEqual([]);
			await expect(listJobs(store, 100, "tenant-a", "unknown")).rejects.toThrow("invalid job status");
   const targeted=await enqueueJob(store,{type:"embedding",payload:{documentId:"doc-one"},tenantId:"tenant-a"});
   await enqueueJob(store,{type:"embedding",payload:{documentId:"doc-two"},tenantId:"tenant-a"});
   await enqueueJob(store,{type:"embedding",payload:{documentId:"doc-one"},tenantId:"tenant-b"});
   expect(await listJobs(store,1,"tenant-a",undefined,"doc-one")).toMatchObject([{id:targeted.id}]);
   expect(await listJobs(store,100,"local",undefined,"doc-one")).toEqual([]);
   expect(await listJobs(store,100,"tenant-a","running","doc-one")).toEqual([]);
   await expect(listJobs(store,100,"tenant-a",undefined,"")).rejects.toThrow("invalid job document ID");

		} finally { await store.close(); }
	});

	test("prioritizes due Fathom sync schedules ahead of labeling backfill", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z");
			await enqueueJob(store, { type: "topic-labeling", payload: { documentId: "doc" } });
			await createJobSchedule(store, { type: "fathom-source-sync", payload: {}, intervalSeconds: 86400, nextRunAt: now });
			const [queued] = await materializeDueSchedules(store, "local", now);
			expect(queued).toMatchObject({ type: "fathom-source-sync", priority: 80, maxAttempts: 8 });
			expect(await claimJob(store, "worker", 60_000, now)).toMatchObject({ type: "fathom-source-sync", priority: 80 });
		} finally { await store.close(); }
	});

	test("materializes one due job per recurring schedule and advances its clock", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z");
			const schedule = await createJobSchedule(store, { type: "index", payload: { repositoryRoot: "brain" }, intervalSeconds: 60, nextRunAt: now });
			expect(await materializeDueSchedules(store, "local", now)).toMatchObject([{ type: "index", payload: { repositoryRoot: "brain" } }]);
			expect(await materializeDueSchedules(store, "local", now)).toEqual([]);
			expect(await listJobSchedules(store)).toMatchObject([{ id: schedule.id, nextRunAt: "2026-07-24T00:01:00.000Z" }]);
		} finally { await store.close(); }
	});

	test("chat sync schedules coalesce missed runs and keep owner schedule status current", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z"), payload = { brainId: "brain-a", connectionId: "connection-a", provider: "chatgpt", full: false, cursor: { phase: "active" }, limit: 100, scheduled: true };
			await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,health,backfill_cursor) VALUES('connection-a','local','brain-a','chatgpt','managed-profile','owner@example.invalid','connected',$1::jsonb)", [JSON.stringify({ phase: "archived", page: "stale-cursor" })]);
			await store.query("INSERT INTO brain_chat_schedules(tenant_id,brain_id,connection_id,enabled,next_run_at,successful_runs) VALUES('local','brain-a','connection-a',true,$1,6)", [now.toISOString()]);
			await store.query("INSERT INTO brain_job_schedules(id,tenant_id,type,payload,interval_seconds,next_run_at,enabled) VALUES('chat-schedule:brain-a:connection-a','local','chat-source-sync',$1::jsonb,86400,$2,true)", [JSON.stringify(payload), now.toISOString()]);
			const [queued] = await materializeDueSchedules(store, "local", new Date(now.getTime() + 8 * 86400_000));
			expect(queued).toMatchObject({ type: "chat-source-sync", payload: { ...payload, cursor: { phase: "active" }, full: true }, maxAttempts: 8 });
			expect(await materializeDueSchedules(store, "local", new Date(now.getTime() + 8 * 86400_000))).toEqual([]);
			const schedule = await store.query("SELECT next_run_at FROM brain_chat_schedules WHERE tenant_id='local' AND brain_id='brain-a' AND connection_id='connection-a'") as Array<{ next_run_at: string }>;
			expect(new Date(schedule[0]!.next_run_at).getTime()).toBeGreaterThan(now.getTime() + 8 * 86400_000);
		} finally { await store.close(); }
	});

	test("scheduled chat sync resumes the durable backfill cursor instead of the saved schedule cursor", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z");
			const payload = { brainId: "brain-a", connectionId: "connection-a", provider: "claude", full: false, cursor: { phase: "active", page: "org-1:stale-page" }, limit: 100, scheduled: true };
			await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,workspace_id,health,backfill_cursor) VALUES('connection-a','local','brain-a','claude','managed-profile','owner@example.invalid','org-1','connected',$1::jsonb)", [JSON.stringify({ phase: "archived", page: "org-1:cursor-40", offset: 7 })]);
			await store.query("INSERT INTO brain_chat_schedules(tenant_id,brain_id,connection_id,enabled,next_run_at,successful_runs) VALUES('local','brain-a','connection-a',true,$1,2)", [now.toISOString()]);
			await store.query("INSERT INTO brain_job_schedules(id,tenant_id,type,payload,interval_seconds,next_run_at,enabled) VALUES('chat-schedule:brain-a:connection-a','local','chat-source-sync',$1::jsonb,86400,$2,true)", [JSON.stringify(payload), now.toISOString()]);
			const [queued] = await materializeDueSchedules(store, "local", now);
			expect(queued).toMatchObject({ type: "chat-source-sync", payload: { ...payload, cursor: { phase: "archived", page: "org-1:cursor-40", offset: 7 }, full: false } });
		} finally { await store.close(); }
	});

	test("enforces one scheduler owner per tenant and recovers expired leases", async () => {
		const store = await openPgliteBrainStore();
		try {
			const now = new Date("2026-07-24T00:00:00.000Z");
			expect(await acquireSchedulerLease(store, "scheduler-a", 1_000, "tenant-a", now)).toBe(true);
			expect(await acquireSchedulerLease(store, "scheduler-b", 1_000, "tenant-a", new Date(now.getTime() + 500))).toBe(false);
			expect(await renewSchedulerLease(store, "scheduler-b", 1_000, "tenant-a", now)).toBe(false);
			expect(await renewSchedulerLease(store, "scheduler-a", 1_000, "tenant-a", now)).toBe(true);
			expect(await acquireSchedulerLease(store, "scheduler-b", 1_000, "tenant-a", new Date(now.getTime() + 1_001))).toBe(true);
			expect(await releaseSchedulerLease(store, "scheduler-a", "tenant-a")).toBe(false);
			expect(await releaseSchedulerLease(store, "scheduler-b", "tenant-a")).toBe(true);
		} finally { await store.close(); }
	});

	test("records progress, events, attachments, dead-letter state, and dependent cancellation", async () => {
		const store = await openPgliteBrainStore();
		try {
			const parent = await enqueueJob(store, { type: "parent", payload: {}, maxAttempts: 1 });
			const child = await enqueueJob(store, { type: "child", payload: {}, dependencyIds: [parent.id] });
			const running = await claimJob(store, "worker", 60_000);
			expect(running?.id).toBe(parent.id);
			await updateJobProgress(store, parent.id, "worker", { completed: 1, total: 2 });
			expect((await listJobs(store)).find((job: { id: string }) => job.id === parent.id)?.progress).toEqual({ completed: 1, total: 2 });
			expect((await recordJobEvent(store, { jobId: parent.id, eventType: "progress", metadata: { completed: 1 } })).eventType).toBe("progress");
			expect((await attachJob(store, { jobId: parent.id, name: "input.json", bytes: 12 })).byteCount).toBe(12);
			expect(await failJob(store, parent.id, "worker", "permanent", new Date(0))).toBe("failed");
			expect((await listJobs(store)).find((job: { id: string }) => job.id === parent.id)).toMatchObject({ status: "failed", deadLettered: true });
			expect(await cancelJobTree(store, parent.id)).toBe(1);
			expect((await listJobs(store)).find((job: { id: string }) => job.id === child.id)).toMatchObject({ status: "cancelled" });
		} finally { await store.close(); }
	});
});

test("holding topic labels skips due jobs without consuming attempts and releases them on cutover", async () => {
	const store = await openPgliteBrainStore();
	try {
		const label = await enqueueJob(store, { type: "topic-labeling", payload: {}, priority: 100 });
		const other = await enqueueJob(store, { type: "projection", payload: {} });
		const handlers = { projection: async () => {}, "topic-labeling": async () => {} };
		const hold = { holdTopicLabeling: true };
		expect(await runOneJob(store, "worker", handlers, hold)).toMatchObject({ id: other.id, status: "complete" });
		expect(await runOneJob(store, "worker", handlers, hold)).toBeUndefined();
		expect(await runOneJob(store, "restarted", handlers)).toMatchObject({ id: label.id, status: "complete", attempts: 1 });
	} finally { await store.close(); }
});

test("empty polls avoid lease writes and enqueue wakes a sleeping worker",async()=>{
 const {listenForJobs,nextWorkerDelay}=await import("../src/brain/jobs");
 const store=await openPgliteBrainStore();
 let wakes=0;
 const stop=listenForJobs(store,()=>wakes++);
 try {
  for (let i=0;i<5;i++) await runOneJob(store,"worker",{});
  expect(await store.query("SELECT * FROM brain_scheduler_leases")).toEqual([]);
  await createJobSchedule(store,{type:"clock",payload:{},intervalSeconds:30,nextRunAt:new Date(Date.now()+800)});
  expect(await nextWorkerDelay(store,2000)).toBeLessThan(1500);
  await enqueueJob(store,{type:"ready",payload:{}});
  expect(wakes).toBe(2);
  stop();
  await enqueueJob(store,{type:"new",payload:{}});
  expect(wakes).toBe(2);
 } finally {stop();await store.close();}
});
