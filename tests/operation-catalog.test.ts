import { describe, expect, test } from "bun:test";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ALL_OPERATION_NAMES, CONTROL_OPERATION_CATALOG, assertOperationCatalog, createFullOperationRegistry } from "../src/brain/operation-catalog";
import { BrainRepository } from "../src/brain/repository";
import { openPgliteBrainStore } from "../src/brain/store";
import { indexBrainRepositoryIsolated } from "../src/brain/pglite-indexer";
import { DurableControlPlane } from "../src/brain/control-plane";

const execFile = promisify(execFileCallback);

describe("complete operation catalog", () => {
	test("classifies every operation once with a scope and trust boundary", () => {
		assertOperationCatalog();
		expect(new Set(ALL_OPERATION_NAMES).size).toBe(ALL_OPERATION_NAMES.length);
		expect(CONTROL_OPERATION_CATALOG.length).toBeGreaterThan(20);
		expect(CONTROL_OPERATION_CATALOG.every((entry) => entry.name.includes(".") && entry.scope && entry.boundary)).toBe(true);
	});

	test("chat connector catalog operations reject a caller-selected noncanonical brain", async () => {
		const store = await openPgliteBrainStore();
		try {
			const registry = createFullOperationRegistry({ repository: { getIdentity: async () => ({ brainId: "canonical-brain" }) } as never, store, stateRoot: "state" });
			await expect(registry.execute({ scope: "admin", tenantId: "local", brainId: "other-brain", principal: "owner" }, "connectors.status", {})).rejects.toMatchObject({ code: "brain_scope_mismatch" });
		} finally { await store.close(); }
	});

	test("search maintenance queues revision-bound rebuild and embedding work", async () => {
		const root = await mkdtemp(join(tmpdir(), "search-maintenance-"));
		const repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore(join(root, "store"));
		try {
			await repository.initialize();
			await execFile("git", ["-C", repository.root, "config", "user.name", "Test"]);
			await execFile("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
			await repository.putPage("notes/search.md", "Search maintenance fixture.");
			const registry = createFullOperationRegistry({ repository, store, embeddingProvider: { model: { id: "search-fixture", dimensions: 2 }, embed: async () => [[1, 0]] } });
			const rebuild = await registry.execute({ scope: "admin", tenantId: "local", principal: "owner" }, "projection.rebuild.enqueue", { idempotencyKey: "rebuild-click-1" }) as { queued: boolean; jobId: string; sourceCommit: string };
			const embeddings = await registry.execute({ scope: "admin", tenantId: "local", principal: "owner" }, "projection.embed.enqueue", { idempotencyKey: "embedding-click-1" }) as { queued: boolean; jobId: string; projectionJobId: string; model: string };
			expect(rebuild).toMatchObject({ queued: true, sourceCommit: await repository.head() });
			expect(embeddings).toMatchObject({ queued: true, projectionJobId: rebuild.jobId, model: "search-fixture" });
			const rows = await store.query<{ id: string; type: string; status: string; dependency_ids: string[]; payload: Record<string, unknown> }>("SELECT id,type,status,dependency_ids,payload FROM brain_jobs WHERE id IN ($1,$2)", [rebuild.jobId, embeddings.jobId]);
			expect(rows).toEqual(expect.arrayContaining([
				expect.objectContaining({ id: rebuild.jobId, type: "indexing", status: "pending", dependency_ids: [], payload: expect.objectContaining({ runId: "rebuild-click-1" }) }),
				expect.objectContaining({ id: embeddings.jobId, type: "embedding", status: "pending", dependency_ids: [rebuild.jobId], payload: expect.objectContaining({ modelIdentity: "search-fixture", brainId: (await repository.getIdentity()).brainId, runId: "rebuild-click-1" }) }),
			]));
		} finally { await store.close(); await rm(root, { recursive: true, force: true }); }
	});

	test("generates one executable full registry and runs dependency-free skills operations", async () => {
		const registry = createFullOperationRegistry({ head: async () => undefined, listPages: async () => [], getSettings: async () => ({ schemaPack: {} }) } as never);
		expect(registry.list().length).toBe(18 + CONTROL_OPERATION_CATALOG.length);
		expect(registry.get("admin.dashboard")).toMatchObject({ requiredScope: "admin", trustBoundary: "remote-safe" });
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "skills.list", {})).toHaveLength(5);
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "skills.push-context", { agent: "codex", query: "q", citations: ["doc:chunk"], confidence: 0.9 })).toMatchObject({ status: "pushed" });
		expect(await registry.execute({ scope: "write", tenantId: "tenant-a", principal: "writer" }, "skills.feedback", { skillId: "brain-search", agent: "codex", outcome: "used" })).toMatchObject({ skillId: "brain-search", outcome: "used" });
		expect(await registry.execute({ scope: "write", tenantId: "tenant-a", principal: "writer" }, "skills.optimizer-propose", { skillId: "brain-search", version: "1.0.0", evidence: "replay", expectedImprovement: "raise recall" })).toMatchObject({ requiresApproval: true });
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.features", {})).toHaveLength(7);
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.code", { path: "src/example.ts", content: "function answer() { return answer(); }" })).toMatchObject({ symbols: [{ name: "answer" }] });
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.route.sources", { tenantId: "tenant-a", query: "parity", sources: [{ id: "a", tenantId: "tenant-a", priority: 2, healthy: true }, { id: "b", tenantId: "tenant-b", priority: 9, healthy: true }] })).toEqual({ tenantId: "tenant-a", sourceIds: ["a"], query: "parity" });
			expect(await registry.execute({ scope: "write", tenantId: "tenant-a", principal: "writer" }, "maintenance.propose", { tenantId: "tenant-a", brainId: "brain-a", findings: ["stale index"] })).toMatchObject({ dryRun: true, proposals: [{ requiresApproval: true }] });
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.anomaly", { records: [{ id: "metric", tenantId: "tenant-a", brainId: "brain-a", baseline: 1, observed: 4, threshold: 1 }] })).toMatchObject([{ id: "metric", severity: "critical" }]);
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.scorecard", { id: "launch", metrics: [{ id: "quality", value: 1, weight: 1 }] })).toMatchObject({ id: "launch", score: 1 });
		expect(await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.recall", { records: [{ id: "memory", tenantId: "tenant-a", brainId: "brain-a", text: "launch plan" }], tenantId: "tenant-a", brainId: "brain-a", query: "launch" })).toMatchObject([{ id: "memory" }]);
		await expect(registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "analysis.route.sources", { tenantId: "tenant-b", query: "private", sources: [] })).rejects.toThrow("tenant scope");
		await expect(registry.execute({ scope: "admin", tenantId: "tenant-a", principal: "reader" }, "admin.dashboard", {})).rejects.toThrow("dependency");
	});

	test("executes durable job schedules through the shared catalog", async () => {
		const store = await openPgliteBrainStore();
		try {
			const registry = createFullOperationRegistry({ repository: { head: async () => undefined, listPages: async () => [], getSettings: async () => ({ schemaPack: {} }) } as never, store });
			const scheduled = await registry.execute({ scope: "admin", tenantId: "tenant-a", principal: "owner" }, "jobs.schedule", { type: "report", payload: { format: "json" }, intervalSeconds: 60, nextRunAt: "2026-07-27T00:00:00.000Z" });
			const prioritized = await registry.execute({ scope: "admin", tenantId: "tenant-a", principal: "owner" }, "jobs.enqueue", { type: "fathom-source-sync", payload: {}, priority: 80, idempotencyKey: "fathom-priority-test" });
			expect(prioritized).toMatchObject({ type: "fathom-source-sync", priority: 80 });
			expect(scheduled).toMatchObject({ tenantId: "tenant-a", type: "report", intervalSeconds: 60, enabled: true });
			expect(scheduled).not.toHaveProperty("revision");
			const publicSchedules = await registry.execute({ scope: "read", tenantId: "tenant-a", principal: "reader" }, "jobs.schedules", {}) as Array<Record<string, unknown>>;
			expect(publicSchedules).toMatchObject([{ type: "report", tenantId: "tenant-a" }]);
			expect(publicSchedules[0]).not.toHaveProperty("revision");
			expect(await registry.execute({ scope: "write", tenantId: "tenant-a", brainId: "brain-a", principal: "writer" }, "skills.feedback", { id: "catalog-feedback", skillId: "brain-search", version: "1.0.0", agent: "codex", outcome: "used", confidence: 0.8 })).toMatchObject({ id: "catalog-feedback", tenantId: "tenant-a", brainId: "brain-a" });
			expect(await registry.execute({ scope: "read", tenantId: "tenant-a", brainId: "brain-a", principal: "reader" }, "skills.feedback.list", {})).toMatchObject([{ id: "catalog-feedback", skillId: "brain-search" }]);
			await expect(registry.execute({ scope: "admin", tenantId: "tenant-a", principal: "owner" }, "jobs.schedule", { type: "report", payload: {}, intervalSeconds: 0 })).rejects.toThrow("below the minimum");
		} finally { await store.close(); }
	});

	test("manages recurring search updates through narrow, revision-checked owner operations", async () => {
		const root = await mkdtemp(join(tmpdir(), "search-schedule-"));
		const repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore(join(root, "store"));
		try {
			await repository.initialize();
			const registry = createFullOperationRegistry({ repository, store });
			const owner = { scope: "admin" as const, tenantId: "local", brainId: (await repository.getIdentity()).brainId, principal: "owner" };
			const first = await registry.execute(owner, "projection.schedule.ensure", { intervalSeconds: 21600 }) as { id: string; intervalSeconds: number; enabled: boolean; revision: string };
			const repeated = await registry.execute(owner, "projection.schedule.ensure", { intervalSeconds: 43200 }) as typeof first;
			expect(repeated).toMatchObject({ id: first.id, intervalSeconds: 43200, enabled: true });
			expect((await registry.execute(owner, "projection.schedule.list", {})) as Array<{ type: string }>).toHaveLength(1);
			const paused = await registry.execute(owner, "projection.schedule.update", { id: repeated.id, expectedRevision: repeated.revision, enabled: false }) as typeof first;
			expect(paused.enabled).toBe(false);
			await expect(registry.execute(owner, "projection.schedule.update", { id: repeated.id, expectedRevision: repeated.revision, enabled: true })).rejects.toThrow("changed");
			const resumed = await registry.execute(owner, "projection.schedule.ensure", { intervalSeconds: 86400 }) as typeof first;
			expect(resumed).toMatchObject({ id: first.id, intervalSeconds: 86400, enabled: true });
			const source = await registry.execute(owner, "jobs.schedule", { type: "fathom-source-sync", payload: {}, intervalSeconds: 86400 }) as { id: string; revision?: string };
			await expect(registry.execute(owner, "projection.schedule.update", { id: source.id, expectedRevision: source.revision ?? "0".repeat(64), enabled: false })).rejects.toThrow("not found");
			await expect(registry.execute({ ...owner, scope: "read" }, "projection.schedule.ensure", { intervalSeconds: 21600 })).rejects.toThrow();
		} finally { await store.close(); await rm(root, { recursive: true, force: true }); }
	});

	test("executes verified retrieval, reasoning, model, security, and drill operations end to end", async () => {
		const root = await mkdtemp(join(tmpdir(), "brain-operation-catalog-"));
		const repository = new BrainRepository(join(root, "brain"));
		const store = await openPgliteBrainStore(join(root, "projection"));
		try {
			await repository.initialize();
			await execFile("git", ["-C", repository.root, "config", "user.name", "Catalog Test"]);
			await execFile("git", ["-C", repository.root, "config", "user.email", "catalog@example.invalid"]);
			await repository.putPage("notes/catalog.md", "The local brain stores durable memory.");
			const privatePage = await repository.putPage("notes/private.md", "Private tenant retrieval must not leak.");
			await repository.setPageAccessLabels(privatePage.path, ["private"], privatePage.revision, privatePage.commit);
			await indexBrainRepositoryIsolated(store, repository);
			const snapshot = await repository.snapshot();
			const registry = createFullOperationRegistry({ repository, store, controlPlane: new DurableControlPlane(store) });
			const context = { scope: "admin" as const, tenantId: "local", brainId: snapshot.brainId, principal: "catalog-test" };
			expect(await registry.execute(context, "admin.user.create", { id: "user-a" })).toEqual({ id: "user-a" });
			expect(await registry.execute(context, "admin.tenant.create", { id: "tenant-a", name: "Tenant A", ownerUserId: "user-a" })).toMatchObject({ id: "tenant-a", name: "Tenant A" });
			const tenantContext = { ...context, tenantId: "tenant-a" };
			expect(await registry.execute(tenantContext, "admin.brain.create", { id: "brain-a", name: "Brain A", canonicalRemote: "https://example.invalid/brain.git" })).toMatchObject({ id: "brain-a", tenantId: "tenant-a" });
			expect(await registry.execute(tenantContext, "admin.membership.grant", { userId: "user-a", brainId: "brain-a", role: "member", visibilityLabels: ["team"] })).toBeUndefined();
			expect(await registry.execute(tenantContext, "admin.group.create", { id: "group-a", name: "Team A" })).toMatchObject({ id: "group-a", tenantId: "tenant-a" });
			expect(await registry.execute(tenantContext, "admin.group.member-add", { groupId: "group-a", userId: "user-a" })).toBeUndefined();
			expect(await registry.execute(tenantContext, "admin.visibility.grant", { brainId: "brain-a", subjectType: "user", subjectId: "user-a", label: "team" })).toMatchObject({ brainId: "brain-a", label: "team" });
			expect(await registry.execute(tenantContext, "admin.source.register", { id: "source-a", brainId: "brain-a", version: "1.0.0", kind: "filesystem" })).toBeUndefined();
			const disabledSource = await registry.execute(tenantContext, "sources.enable", { id: "source-a", enabled: false, confirmation: "sources.enable source-a", idempotencyKey: "disable-source-a" });
			expect(disabledSource).toMatchObject({ result: { id: "source-a", enabled: false }, receipt: { action: "sources.enable", status: "complete" } });
			expect(await registry.execute(tenantContext, "sources.enable", { id: "source-a", enabled: false, confirmation: "sources.enable source-a", idempotencyKey: "disable-source-a" })).toEqual(disabledSource);
			expect(await registry.execute(tenantContext, "admin.oauth-client.create", { id: "client-a", name: "Client A", redirectUris: ["https://example.invalid/callback"], scopes: ["read", "write"] })).toEqual({ id: "client-a" });
			expect(await registry.execute(tenantContext, "admin.oauth-client.revoke", { id: "client-a", confirmation: "admin.oauth-client.revoke client-a", idempotencyKey: "revoke-client-a" })).toMatchObject({ result: { id: "client-a", revoked: true }, receipt: { action: "admin.oauth-client.revoke", targetId: "client-a", status: "complete" } });
			const token = await registry.execute(context, "admin.token.create", { name: "Catalog token", scopes: ["read"], userId: "user-a" }) as { token: string; record: { id: string; tenantId: string } };
			expect(token).toMatchObject({ record: { tenantId: "local" }, token: expect.any(String) });
			expect(await registry.execute(context, "admin.token.list", {})).toMatchObject([{ id: token.record.id, userId: "user-a" }]);
			expect(await registry.execute(context, "admin.token.revoke", { id: token.record.id, confirmation: `admin.token.revoke ${token.record.id}`, idempotencyKey: "revoke-token-a" })).toMatchObject({ result: { id: token.record.id, revoked: true }, receipt: { action: "admin.token.revoke", targetId: token.record.id, status: "complete" } });
			expect(await registry.execute(context, "retrieval.search", { query: "durable memory" })).toMatchObject({ results: [{ path: "notes/catalog.md" }] });
			expect(await registry.execute(context, "reasoning.answer", { question: "durable memory" })).toMatchObject({ citations: [{ path: "notes/catalog.md" }] });
			expect(await registry.execute(context, "models.activate", { kind: "generation", fingerprint: "local-fingerprint" })).toMatchObject({ active: true });
			expect(await registry.execute(context, "security.check", {})).toMatchObject({ status: "checked", repository: { valid: true } });
			expect(await registry.execute(context, "integrity.check", {})).toMatchObject({ status: "checked", repository: { valid: true } });
			expect(await registry.execute(context, "cache.inspect", {})).toMatchObject({ tenantId: "local", entries: 0 });
			expect(await registry.execute(context, "migration.drill", { stage: "rollback" })).toMatchObject({ stage: "rollback", status: "planned" });
			expect(await registry.execute(context, "admin.audit.page", { limit: 1 })).toMatchObject({ events: expect.any(Array) });
			const memberContext = { ...context, scope: "read" as const, userId: "member", authorize: async () => ({ allowedAccessLabels: ["team"] }) };
			expect(await registry.execute(memberContext, "retrieval.search", { query: "private tenant retrieval" })).toMatchObject({ results: [] });
		} finally { await store.close(); await rm(root, { recursive: true, force: true }); }
	});
});

test("catalog readers refresh new Git records once and enforce current access", async () => {
 const root = await mkdtemp(join(tmpdir(), "catalog-freshness-"));
 const repository = new BrainRepository(join(root, "brain"));
 const store = await openPgliteBrainStore();
 try {
  await repository.initialize();
  await execFile("git", ["-C", repository.root, "config", "user.name", "Test"]);
  await execFile("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
  await repository.putPage("seed.md", "Initial record.");
  await indexBrainRepositoryIsolated(store, repository);
  const registry = createFullOperationRegistry({ repository, store });
  const context = { scope: "read" as const, principal: "reader", tenantId: "local", allowedAccessLabels: [] as string[] };
  await expect(registry.execute({ ...context, scope: "admin" }, "projection.rebuild", {})).rejects.toThrow("owner administration");
  const page = await repository.putPage("fresh.md", "Quasar launch responsibility belongs to Morgan.");
  const reads = await Promise.all(Array.from({ length: 4 }, () => registry.execute(context, "retrieval.search", { query: "quasar", options: { mode: "keyword" } }))) as Array<{ results: Array<{ verifiedText: string; citation: { revision: string } }> }>;
  for (const read of reads) {
   expect(read.results).toHaveLength(1);
   expect(read.results[0]!.citation.revision).toBe(page.revision);
   expect(read.results[0]!.verifiedText).toContain("Morgan");
  }
  const runs = await store.query<{ count: number }>("SELECT count(*)::integer AS count FROM brain_projection_runs WHERE git_commit = $1", [page.commit!]);
  expect(runs[0]!.count).toBe(1);
  // Change Git access after the lexical candidates and initial snapshot have
  // already been read. The request cache must resolve HEAD again after inference.
  let changed: ReturnType<typeof repository.setPageAccessLabels> | undefined;
  const duringInference = createFullOperationRegistry({
   repository, store, embeddingProvider: {
    model: { id: "access-probe", dimensions: 2 },
    async embed() {
     changed = repository.setPageAccessLabels(page.path, ["private"], page.revision, page.commit);
     await changed;
     return [[1, 0]];
    },
   },
  });
  expect(await duringInference.execute(context, "retrieval.search", { query: "quasar", options: { mode: "hybrid" } })).toMatchObject({ results: [] });
  expect(changed).toBeDefined();
  const restricted = await changed!;
  expect(await registry.execute(context, "retrieval.search", { query: "quasar", options: { mode: "keyword" } })).toMatchObject({ results: [] });
  expect(await registry.execute({ ...context, allowedAccessLabels: ["private"] }, "context.deliver", { query: "quasar" })).toMatchObject({ outcome: "delivered" });
  await repository.deletePage(page.path, restricted.revision, restricted.commit);
  expect(await registry.execute({ ...context, allowedAccessLabels: ["private"] }, "retrieval.search", { query: "quasar", options: { mode: "keyword" } })).toMatchObject({ results: [] });
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
