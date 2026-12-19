import { request } from "node:http";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { defaultConfig } from "../src/config";
import { startLocalService, callLocalService } from "../src/local-service";
import { startOwnerUi } from "../src/owner-ui";
import { createOwnerSession, authorizeOwnerSession, revokeOwnerSession } from "../src/brain/owner-sessions";
import { openPgliteBrainStore } from "../src/brain/store";
import { enqueueJob, runOneJob } from "../src/brain/jobs";
import { DurableControlPlane } from "../src/brain/control-plane";
import { deviceAccessPaths, type TailscaleRunner } from "../src/device-installation";
import { DEFAULT_SCHEMA_PACK } from "../src/brain/schema";
test("owner sessions enforce brain, origin, CSRF, expiry and revocation independently of MCP web sessions", async () => {
 const store = await openPgliteBrainStore();
 try {
  const now = new Date("2030-01-01T00:00:00Z"), origin = "http://127.0.0.1:1234";
  const session = await createOwnerSession(store, "brain", origin, now);
  await authorizeOwnerSession(store, "brain", origin, session.id, session.csrf, now);
  for (const [brain, url, id, csrf] of [["other", origin, session.id, session.csrf], ["brain", origin + "0", session.id, session.csrf], ["brain", origin, session.id, "x".repeat(43)]]) await expect(authorizeOwnerSession(store, brain!, url!, id!, csrf!, now)).rejects.toMatchObject({ code: "owner_session_required" });
  await expect(authorizeOwnerSession(store, "brain", origin, session.id, session.csrf, new Date(now.getTime() + 31 * 60000))).rejects.toThrow();
  await revokeOwnerSession(store, "brain", session.id);
  await expect(authorizeOwnerSession(store, "brain", origin, session.id, session.csrf, now)).rejects.toThrow();
  const legacy = await new DurableControlPlane(store).createWebSession({ scope: "admin", principal: "mcp", tenantId: "local" }, "owner-browser");
  await expect(authorizeOwnerSession(store, "brain", origin, legacy.id, legacy.csrfToken)).rejects.toThrow();
 } finally { await store.close(); }
});
test("owner UI previews and reports an archive migration through authenticated routes", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-migration-"));
 const config = { ...defaultConfig({}), stateRoot: join(root, "state"), archiveRoot: join(root, "legacy") };
 await mkdir(config.archiveRoot, { recursive: true });
 await mkdir(join(root, "destination"), { recursive: true });
 await writeFile(join(config.archiveRoot, "note.md"), "---\nmanas_id: owner-migration-note\n---\n\nA note in the legacy archive.");
 const configPath = join(root, "config.json"), repositoryRoot = join(root, "brain"), storePath = join(root, "store");
 await writeFile(configPath, JSON.stringify({ stateRoot: config.stateRoot }));
 const service = await startLocalService({ config, repositoryRoot, storePath, worker: false });
 const credentials = { put: async (_key: string) => {}, get: async () => { throw Object.assign(new Error("missing"), { code: "credential_not_found" }); }, remove: async () => {} };
 const ui = await startOwnerUi(service.engine, { configFilePath: configPath, repositoryRoot: service.engine.repository.root, storePath, fathom: { credentials } });
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  const login = await post("login", { ticket });
  cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  expect(login.value.ok).toBe(true);
  const capabilities = await post("capabilities", {});
  expect(capabilities.value).toMatchObject({ ok: true, data: { actions: expect.arrayContaining([expect.objectContaining({ id: "fathom.connect", available: true }), expect.objectContaining({ id: "local-source.choose", available: expect.any(Boolean) }), expect.objectContaining({ id: "service.manage", available: false, reason: expect.any(String) })]) } });
  const connectionSummary = await post("connections/summary", {});
  expect(connectionSummary.value).toMatchObject({ ok: true, data: { connections: expect.arrayContaining([expect.objectContaining({ id: "fathom", health: "not_connected", importedCount: 0 })]), details: { fathom: { connected: false, credentialState: "missing" }, local: { sources: [] } } } });
  expect(JSON.stringify(connectionSummary.value)).not.toContain(root);
  const preview = await post("migration/preview", { sourcePath: config.archiveRoot, targetParent: join(root, "destination"), directoryName: "new-brain" });
  expect(preview.response.status).toBe(200);
  expect(preview.value).toMatchObject({ ok: true, data: { status: "planned", sourceFiles: 1, pages: 1, copied: 0 } });
  const migrationId = preview.value.data.id;
  const status = await post("migration/status", { migrationId });
  expect(status.value).toMatchObject({ ok: true, data: { id: migrationId, status: "planned", sourceFiles: 1, pages: 1 } });
  expect((await post("migration/status", { migrationId: "invalid" })).value.error.code).toBe("invalid_migration_id");
  expect((await post("local-manager/prepare", { kind: "migration.activate", migrationId, expectedCommit: "0".repeat(40), acceptShadowDifferences: false })).value.error.code).toBe("stale_migration_preview");
  expect((await post("migration/shadow", { migrationId, queries: ["note"] })).value.error.code).toBe("migration_shadow_failed");
  expect((await post("migration/shadow", { migrationId, queries: [] })).value.error.code).toBe("invalid_migration_shadow");
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("service-owned browser rejects forged access, executes canonical memory flows, and rechecks revocation", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-ui-"));
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const service = await startLocalService({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 try {
  execFileSync("git", ["-C", service.engine.repository.root, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", service.engine.repository.root, "config", "user.email", "test@example.invalid"]);
  await expect(callLocalService(config, "ui.open", {}, { context: { scope: "read" } })).rejects.toMatchObject({ code: "owner_access_required" });
  await expect(callLocalService(config, "ui.open", {}, { context: { scope: "admin", allowedAccessLabels: [] } })).rejects.toMatchObject({ code: "owner_access_required" });
  const configPath = join(root, "config.json"); await writeFile(configPath, JSON.stringify({ stateRoot: config.stateRoot }));
  const cli = Bun.spawn([process.execPath, "src/cli.ts", "ui", "status", "--config", configPath, "--json"], { stdout: "pipe", stderr: "pipe" });
  const [cliOutput, cliError, cliCode] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  expect(cliCode).toBe(0); expect(cliError).toBe(""); expect(cliOutput).toContain('"running": false');
  const starts = await Promise.all([callLocalService(config, "ui.start"), callLocalService(config, "ui.start")]) as Array<{ origin: string }>;
  expect(starts[0]!.origin).toBe(starts[1]!.origin);
  const login = await callLocalService(config, "ui.open") as { url: string };
  const url = new URL(login.url), origin = url.origin, ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  const page = await fetch(origin);
  const pageText = await page.text();
  expect(pageText).toContain("data-screen=\"library\"");
  expect(pageText).toContain("data-screen=\"connections\"");
  const clientAsset = await fetch(new URL("app.js", origin));
  expect(clientAsset.status).toBe(200);
  const clientScript = await clientAsset.text();
  expect(clientScript).toContain('card("Recent additions"');
  expect(clientScript).toContain("Object.assign(render, {");
  const deepLink = await fetch(origin + String.fromCharCode(47) + "?screen=settings");
  expect(deepLink.status).toBe(200); expect(await deepLink.text()).toContain("data-screen=\"settings\"");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(page.headers.get("cache-control")).toBe("no-store");
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown, headers: Record<string, string> = {}) => {
   const response = await fetch(origin + "/api/" + path, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf, ...headers }, body: JSON.stringify(input), signal: AbortSignal.timeout(10000) });
   return { response, value: await response.json() as any };
  };
  expect((await post("status", {})).response.status).toBe(401);
  expect((await post("storage", {})).response.status).toBe(401);
  expect((await post("login", { ticket }, { Origin: "https://evil.invalid" })).response.status).toBe(400);
  const signedIn = await post("login", { ticket });
  cookie = signedIn.response.headers.get("set-cookie")!.split(";")[0]!;
  csrf = signedIn.value.data.csrf;
  expect(signedIn.response.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict");
  expect((await post("login", { ticket })).response.status).toBe(401);
  expect((await post("storage", {}, { "X-Manas-Csrf": "bad" })).response.status).toBe(401);
  expect((await post("storage", { path: "/" })).value.error.code).toBe("invalid_storage_request");
  const storage = (await post("storage", {})).value;
  expect(storage).toMatchObject({ok:true,data:{partial:false,wal:{history:[]}}});
  expect(storage.data.sizes.database).toBeGreaterThan(0);
  expect(storage.data.sizes.library).toBeGreaterThan(0);
  expect(JSON.stringify(storage)).not.toContain(root);
  expect(clientScript).toContain("render.storage(parent, current)");
  expect(clientScript).toContain("Transaction log cleanup");
  const localChatJob = await post("operation", { operation: "local-chat.enqueue", input: { provider: "codex", idempotencyKey: "owner-ui-local-chat" } });
  expect(localChatJob.value.data).toMatchObject({ type: "local-chat-sync", status: "pending", payload: { provider: "codex" } });
  expect((await post("operation", { operation: "local-chat.enqueue", input: { provider: "codex", idempotencyKey: "owner-ui-local-chat" } })).value.data.id).toBe(localChatJob.value.data.id);
  expect((await post("operation", { operation: "jobs.schedule", input: { type: "anything", payload: {}, intervalSeconds: 3600 } })).value.error.code).toBe("operation_not_allowed");
  const createUser = await post("operation", { operation: "admin.user.create", input: { id: "remote-client" } });
  expect(createUser.value.data).toMatchObject({ id: "remote-client" });
  expect((await post("operation", { operation: "admin.membership.grant", input: { userId: "remote-client", role: "member" } })).value.ok).toBe(true);
  const createdSession = await post("operation", { operation: "admin.session.create", input: { userId: "remote-client" } });
  expect(createdSession.value.data.session).toMatchObject({ tenantId: "local", userId: "remote-client", csrfToken: expect.any(String) });
  const webSession = createdSession.value.data.session as { id: string; csrfToken: string };
  const listedSessions = await post("operation", { operation: "admin.session.list", input: { limit: 10 } });
  expect(listedSessions.value.data.sessions).toHaveLength(1);
  expect(listedSessions.value.data.sessions[0]).toMatchObject({ userId: "remote-client", createdAt: expect.any(String), lastSeenAt: expect.any(String), absoluteExpiresAt: expect.any(String) });
  const safeSessionJson = JSON.stringify(listedSessions.value.data);
  expect(safeSessionJson.includes(webSession.id)).toBe(false);
  expect(safeSessionJson.includes(webSession.csrfToken)).toBe(false);
  const sessionRecordId = listedSessions.value.data.sessions[0].id;
  expect((await post("operation", { operation: "auth.session.revoke", input: { sessionId: webSession.id } })).value.error.code).toBe("operation_not_allowed");
  const revokeSessionInput = { id: sessionRecordId, confirmation: "admin.session.revoke " + sessionRecordId, idempotencyKey: "owner-ui-session-revoke" };
  expect((await post("operation", { operation: "admin.session.revoke", input: { ...revokeSessionInput, confirmation: "wrong" } })).value.error.message).toContain("typed confirmation");
  expect((await post("operation", { operation: "admin.session.revoke", input: revokeSessionInput })).value.data).toMatchObject({ result: { id: sessionRecordId, revoked: true }, receipt: { status: "complete" } });
  expect((await post("operation", { operation: "admin.session.revoke", input: revokeSessionInput })).value.data).toMatchObject({ result: { id: sessionRecordId, revoked: true }, receipt: { status: "complete" } });
  expect((await post("operation", { operation: "admin.session.list", input: {} })).value.data.sessions).toEqual([]);
  const scheduledSearch = await post("operation", { operation: "projection.schedule.ensure", input: { intervalSeconds: 21600 } });
  expect(scheduledSearch.value.data).toMatchObject({ type: "index", intervalSeconds: 21600, enabled: true, payload: { repositoryRoot: service.engine.repository.root } });
  const listedSearch = await post("operation", { operation: "projection.schedule.list", input: {} });
  expect(listedSearch.value.data).toMatchObject([{ id: scheduledSearch.value.data.id }]);
  expect((await post("operation", { operation: "reminders.owner.list", input: {} })).value.data).toMatchObject({ items: [], supported: expect.any(Boolean) });
  expect((await post("operation", { operation: "reminders.cancel", input: { id: "missing-reminder" } })).value.error.code).toBe("reminder_unavailable");
  const execution = await service.engine.operations.execute({ scope: "admin", tenantId: "local", principal: "owner-browser-test" }, "execution.start", { idempotencyKey: "owner-ui-execution-run", steps: [{ operation: "retrieval.search", input: { query: "Juniper" } }] }) as { id: string; status: string };
  expect(execution.status).toBe("pending");
  const executionList = await post("operation", { operation: "execution.list", input: { limit: 25 } });
  expect(executionList.value.data.executions).toContainEqual(expect.objectContaining({ id: execution.id, status: "pending" }));
  const executionStatus = await post("operation", { operation: "execution.status", input: { id: execution.id } });
  expect(executionStatus.value.data).toMatchObject({ id: execution.id, status: "pending", steps: [{ operation: "retrieval.search", status: "pending" }] });
  const cancelledExecution = await post("operation", { operation: "execution.cancel", input: { id: execution.id } });
  expect(cancelledExecution.value.data).toMatchObject({ id: execution.id, status: "cancelled" });
  const listedRevision = listedSearch.value.data[0].revision;
  expect(typeof listedRevision).toBe("string");
  const pausedSearch = await post("operation", { operation: "projection.schedule.update", input: { id: scheduledSearch.value.data.id, expectedRevision: listedRevision, enabled: false } });
  expect(pausedSearch.value.data).toMatchObject({ id: scheduledSearch.value.data.id, enabled: false });
  expect((await post("status", {}, { "X-Manas-Csrf": "bad" })).response.status).toBe(401);
  expect((await post("status", {}, { Origin: "" })).response.status).toBe(400);
  expect((await post("status", {}, { Host: "evil.invalid" })).response.status).toBe(400);
  expect((await post("operation", { operation: "auth.session.create", input: { userId: "owner-browser" } })).value.error.code).toBe("operation_not_allowed");
  const answer = (await post("operation", { operation: "reasoning.answer", input: { question: "Juniper owner?" } })).value.data;
  expect(answer).toMatchObject({ outcome: "insufficient_evidence", answerId: expect.any(String) });
  expect((await post("operation", { operation: "answers.recent", input: { limit: 10 } })).value.data).toMatchObject({ answers: [expect.objectContaining({ answerId: answer.answerId, question: "Juniper owner?", freshness: "current", outcome: "insufficient_evidence" })] });
  expect((await post("operation", { operation: "answers.feedback.reset", input: { answerId: "missing-answer" } })).value.data).toMatchObject({ reset: true, rankingInfluence: false });
  const question = await post("operation", { operation: "questions.put", input: { question: "What changed this week?", visibility: [], idempotencyKey: "owner-browser-question" } });
  expect(question.value.ok).toBe(true);
  const pin = (await post("operation", { operation: "questions.list", input: {} })).value.data.questions[0];
  const changedPin = await post("operation", { operation: "questions.put", input: { id: pin.id, expectedRevision: pin.revision, question: "What changed this month?", visibility: [], idempotencyKey: "owner-browser-question-edit" } });
  expect(changedPin.value.ok).toBe(true);
  expect((await post("operation", { operation: "questions.delete", input: { id: pin.id, expectedRevision: pin.revision } })).value.ok).toBe(false);
  expect((await post("operation", { operation: "questions.delete", input: { id: pin.id, expectedRevision: changedPin.value.data.revision } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "questions.list", input: {} })).value.data.questions).toEqual([]);
  const graphHead = (await post("operation", { operation: "brain_status", input: {} })).value.data.head;
  expect((await post("operation", { operation: "put_page", input: { path: "notes/owner-graph.md", content: "Maya owns Juniper.", expectedHead: graphHead } })).value.ok).toBe(true);
  const graphEvidence = (await post("operation", { operation: "retrieval.search", input: { query: "Maya owns Juniper", limit: 10, options: { mode: "keyword" } } })).value.data.results[0];
  const person = await post("operation", { operation: "entities.put", input: { idempotencyKey: "owner-graph-person", name: "Maya", entityType: "person", aliases: [], evidence: [graphEvidence.citation], confidence: 0.9 } });
  const project = await post("operation", { operation: "entities.put", input: { idempotencyKey: "owner-graph-project", name: "Juniper", entityType: "project", aliases: [], evidence: [graphEvidence.citation], confidence: 0.9 } });
  expect(person.value.ok).toBe(true); expect(project.value.ok).toBe(true);
  const relation = await post("operation", { operation: "relationships.put", input: { idempotencyKey: "owner-graph-relation", fromId: person.value.data.id, toId: project.value.data.id, relationshipType: "owns", evidence: [graphEvidence.citation], confidence: 0.9 } });
  expect(relation.value.ok).toBe(true);
  const graph = await post("operation", { operation: "relationships.query", input: { from: "Maya", to: "Juniper", direction: "outbound", maximumDepth: 1, maximumResults: 20 } });
  expect(graph.value.data.results[0]).toMatchObject({ entity: { name: "Juniper" }, chain: [{ relationshipType: "owns" }] });
  const updatedPerson = await post("operation", { operation: "entities.put", input: { id: person.value.data.id, expectedRevision: person.value.data.revision, idempotencyKey: "owner-graph-person-edit", name: "Maya Chen", entityType: "person", aliases: ["Maya"], evidence: [graphEvidence.citation], confidence: 1 } });
  expect(updatedPerson.value.ok).toBe(true);
  const updatedRelation = await post("operation", { operation: "relationships.put", input: { id: relation.value.data.id, expectedRevision: relation.value.data.revision, idempotencyKey: "owner-graph-relation-edit", fromId: person.value.data.id, toId: project.value.data.id, relationshipType: "leads", evidence: [graphEvidence.citation], confidence: 1 } });
  expect(updatedRelation.value.ok).toBe(true);
  expect((await post("operation", { operation: "relationships.query", input: { from: "Maya", to: "Juniper", direction: "outbound", maximumDepth: 1, maximumResults: 20 } })).value.data.results[0].chain[0]).toMatchObject({ relationshipType: "leads" });
  const pinnedSkills = await post("operation", { operation: "skills.list", input: {} });
  expect(pinnedSkills.value.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: "brain-search", version: "1.0.0" })]));
  expect((await post("operation", { operation: "skills.resolve", input: { id: "brain-search", agent: "codex", version: "1.0.0" } })).value.data).toMatchObject({ id: "brain-search", agents: expect.arrayContaining(["codex"]) });
  const skillFeedback = await post("operation", { operation: "skills.feedback", input: { id: "owner-skill-feedback", skillId: "brain-search", version: "1.0.0", agent: "codex", outcome: "used", confidence: 0.9 } });
  expect(skillFeedback.value.data).toMatchObject({ id: "owner-skill-feedback", skillId: "brain-search", outcome: "used", confidence: 0.9 });
  expect((await post("operation", { operation: "skills.feedback.list", input: { skillId: "brain-search", limit: 10 } })).value.data).toContainEqual(expect.objectContaining({ id: "owner-skill-feedback" }));
  expect((await post("operation", { operation: "skills.propose", input: { id: "brain-search", agent: "codex", version: "1.0.0", changes: "Prepare an adapter draft." } })).value.data).toMatchObject({ status: "proposal", requiresApproval: true });
  expect((await post("operation", { operation: "skills.optimizer-propose", input: { skillId: "brain-search", version: "1.0.0", evidence: "A repeated feedback pattern.", expectedImprovement: "Clarify citation handling." } })).value.data).toMatchObject({ status: "proposal", requiresApproval: true });
  const schemaTarget = { ...DEFAULT_SCHEMA_PACK, version: "2", pathTypes: { ...DEFAULT_SCHEMA_PACK.pathTypes, "projects/": "project" } };
  const schemaPreview = await post("operation", { operation: "schema.activation.preview", input: { targetPack: schemaTarget } });
  expect(schemaPreview.value.data).toMatchObject({ status: "planned", plan: { compatible: true, requiresMigration: false, added: ["projects/"] } });
  expect((await post("operation", { operation: "schema.activation.approve", input: { id: schemaPreview.value.data.id } })).value.data.status).toBe("approved");
  expect((await post("operation", { operation: "schema.activation.apply", input: { id: schemaPreview.value.data.id } })).value.data.status).toBe("applied");
  expect((await post("operation", { operation: "schema.activation.list", input: {} })).value.data.current.version).toBe("2");
  expect((await post("operation", { operation: "schema.activation.rollback", input: { id: schemaPreview.value.data.id } })).value.data.status).toBe("rolled_back");
  expect((await post("operation", { operation: "schema.activation.list", input: {} })).value.data.current.version).toBe("1");
  expect((await post("operation", { operation: "devices.status", input: {} })).value.data).toMatchObject({ installed: false, owned: false });
  const assertion = "<img src=x onerror=alert(1)> Juniper owner is Maya.";
  const write = await post("operation", { operation: "memory.remember", input: { text: assertion, idempotencyKey: "ui-memory", provenance: { sourceType: "user" }, visibility: ["private"] } });
  expect(write.value.ok).toBe(true);
  const memory = write.value.data;
  expect((await post("operation", { operation: "memory.recall", input: { query: "Juniper" } })).value.data.results[0].text).toBe(assertion);
  expect((await post("operation", { operation: "memory.forget", input: { id: memory.id, expectedRevision: memory.revision, idempotencyKey: "ui-withdraw" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "memory.recall", input: { query: "Juniper" } })).value.data.results).toEqual([]);
  expect((await post("operation", { operation: "memory.history", input: { id: memory.id } })).value.data.history).toHaveLength(2);
  expect((await post("status", { text: "x".repeat(262144) })).response.status).toBe(413);
  const definition = service.engine.operations.get("retrieval.search"), previous = definition.execute;
  let release!: () => void, started!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; }), entered = new Promise<void>((resolve) => { started = resolve; });
  definition.execute = async () => { started(); await waiting; return { secret: "do not disclose after logout" }; };
  const pending = post("operation", { operation: "retrieval.search", input: { query: "Juniper" } });
  await entered;
  expect((await post("logout", {})).value.ok).toBe(true);
  release();
  const revoked = await pending;
  expect(revoked.response.status).toBe(401);
  expect(JSON.stringify(revoked.value)).not.toContain("do not disclose");
  definition.execute = previous;
  expect((await post("status", {})).response.status).toBe(401);
  await callLocalService(config, "ui.stop");
  expect(await callLocalService(config, "ui.status")).toMatchObject({ running: false });
 } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

test("stopping the owner UI drains an interrupted request without stalling the service", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-ui-stop-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const service = await startLocalService({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 const clients: Array<{ destroy(): void }> = [];
 try {
  const { origin } = await callLocalService(config, "ui.start") as { origin: string };
  const connection = request(origin + "/api/login", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" } });
  clients.push(connection);
  connection.on("error", () => {});
  const connected = new Promise<void>((resolve) => connection.once("socket", (socket) => socket.connecting ? socket.once("connect", resolve) : resolve()));
  connection.write("{"); await connected;
  const { connect } = await import("node:net");
  await new Promise<void>((resolve, reject) => {
   const raw = connect({ host: "127.0.0.1", port: Number(new URL(origin).port) }, () => {
    raw.write("POST /api/login HTTP/1.1\r\nHost: " + new URL(origin).host + "\r\n"); resolve();
   });
   clients.push(raw); raw.on("error", reject);
  });
  const before = Date.now();
  expect(await callLocalService(config, "ui.stop", {}, { timeoutMs: 2000 })).toEqual({ running: false });
  expect(Date.now() - before).toBeLessThan(2000);
  connection.destroy();
  expect(await callLocalService(config, "service.status")).toMatchObject({ running: true });
 } finally { for (const client of clients) client.destroy(); await service.close(); await rm(root, { recursive: true, force: true }); }
}, 10000);


test("owner browser supports Fathom preview, connect, manual sync, scheduling, recording settings, and disconnect", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-fathom-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const service = await startLocalService({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 let savedKey = "";
 const credentials = { put: async (key: string) => { savedKey = key; }, get: async () => { if (!savedKey) throw Object.assign(new Error("missing"), { code: "credential_not_found" }); return savedKey; }, remove: async () => { savedKey = ""; } };
 const seenKeys: string[] = [];
 const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => { const value = new Headers(init?.headers).get("X-Api-Key") || ""; seenKeys.push(value); return value === "invalid-key" ? new Response("private rejection", { status: 401 }) : Response.json({ items: [{ recording_id: 8 }], next_cursor: null }); }) as typeof fetch;
 service.engine.config.providers = {
  generation: { endpoint: "http://127.0.0.1:11434/v1/chat/completions", model: "answer-current", privacy: "local", apiKey: "private-model-key" },
  embedding: { endpoint: "http://localhost:11434/v1/embeddings", model: "search-current", privacy: "local" },
 };
 const modelRequests: string[] = [];
 const providerFetcher = (async (input: RequestInfo | URL) => { const endpoint = String(input); modelRequests.push(endpoint); return endpoint.includes("127.0.0.1") ? Response.json({ data: [{ id: "answer-next" }] }) : Response.json({ data: [{ id: "search-next" }] }); }) as typeof fetch;
 const ui = await startOwnerUi(service.engine, { providerFetcher, fathom: { credentials, fetcher } });
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  const login = await post("login", { ticket }); cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  const answerModels = await post("models/discover", { kind: "generation" });
  const searchModels = await post("models/discover", { kind: "embedding" });
  expect(answerModels.value).toMatchObject({ ok: true, data: { models: ["answer-next"], supported: true } });
  expect(searchModels.value).toMatchObject({ ok: true, data: { models: ["search-next"], supported: true } });
  expect(answerModels.response.headers.get("cache-control")).toBe("no-store");
  expect(JSON.stringify([answerModels.value, searchModels.value])).not.toContain("private-model-key");
  expect(modelRequests).toEqual(["http://127.0.0.1:11434/v1/models", "http://localhost:11434/v1/models"]);
  expect((await post("models/discover", { kind: "transcription" })).value.error.code).toBe("invalid_model_kind");
  const createdToken = await post("operation", { operation: "admin.token.create", input: { name: "browser fixture", scopes: ["read", "write"] } });
  expect(createdToken.value.data.record).toMatchObject({ name: "browser fixture", scopes: ["read", "write"] });
  expect(createdToken.value.data.token).toBeTruthy();
  const tokenList = await post("operation", { operation: "admin.token.list", input: {} });
  expect(JSON.stringify(tokenList.value.data)).not.toContain(createdToken.value.data.token);
  const audit = await post("operation", { operation: "admin.audit.page", input: { limit: 100 } });
  expect(audit.value.data.events.some((event: { action: string }) => event.action === "access_token.created")).toBe(true);
  expect(JSON.stringify(audit.value.data)).not.toContain(createdToken.value.data.token);
  const directory = await post("operation", { operation: "admin.directory", input: {} });
  expect(directory.value).toMatchObject({ ok: true, data: { tenantMemberships: [], brainMemberships: [], groups: [], oauthClients: [] } });
  expect((await post("admin/tenants", {})).value.data).toMatchObject({ tenants: [{ id: "local", name: "Local" }], selectedTenantId: "local" });
  expect((await post("operation", { operation: "admin.user.create", input: { id: "browser-admin-user" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.tenant.create", input: { id: "browser-admin-tenant", name: "Browser tenant", ownerUserId: "browser-admin-user" } })).value.ok).toBe(true);
  expect((await post("admin/tenant/select", { tenantId: "browser-admin-tenant" })).value.data).toMatchObject({ tenant: { id: "browser-admin-tenant", name: "Browser tenant" } });
  expect((await post("operation", { operation: "admin.directory", input: {} })).value.data.tenant).toMatchObject({ id: "browser-admin-tenant", name: "Browser tenant" });
  expect((await post("admin/tenant/select", { tenantId: "unavailable-tenant" })).value.error.code).toBe("tenant_unavailable");
  expect((await post("operation", { operation: "admin.brain.create", input: { id: "browser-admin-brain", name: "Browser brain" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.membership.grant", input: { userId: "browser-admin-user", brainId: "browser-admin-brain", role: "admin", visibilityLabels: ["private"] } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.group.create", input: { id: "browser-admin-group", name: "Browser group" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.group.member-add", input: { groupId: "browser-admin-group", userId: "browser-admin-user" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.visibility.grant", input: { brainId: "browser-admin-brain", subjectType: "group", subjectId: "browser-admin-group", label: "team" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.source.register", input: { id: "browser-admin-source", brainId: "browser-admin-brain", version: "1", kind: "custom" } })).value.ok).toBe(true);
  expect((await post("operation", { operation: "admin.oauth-client.create", input: { id: "browser-admin-client", name: "Browser client", redirectUris: ["http://127.0.0.1/callback"], scopes: ["read"], publicClient: false, clientSecret: "one-time-browser-secret" } })).value.data).toMatchObject({ id: "browser-admin-client" });
  const adminDirectory = await post("operation", { operation: "admin.directory", input: {} });
  expect(adminDirectory.value.data).toMatchObject({ brains: [{ id: "browser-admin-brain" }], brainMemberships: [{ userId: "browser-admin-user", brainId: "browser-admin-brain", role: "admin" }], groups: [{ id: "browser-admin-group" }], groupMembers: [{ groupId: "browser-admin-group", userId: "browser-admin-user" }], visibilityGrants: [{ subjectId: "browser-admin-group", label: "team" }], sources: [{ id: "browser-admin-source" }], oauthClients: [{ id: "browser-admin-client", publicClient: false }] });
  expect(JSON.stringify(adminDirectory.value.data)).not.toContain("one-time-browser-secret");
  expect((await post("operation", { operation: "admin.source.register", input: { id: "browser-admin-source", brainId: "browser-admin-brain", version: "2", kind: "filesystem", compatibility: { min: "2" } } })).value.ok).toBe(true);
  const editedSource = await post("operation", { operation: "admin.directory", input: {} });
  expect(editedSource.value.data.sources).toMatchObject([{ id: "browser-admin-source", version: "2", compatibility: { min: "2" } }]);
  expect(await service.engine.store!.query("SELECT id, tenant_id, enabled FROM brain_source_registrations WHERE id = 'browser-admin-source'")).toMatchObject([{ id: "browser-admin-source", tenant_id: "browser-admin-tenant", enabled: true }]);
  const disabledSource = await post("operation", { operation: "sources.enable", input: { id: "browser-admin-source", enabled: false, confirmation: "sources.enable browser-admin-source", idempotencyKey: "browser-disable-source-registration" } });
  expect(disabledSource.value).toMatchObject({ ok: true, data: { result: { id: "browser-admin-source", enabled: false } } });
  expect((await post("operation", { operation: "admin.directory", input: {} })).value.data.sources).toMatchObject([{ id: "browser-admin-source", enabled: false }]);
  const enabledSource = await post("operation", { operation: "sources.enable", input: { id: "browser-admin-source", enabled: true, confirmation: "sources.enable browser-admin-source", idempotencyKey: "browser-enable-source-registration" } });
  expect(enabledSource.value).toMatchObject({ ok: true, data: { result: { id: "browser-admin-source", enabled: true } } });
  const brainMembershipTarget = "membership:b:browser-admin-brain:browser-admin-user";
  expect((await post("operation", { operation: "admin.membership.revoke", input: { userId: "browser-admin-user", brainId: "browser-admin-brain", confirmation: "admin.membership.revoke " + brainMembershipTarget, idempotencyKey: "browser-revoke-brain-membership" } })).value.data.result).toMatchObject({ userId: "browser-admin-user", brainId: "browser-admin-brain", revoked: true });
  const groupMemberTarget = "group-member:browser-admin-group:browser-admin-user";
  expect((await post("operation", { operation: "admin.group.member-remove", input: { groupId: "browser-admin-group", userId: "browser-admin-user", confirmation: "admin.group.member-remove " + groupMemberTarget, idempotencyKey: "browser-remove-group-member" } })).value.data.result).toMatchObject({ groupId: "browser-admin-group", userId: "browser-admin-user", removed: true });
  const afterRevocation = await post("operation", { operation: "admin.directory", input: {} });
  expect(afterRevocation.value.data.brainMemberships).toEqual([]);
  expect(afterRevocation.value.data.groupMembers).toEqual([]);
  const tenantOwnerTarget = "membership:t:browser-admin-user";
  expect((await post("operation", { operation: "admin.membership.revoke", input: { userId: "browser-admin-user", confirmation: "admin.membership.revoke " + tenantOwnerTarget, idempotencyKey: "browser-revoke-last-tenant-owner" } })).value.error.message).toContain("last tenant owner");
  expect((await post("operation", { operation: "admin.membership.revoke", input: { userId: "browser-admin-user", brainId: "browser-admin-brain", confirmation: "wrong target", idempotencyKey: "browser-revoke-wrong-confirmation" } })).value.error.message).toContain("confirmation");
  expect((await post("operation", { operation: "admin.oauth-client.revoke", input: { id: "browser-admin-client", confirmation: "admin.oauth-client.revoke browser-admin-client", idempotencyKey: "browser-revoke-client" } })).value.ok).toBe(true);
  expect((await post("admin/tenant/select", { tenantId: "local" })).value.data.tenant).toMatchObject({ id: "local", name: "Local" });
  const providers = service.engine.providers as typeof service.engine.providers & { generation?: { id: string; generate: () => Promise<string> }; embedding?: { model: { dimensions: number }; embed: () => Promise<number[][]> } };
  providers.generation = { id: "ui-fixture-answer", generate: async () => "OK" };
  providers.embedding = { model: { id: "ui-fixture-search", dimensions: 2 }, embed: async () => [[0.5, 0.5]] };
  expect((await post("models/test", { kind: "generation" })).value.data).toMatchObject({ kind: "generation", status: "ready" });
  expect((await post("models/test", { kind: "embedding" })).value.data).toMatchObject({ kind: "embedding", status: "ready" });
  const failedJob = await enqueueJob(service.engine.store!, { type: "ui-retry-fixture", payload: { source: "fixture" }, maxAttempts: 1 });
  await expect(runOneJob(service.engine.store!, "ui-retry-test", { "ui-retry-fixture": async () => { throw new Error("fixture failure"); } })).rejects.toThrow("fixture failure");
  expect((await post("operation", { operation: "jobs.retry", input: { id: failedJob.id, idempotencyKey: "ui-retry-click" } })).value.data).toMatchObject({ type: "ui-retry-fixture", status: "pending", payload: { source: "fixture" } });
  const rejected = await post("fathom/preview", { apiKey: "invalid-key" });
  expect(rejected.value.error).toMatchObject({ code: "fathom_api_key_rejected" });
  expect(JSON.stringify(rejected.value)).not.toContain("private rejection");
  const preview = await post("fathom/preview", { apiKey: "fixture-secret" });
  expect(preview.value.data).toEqual({ meetingsListed: 1, hasMore: false });
  const connected = await post("fathom/connect", { apiKey: "fixture-secret", initialImport: true, dailySync: false, downloadRecordings: false });
  expect(connected.value.data).toMatchObject({ connected: true, initialImportQueued: true, dailySync: { enabled: false } });
  expect(JSON.stringify(connected.value)).not.toContain("fixture-secret"); expect(savedKey).toBe("fixture-secret");
  const localChatDiscover = service.engine.operations.get("local-chat.discover")!;
  localChatDiscover.execute = async () => ({ providers: [{ provider: "codex", scanned: 1, count: 1, samples: [{ id: "fixture-session", title: "Fixture session" }], warnings: 0, failures: [] }, { provider: "claude_code", scanned: 0, count: 0, samples: [], warnings: 0, failures: [] }, { provider: "cursor", scanned: 0, count: 0, samples: [], warnings: 0, failures: [] }, { provider: "pi", scanned: 0, count: 0, samples: [], warnings: 0, failures: [] }] });
  const localSourceList = service.engine.operations.get("local-source.list")!, previousLocalSourceList = localSourceList.execute;
  const localSourceEnqueue = service.engine.operations.get("local-source.enqueue")!, previousLocalSourceEnqueue = localSourceEnqueue.execute;
  const localInputs: Array<Record<string, unknown>> = [];
  localSourceList.execute = async () => ({ sources: [
   { id: "browser-folder", kind: "folder", path: "/private/fixture/notes", canSync: true },
   { id: "browser-documents", kind: "file", format: "document", filePaths: ["/private/fixture/brief.pdf", "/private/fixture/plan.docx"], canSync: true },
   { id: "paused-source", kind: "folder", path: "/private/fixture/paused", canSync: true, enabled: false },
   { id: "older-import", kind: "file", filePaths: [], canSync: false },
  ] });
  localSourceEnqueue.execute = async (_context, input) => { localInputs.push(input as Record<string, unknown>); if ((input as { path?: string }).path?.endsWith("plan.docx")) throw new Error("fixture queue failure"); return enqueueJob(service.engine.store!, { type: "local-source-sync", tenantId: "local", payload: input, idempotencyKey: "owner-sync-local:" + String((input as { path?: string }).path) }); };
  const allSync = await post("sync", {});
  expect(allSync.value.data).toMatchObject({ queued: 4, failed: 2, skipped: 1 });
  expect(allSync.value.data.results).toEqual(expect.arrayContaining([
   expect.objectContaining({ source: "Fathom", status: "queued" }),
   expect.objectContaining({ source: "codex local sessions", status: "queued" }),
   expect.objectContaining({ source: "browser-folder (folder)", status: "queued" }),
   expect.objectContaining({ source: "browser-documents · brief.pdf", status: "queued" }),
   expect.objectContaining({ source: "browser-documents · plan.docx", status: "failed", reason: "Could not start this source sync." }),
   expect.objectContaining({ source: "paused-source", status: "skipped", reason: "Ingestion is paused for this source." }),
   expect.objectContaining({ source: "older-import", status: "failed", reason: expect.stringContaining("Choose this local source again") }),
  ]));
  expect(localInputs).toEqual(expect.arrayContaining([
   expect.objectContaining({ kind: "folder", path: "/private/fixture/notes", sourceId: "browser-folder" }),
   expect.objectContaining({ kind: "file", format: "document", path: "/private/fixture/brief.pdf", sourceId: "browser-documents" }),
   expect.objectContaining({ kind: "file", format: "document", path: "/private/fixture/plan.docx", sourceId: "browser-documents" }),
  ]));
  expect(allSync.value.data.activityRunId).toMatch(/^[a-f0-9]{32}$/u);
  const duplicateSync = await post("sync", {});
  expect(duplicateSync.value.data).toMatchObject({ activityRunId: allSync.value.data.activityRunId, resumed: true });
  const activityBeforeCancel = await post("operation", { operation: "jobs.list", input: { limit: 100 } });
  const syncJobs = activityBeforeCancel.value.data.filter((job: any) => job.payload.activityRunId === allSync.value.data.activityRunId);
  expect(syncJobs).toHaveLength(4);
  expect(syncJobs.map((job: any) => job.type)).toEqual(expect.arrayContaining(["fathom-source-sync", "local-chat-sync", "local-source-sync"]));
  expect((await post("operation", { operation: "jobs.cancel-run", input: { activityRunId: allSync.value.data.activityRunId } })).value.data).toEqual({ cancelled: 4 });
  const activityAfterCancel = await post("operation", { operation: "jobs.list", input: { limit: 100 } });
  expect(activityAfterCancel.value.data.filter((job: any) => job.payload.activityRunId === allSync.value.data.activityRunId).every((job: any) => job.status === "cancelled")).toBe(true);
  localSourceList.execute = previousLocalSourceList; localSourceEnqueue.execute = previousLocalSourceEnqueue;
  const status = await post("fathom/status", {}); expect(status.value.data).toMatchObject({ connected: true, credentialState: "connected", meetingsImported: 0 });
  expect((await post("fathom/sync", {})).value.data.status).toBe("pending");
  await post("fathom/settings", { dailySync: true, downloadRecordings: true });
  expect((await post("fathom/status", {})).value.data).toMatchObject({ schedule: { enabled: true }, downloadRecordings: true });
  const failedRecording = await enqueueJob(service.engine.store!, { type: "fathom-recording-download", payload: { recordingId: "recording-88" }, maxAttempts: 1 });
  await service.engine.store!.query("UPDATE brain_jobs SET status='failed',last_error='media unavailable' WHERE id=$1", [failedRecording.id]);
  expect((await post("fathom/status", {})).value.data.downloads.failed.count).toBe(1);
  expect((await post("operation", { operation: "jobs.retry", input: { id: failedRecording.id, idempotencyKey: "ui-fathom-recording-retry" } })).value.data).toMatchObject({ type: "fathom-recording-download", status: "pending", payload: { recordingId: "recording-88" } });
  const googleSchedule = service.engine.operations.get("google.sources.schedule")!, previousGoogleSchedule = googleSchedule.execute;
  let scheduledGoogleInput: unknown;
  googleSchedule.execute = async (_context, input) => { scheduledGoogleInput = input; return { enabled: true, intervalSeconds: 21600, nextRunAt: "2030-01-01T06:00:00.000Z" }; };
  expect((await post("operation", { operation: "google.sources.schedule", input: { id: "source-1", expectedRevision: "rev-1", intervalSeconds: 21600, enabled: true, idempotencyKey: "browser-google-schedule" } })).value.data).toMatchObject({ enabled: true, intervalSeconds: 21600 });
  expect(scheduledGoogleInput).toMatchObject({ id: "source-1", intervalSeconds: 21600, enabled: true });
  googleSchedule.execute = previousGoogleSchedule;
  const googleDisconnect = service.engine.operations.get("google.accounts.disconnect")!, previousGoogleDisconnect = googleDisconnect.execute;
  let disconnectedGoogleInput: unknown;
  googleDisconnect.execute = async (_context, input) => { disconnectedGoogleInput = input; return { disconnected: true, sourcesDisabled: 2, credentialsRemoved: true, importedContentRetained: true }; };
  expect((await post("operation", { operation: "google.accounts.disconnect", input: { accountId: "a".repeat(64), idempotencyKey: "browser-google-disconnect" } })).value.data).toMatchObject({ disconnected: true, sourcesDisabled: 2, importedContentRetained: true });
  expect(disconnectedGoogleInput).toMatchObject({ accountId: "a".repeat(64), idempotencyKey: "browser-google-disconnect" });
  googleDisconnect.execute = previousGoogleDisconnect;
  expect((await post("fathom/disconnect", {})).value.data).toMatchObject({ disconnected: true, importedContentRetained: true });
  expect(savedKey).toBe(""); expect(seenKeys).toEqual(["invalid-key", "fixture-secret", "fixture-secret"]);
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

test("owner browser previews, installs, reports, and revokes managed agent integrations", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-agents-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const configFilePath = join(root, "config.json"), agentHome = join(root, "agent-home");
 await mkdir(agentHome, { recursive: true }); await writeFile(configFilePath, JSON.stringify({ stateRoot: config.stateRoot }));
 const service = await startLocalService({ config, configFilePath, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 const ui = await startOwnerUi(service.engine, { configFilePath, agentHome });
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  expect((await post("agents", { agent: "codex", action: "status" })).response.status).toBe(401);
  const login = await post("login", { ticket }); cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  const bad = await post("agents", { agent: "shell", action: "install" }); expect(bad.value.error.code).toBe("invalid_agent_request");
  const preview = await post("agents", { agent: "codex", action: "preview", capture: false, write: false });
  expect(preview.value.data.skills.files).toHaveLength(5); expect(preview.value.data.mcp.action).toBe("create");
  const installed = await post("agents", { agent: "codex", action: "install", capture: false, write: false });
  expect(installed.value.ok).toBe(true);
  expect(installed.value.data.hooks).toMatchObject({ hooksInstalled: true, captureEnabled: false, hookTrust: "requires-review" });
  expect(installed.value.data.mcp).toMatchObject({ configurationInstalled: true, grantActive: true, scope: "read" });
  const status = await post("agents", { agent: "codex", action: "status" });
  expect(status.value.data.skills.configurationInstalled).toBe(true);
  const removed = await post("agents", { agent: "codex", action: "uninstall" });
  expect(removed.value.data.mcp).toMatchObject({ grantActive: false, removed: true });
  expect((await post("agents", { agent: "codex", action: "status" })).value.data.mcp.grantActive).toBe(false);
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

test("owner browser previews, enables, and disables a bounded Tailscale device grant", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-devices-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const hostname = "brain.example.ts.net"; let serve: Record<string, any> = {};
 const runner: TailscaleRunner = async (args) => {
  if (args[0] === "status") return JSON.stringify({ BackendState: "Running", Self: { ID: "self", DNSName: hostname + "." }, Peer: { peer: { ID: "laptop", HostName: "Laptop", Online: true } } });
  if (args.join(" ") === "serve status --json") return JSON.stringify(serve);
  if (args.at(-1) === "off") serve = {};
  else serve = { TCP: { "8443": { HTTPS: true } }, Web: { [hostname + ":8443"]: { Handlers: { "/manas": { Proxy: args.at(-1) } } } } };
  return "";
 };
 const service = await startLocalService({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false, tailscaleRunner: runner });
 const ui = await startOwnerUi(service.engine);
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  const login = await post("login", { ticket }); cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  expect((await post("operation", { operation: "devices.peers", input: {} })).value.data.peers).toEqual([{ id: "self", name: "self", online: false }, { id: "laptop", name: "Laptop", online: true }]);
  const settings = { deviceIds: ["laptop"], visibility: ["private"], write: false, publicFunnel: false, httpsPort: 8443 };
  expect((await post("operation", { operation: "devices.preview", input: settings })).value.data).toMatchObject({ conflict: false, url: "https://brain.example.ts.net:8443/manas" });
  expect((await post("operation", { operation: "devices.enable", input: settings })).value.data).toMatchObject({ running: true, owned: true, receipt: { deviceIds: ["laptop"], visibility: ["private"], write: false, publicFunnel: false } });
  expect((await post("operation", { operation: "devices.status", input: {} })).value.data.running).toBe(true);
  expect((await post("operation", { operation: "devices.disable", input: { preview: true } })).value.data).toMatchObject({ installed: true, owned: true, conflict: false });
  expect((await post("operation", { operation: "devices.disable", input: {} })).value.data).toMatchObject({ installed: false, owned: false, receipt: { phase: "disabled" } });
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); await rm(join(deviceAccessPaths(config.stateRoot).socket, ".."), { recursive: true, force: true }); }
}, 20000);

test("owner Settings previews and saves validated models to the installation config without exposing secrets", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-settings-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") }, configFilePath = join(root, "config.json");
 await writeFile(configFilePath, JSON.stringify({ configVersion: 1, auth: { oauth: { allowedOrigin: "http://127.0.0.1:8181" } }, automation: { managedWrites: true } }));
 const service = await startLocalService({ config, configFilePath, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 const ui = await startOwnerUi(service.engine, { configFilePath });
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  const login = await post("login", { ticket }); cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  const initial = await post("settings", {});
  const health = await post("doctor", {});
  expect(health.value.data.repository).toMatchObject({ valid: true, pages: { active: 0, deleted: 0 } });
  expect(health.value.data.projection).toHaveProperty("current");
  const integrity = await post("operation", { operation: "integrity.check", input: {} });
  expect(integrity.value.data).toMatchObject({ status: "checked", repository: { valid: true } });
  const cache = await post("operation", { operation: "cache.inspect", input: {} });
  expect(cache.value.data).toMatchObject({ tenantId: "local", entries: expect.any(Number) });
  expect(initial.value.data.filePath).toBe(await realpath(configFilePath));
  expect(initial.value.data.effective.archiveRoot).toBe(await realpath(join(root, "brain")));
  expect(initial.value.data.effective.stateRoot).toBe(config.stateRoot);
  expect(initial.value.data.effective.providers).toEqual({});
  const invalidBackup = await post("operation", { operation: "backup.verify", input: { backupPath: join(root, "missing-backup") } });
  expect(invalidBackup.value.error.code).not.toBe("operation_not_allowed");
  const patch = { providers: { generation: { endpoint: "http://127.0.0.1:11434/v1", model: "answer-ui", privacy: "local", apiKey: "owner-ui-private-model-key" } }, automation: { managedWrites: false } };
  const preview = await post("settings/preview", { expectedRevision: initial.value.data.revision, patch });
  expect(preview.value.data.saved.providers.generation).toMatchObject({ model: "answer-ui" });
  expect(preview.value.data.restartRequired).toBe(true);
  const saved = await post("settings/update", { expectedRevision: initial.value.data.revision, patch });
  expect(saved.value.data).toMatchObject({ savedUpdate: true, restartRequired: true });
  expect(JSON.stringify(saved.value)).not.toContain("owner-ui-private-model-key");
  const stored = JSON.parse(await (await import("node:fs/promises")).readFile(configFilePath, "utf8"));
  expect(stored.auth.oauth.allowedOrigin).toBe("http://127.0.0.1:8181");
  expect(stored.providers.generation.model).toBe("answer-ui");
  expect(stored.providers.generation.apiKey).toBe("owner-ui-private-model-key");
  expect(stored.automation.managedWrites).toBe(false);
  expect((await post("settings/update", { expectedRevision: initial.value.data.revision, patch })).value.error).toMatchObject({ code: "settings_stale" });
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

test("owner Library browser operations create, edit, move, inspect history, trash, restore, and export content", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-library-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const service = await startLocalService({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 const ui = await startOwnerUi(service.engine);
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  const login = await post("login", { ticket }); cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  let head = (await post("operation", { operation: "brain_status", input: {} })).value.data.head;
  let result = (await post("operation", { operation: "put_page", input: { path: "notes/owner-ui.md", content: "Initial note", expectedHead: head } })).value.data;
  head = result.commit;
  expect(result.path).toBe("notes/owner-ui.md");
  let page = (await post("operation", { operation: "get_page", input: { path: result.path } })).value.data;
  result = (await post("operation", { operation: "put_page", input: { path: page.path, content: "Updated note", expectedRevision: page.revision, expectedHead: head } })).value.data;
  head = result.commit;
  expect((await post("operation", { operation: "page_history", input: { path: page.path } })).value.data.history.length).toBeGreaterThan(1);
  result = (await post("operation", { operation: "move_page", input: { from: page.path, to: "inbox/owner-ui.md", expectedRevision: result.revision, expectedHead: head } })).value.data;
  head = result.commit;
  result = (await post("operation", { operation: "delete_page", input: { path: result.path, expectedRevision: result.revision, expectedHead: head } })).value.data;
  head = result.commit;
  page = result;
  result = (await post("operation", { operation: "restore_page", input: { id: page.id, path: "notes/restored-owner-ui.md", expectedRevision: page.revision, expectedHead: head } })).value.data;
  expect(result.path).toBe("notes/restored-owner-ui.md");
  expect((await post("operation", { operation: "export_brain", input: {} })).value.data.pages.some((item: { path: string }) => item.path === result.path)).toBe(true);
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);


test("owner Connections uses the native picker boundary and persistent import jobs for local folders and files", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-owner-local-sources-")), config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const folder = join(root, "folder"), eml = join(root, "meeting.eml"), exportPath = join(root, "chatgpt.json");
 await mkdir(folder); await writeFile(join(folder, "project.md"), "# Project\n\nFolder evidence."); await writeFile(eml, "From: Maya <maya@example.invalid>\nTo: Rowan <rowan@example.invalid>\nSubject: Planning\nDate: Mon, 1 Jan 2024 10:00:00 +0000\nContent-Type: text/plain; charset=utf-8\n\nMeet Tuesday to review the release."); await writeFile(exportPath, JSON.stringify({ conversations: [{ id: "consumer-chat-1", title: "Consumer export chat", current_node: "a2", mapping: { a1: { id: "a1", message: { author: { role: "user" }, content: { parts: ["Imported from export"] } } }, a2: { id: "a2", parent: "a1", message: { author: { role: "assistant" }, content: { parts: ["Saved to the canonical library"] } } } } }] }));
 const service = await startLocalService({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store"), worker: false });
 const ui = await startOwnerUi(service.engine, { pathPicker: async (kind) => kind === "folder" ? folder : eml });
 try {
  const bootstrap = ui.bootstrap(), url = new URL(bootstrap.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const post = async (path: string, input: unknown) => {
   const response = await fetch(url.origin + "/api/" + path, { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-Csrf": csrf }, body: JSON.stringify(input) });
   return { response, value: await response.json() as any };
  };
  const upload = async (path: string, provider: string, filename: string) => {
   const response = await fetch(url.origin + "/api/import-upload", { method: "POST", headers: { Origin: url.origin, "Content-Type": "application/octet-stream", Cookie: cookie, "X-Manas-Csrf": csrf, "X-Manas-Import-Provider": provider, "X-Manas-Import-Filename": filename }, body: await readFile(path) });
   return { response, value: await response.json() as any };
  };
  const login = await post("login", { ticket }); cookie = login.response.headers.get("set-cookie")!.split(";")[0]!; csrf = login.value.data.csrf;
  expect((await post("choose-path", { kind: "folder" })).value.data).toEqual({ path: folder, supported: true });
  expect((await post("choose-path", { kind: "file" })).value.data).toEqual({ path: eml, supported: true });
  const folderJob = await post("operation", { operation: "local-source.enqueue", input: { kind: "folder", path: folder, sourceId: "folder-test", idempotencyKey: "folder-run-1" } });
  const fileJob = await post("operation", { operation: "local-source.enqueue", input: { kind: "file", path: eml, format: "eml", sourceId: "email-test", idempotencyKey: "file-run-1" } });
  const exportJob = await upload(exportPath, "chatgpt", "chatgpt.json");
  expect(exportJob.response.status).toBe(200);
  const stagedPath = (await service.engine.store!.query<{ payload: any }>("SELECT payload FROM brain_jobs WHERE id=$1", [exportJob.value.data.id]))[0]!.payload.path;
  expect(stagedPath).toContain("owner-imports");
  expect((await readFile(stagedPath)).length).toBeGreaterThan(0);
  const cancelledUpload = await upload(exportPath, "chatgpt", "chatgpt.json");
  const cancelledPath = (await service.engine.store!.query<{ payload: any }>("SELECT payload FROM brain_jobs WHERE id=$1", [cancelledUpload.value.data.id]))[0]!.payload.path;
  expect((await post("operation", { operation: "jobs.cancel", input: { id: cancelledUpload.value.data.id } })).value.ok).toBe(true);
  await expect(readFile(cancelledPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(folderJob.value.data).toMatchObject({ type: "local-source-sync", status: "pending" });
  expect(fileJob.value.data).toMatchObject({ type: "local-source-sync", status: "pending" });
  expect(exportJob.value.data).toMatchObject({ type: "local-source-sync", status: "pending" });
  const owner = { scope: "admin" as const, tenantId: "local", principal: "owner-browser" };
  const first = await service.engine.operations.execute(owner, "jobs.run-one", {}) as { job: { type: string; status: string } };
  const second = await service.engine.operations.execute(owner, "jobs.run-one", {}) as { job: { type: string; status: string } };
  const third = await service.engine.operations.execute(owner, "jobs.run-one", {}) as { job: { type: string; status: string } };
  expect([first.job, second.job, third.job]).toEqual(expect.arrayContaining([expect.objectContaining({ type: "local-source-sync", status: "complete" }), expect.objectContaining({ type: "local-source-sync", status: "complete" }), expect.objectContaining({ type: "local-source-sync", status: "complete" })]));
  const pages = await service.engine.repository.listPages();
  expect(pages.some((page) => page.source?.type === "folder-test")).toBe(true);
  expect(pages.some((page) => page.source?.type === "email-test")).toBe(true);
  expect(pages.some((page) => page.source?.type === "manas-conversation" && page.source.externalId === "chatgpt:consumer-chat-1")).toBe(true);
  const localSources = await post("operation", { operation: "local-source.list", input: {} });
  const folderSource = localSources.value.data.sources.find((source: { id: string }) => source.id === "folder-test");
  expect(folderSource.enabled).toBe(true);
  const pause = await post("operation", { operation: "local-source.enable", input: { id: folderSource.id, expectedRevision: folderSource.revision, enabled: false } });
  expect(pause.value.data).toMatchObject({ id: "folder-test", enabled: false });
  expect((await post("operation", { operation: "local-source.list", input: {} })).value.data.sources.find((source: { id: string }) => source.id === "folder-test").enabled).toBe(false);
  const resume = await post("operation", { operation: "local-source.enable", input: { id: folderSource.id, expectedRevision: pause.value.data.revision, enabled: true } });
  expect(resume.value.data).toMatchObject({ id: "folder-test", enabled: true });
  const searchStatus = await post("status", {});
  expect(searchStatus.value.data.search).toMatchObject({ embeddingModel: null, embeddingCoverage: { totalChunks: expect.any(Number), coveredChunks: 0 } });
  expect(searchStatus.value.data.recentAdditions).toEqual(expect.arrayContaining([expect.objectContaining({ sourceType: "manas-conversation", addedAt: expect.any(String) })]));
  expect((await post("operation", { operation: "projection.rebuild", input: {} })).value.error.code).toBe("operation_not_allowed");
  const searchKey = "search-maintenance-click";
  const searchJob = await post("operation", { operation: "projection.rebuild.enqueue", input: { idempotencyKey: searchKey } });
  expect(searchJob.value.data).toMatchObject({ queued: true, sourceCommit: expect.any(String) });
  expect((await post("operation", { operation: "projection.rebuild.enqueue", input: { idempotencyKey: searchKey } })).value.data.jobId).toBe(searchJob.value.data.jobId);
  expect((await post("operation", { operation: "projection.embed.enqueue", input: { idempotencyKey: "embedding-click" } })).value.error.code).toBe("local_model_not_configured");
  expect((await post("operation", { operation: "brain.backfill", input: {} })).value.error.code).toBe("labeling_model_not_configured");
  await expect(readFile(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
 } finally { await ui.close(); await service.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);


test("owner UI exposes accessible landmarks and minimum-size checkbox targets", async () => {
 const [html, css] = await Promise.all([
  readFile(join(process.cwd(), "src", "owner-ui", "index.html"), "utf8"),
  readFile(join(process.cwd(), "src", "owner-ui", "app.css"), "utf8"),
 ]);
 expect(html).toContain('<html lang="en">');
 expect(html).toContain('<a class="skip" href="#main">Skip to content</a>');
 expect(html).toContain('<nav aria-label="Workspace">');
 expect(html).toContain('<main id="main" tabindex="-1">');
 expect(html).toContain('role="status" aria-live="polite" aria-atomic="true"');
 expect(html).toContain('<dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-description">');
 expect(css).toContain(':focus-visible{outline:3px solid');
 expect(css).toContain('input[type=checkbox]{width:24px;min-height:24px;');
 expect(css).toContain('fieldset input[type=checkbox]{flex:0 0 24px}');
 expect(css).toContain('@media(prefers-reduced-motion:reduce)');
});
