import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const storeModule = ["..", "src", "brain", "store"].join(String.fromCharCode(47));
const connectorsModule = ["..", "src", "brain", "connectors"].join(String.fromCharCode(47));
const { openPgliteBrainStore } = await import(storeModule);
const { chatSourceStatus, connectChatSource, disconnectChatSource, selectChatWorkspace, syncChatSource } = await import(connectorsModule);

test("owner chat connector status returns progress and sanitized unresolved failure summaries", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-connectors-"));
 try {
  const profile = join(root, "chatgpt"); await mkdir(profile, { recursive: true });
  await writeFile(join(profile, "DevToolsActivePort"), "1\n/devtools/browser/test\n");
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,health) VALUES('connection-1','local','brain-1','chatgpt',$1,'owner@example.test','connected')", [profile]);
  await store.query("INSERT INTO brain_chat_failures(id,tenant_id,brain_id,connection_id,source_id,error_code,retryable,metadata) VALUES('failure-1','local','brain-1','connection-1','thread-1','conversation_too_large',false,$1::jsonb)", [JSON.stringify({ title: "Private title", url: "https://chatgpt.com/c/thread-1" })]);
  await store.query("INSERT INTO brain_chat_sync_runs(id,tenant_id,brain_id,connection_id,mode,status,listed,imported,skipped,last_error) VALUES('run-1','local','brain-1','connection-1','incremental','partial',8,4,3,'schema_changed')");
  const result = await chatSourceStatus({ store, stateRoot: root }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, {});
  expect(result.providerSupport).toMatchObject({ chatgpt: "supported", claude: "candidate_not_live_verified", grok: "not_implemented", cursor: "not_implemented" });
  expect(result.connections[0]).toMatchObject({ latest_run_status: "partial", latest_run_listed: 8, latest_run_imported: 4, latest_run_skipped: 3, unresolved_failures: 1 });
  expect(result.connections[0]?.unresolved_failure_items).toEqual([{ title: "Private title", errorCode: "conversation_too_large", retryable: false, nextAttemptAt: null }]);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("status reports a closed managed browser without waiting for the CDP startup timeout", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-closed-browser-"));
 try {
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,health) VALUES('closed-browser','local','brain-1','chatgpt',$1,'owner@example.test','connected')", [join(root, "profile")]);
  const result = await chatSourceStatus({ store, stateRoot: root }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "chatgpt" });
  expect(result.connections[0]).toMatchObject({ browserReady: false, health: "connected" });
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("disconnect removes only the canonical provider profile, never a database supplied path", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-disconnect-path-"));
 try {
  const untrustedProfile = join(root, "outside-managed-profile"), marker = join(untrustedProfile, "keep.txt");
  await mkdir(untrustedProfile, { recursive: true }); await writeFile(marker, "retain");
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,health) VALUES('unsafe-path','local','brain-1','chatgpt',$1,'owner@example.test','connected')", [untrustedProfile]);
  const result = await disconnectChatSource({ store, stateRoot: root }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "chatgpt" });
  expect(result).toMatchObject({ disconnected: true, importedConversationsRetained: true });
  expect(await Bun.file(marker).text()).toBe("retain");
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("unsupported web providers do not create an unverifiable browser connection", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-connect-"));
 try {
  const result = await connectChatSource({ store, stateRoot: root }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "grok" });
  expect(result).toEqual({ provider: "grok", status: "reader_not_implemented" });
  expect(await store.query("SELECT id FROM brain_chat_connections")).toEqual([]);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("connect reports a missing Chrome installation with a private profile and resumable operation id", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-no-chrome-"));
 try {
  const result = await connectChatSource({ store, stateRoot: root, findChrome: async () => undefined }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "chatgpt" });
  expect(result).toMatchObject({ provider: "chatgpt", status: "chrome_missing", operationId: expect.any(String) });
  const rows = await store.query("SELECT health,operation_id,profile_path FROM brain_chat_connections WHERE tenant_id='local' AND brain_id='brain-1' AND provider='chatgpt'") as Array<{ health: string; operation_id: string | null; profile_path: string }>;
  expect(rows).toMatchObject([{ health: "chrome_missing", operation_id: (result as { operationId: string }).operationId }]);
  expect((await stat(rows[0]!.profile_path)).mode & 0o777).toBe(0o700);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("connect reuses an already-running dedicated profile without launching a second Chrome process", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-profile-contention-")); let launches = 0;
 try {
  const result = await connectChatSource({
   store, stateRoot: root, findChrome: async () => "Chrome",
   profileIsRunning: async (profile: string) => { expect(profile).toBe(join(root, "chat-connectors", "chatgpt")); return true; },
   launchChrome: () => { launches++; throw new Error("a second Chrome process must not start"); },
  }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "chatgpt" });
  expect(result).toMatchObject({ provider: "chatgpt", status: "awaiting_sign_in", alreadyOpen: true, operationId: expect.any(String) });
  expect(launches).toBe(0);
  const rows = await store.query("SELECT health,operation_id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id='brain-1' AND provider='chatgpt'") as Array<{ health: string; operation_id: string }>;
  expect(rows).toEqual([{ health: "awaiting_sign_in", operation_id: result.operationId }]);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});


test("a sign-in browser exit updates only its still-pending connection operation", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-browser-exit-"));
 try {
  const result = await connectChatSource({
   store, stateRoot: root, findChrome: async () => "/installed/Google Chrome",
   launchChrome: () => ({ exited: Promise.resolve(1), exitCode: 1, kill() {} }) as unknown as Bun.Subprocess,
  }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "chatgpt" });
  await Bun.sleep(0);
  const rows = await store.query("SELECT health,operation_id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id='brain-1' AND provider='chatgpt'") as Array<{ health: string; operation_id: string }>;
  expect(result).toMatchObject({ status: "awaiting_sign_in", operationId: expect.any(String) });
  expect(rows).toEqual([{ health: "browser_unavailable", operation_id: result.operationId }]);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("candidate preview probes pagination and full transcripts without returning message text", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-preview-"));
 try {
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,health) VALUES('connection-preview','local','brain-1','chatgpt',$1,'owner@example.test','connected')", [join(root, "chatgpt")]);
  const thread = (id: string, archived: boolean) => ({ id, title: "A sanitized title", archived, url: `https://chatgpt.com/c/${id}` });
  const listCalls: Array<{ cursor?: string; archived?: boolean }> = [];
  const reader = {
   provider: "chatgpt", version: "fixture-v1", liveAcceptanceVerified: false,
   async verifyAccount() { return { account: "owner@example.test", workspaces: [] }; },
   async list(_command: unknown, _target: unknown, cursor?: string, _signal?: unknown, archived = false) {
    listCalls.push({ cursor, archived });
    if (archived) return { items: [thread("archived-1", true)], complete: true };
    if (cursor === "28") return { items: [thread("active-2", false)], complete: true };
    return { items: [thread("active-1", false)], nextCursor: "28", complete: false };
   },
   async getConversation(_command: unknown, _target: unknown, item: { id: string; title: string; url: string }) {
    return { provider: "chatgpt", sourceId: item.id, sourcePath: item.url, title: item.title, messages: [{ role: "user", text: "PRIVATE MESSAGE BODY" }, { role: "assistant", text: "PRIVATE RESPONSE BODY" }], redactions: 1, fingerprint: "fixture" };
   },
  };
  const result = await syncChatSource({
   store, stateRoot: root, readerFor: () => reader as never,
   inspectBrowser: async (_profile: string, _provider: string, action: (command: (method: string) => Promise<Record<string, unknown>>, target: { targetId: string; type: string; url: string; title: string }) => Promise<unknown>) => action(async () => ({}), { targetId: "tab", type: "page", url: "https://chatgpt.com/", title: "ChatGPT" }),
  }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "chatgpt", dryRun: true, limit: 1 }) as Record<string, unknown>;
  expect(result).toMatchObject({ preview: true, liveAcceptanceVerified: false, listedInFirstPage: 1, archivedInFirstPage: 1, paginationCheck: { tested: true, nextPageItems: 1, nextPageComplete: true, hasFurtherPage: false } });
  expect(result.sample).toMatchObject([{ id: "active-1", transcriptComplete: true, messageCount: 2, redactions: 1 }]);
  expect(result.archivedSample).toMatchObject([{ id: "archived-1", archived: true, transcriptComplete: true }]);
  expect(JSON.stringify(result)).not.toContain("PRIVATE MESSAGE BODY");
  expect(JSON.stringify(result)).not.toContain("PRIVATE RESPONSE BODY");
  expect(listCalls).toHaveLength(3);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("reconnect restores the bound account and rejects an unexpected account", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-reconnect-"));
 try {
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,health) VALUES('connection-reconnect','local','brain-1','chatgpt',$1,'owner@example.test','auth_required')", [join(root, "chatgpt")]);
  let signedInAccount = "owner@example.test";
  const reader = { async verifyAccount() { return { account: signedInAccount, workspaces: [] }; } };
  const inspectBrowser = async (_profile: string, _provider: string, action: (command: (method: string) => Promise<Record<string, unknown>>, target: { targetId: string; type: string; url: string; title: string }) => Promise<unknown>) => action(async () => ({}), { targetId: "tab", type: "page", url: "https://chatgpt.com/", title: "ChatGPT" });
  const context = { scope: "admin" as const, tenantId: "local", brainId: "brain-1", principal: "owner" };
  const dependencies = { store, stateRoot: root, inspectBrowser, readerFor: () => reader as never };
  const recovered = await chatSourceStatus(dependencies, context, { provider: "chatgpt" });
  expect(recovered.connections[0]).toMatchObject({ account_label: "owner@example.test", health: "connected" });
  signedInAccount = "unexpected@example.test";
  const mismatch = await chatSourceStatus(dependencies, context, { provider: "chatgpt" });
  expect(mismatch.connections[0]).toMatchObject({ account_label: "owner@example.test", health: "account_mismatch" });
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("Claude preview refuses a workspace that no longer belongs to the bound account", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-workspace-"));
 try {
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,workspace_id,workspace_label,health) VALUES('connection-workspace','local','brain-1','claude',$1,'owner@example.test','old-org','Old workspace','connected')", [join(root, "claude")]);
  const reader = { provider: "claude", version: "fixture-v1", liveAcceptanceVerified: false, async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "new-org", label: "New workspace" }] }; } };
  const inspectBrowser = async (_profile: string, _provider: string, action: (command: (method: string) => Promise<Record<string, unknown>>, target: { targetId: string; type: string; url: string; title: string }) => Promise<unknown>) => action(async () => ({}), { targetId: "tab", type: "page", url: "https://claude.ai/", title: "Claude" });
  await expect(syncChatSource({ store, stateRoot: root, inspectBrowser, readerFor: () => reader as never }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "claude", dryRun: true })).rejects.toMatchObject({ code: "workspace_mismatch" });
  const rows = await store.query("SELECT health FROM brain_chat_connections WHERE tenant_id='local' AND brain_id='brain-1' AND provider='claude'") as Array<{ health: string }>;
  expect(rows[0]?.health).toBe("workspace_mismatch");
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("changing Claude workspace cancels old-scope work and resets its durable cursor", async () => {
 const store = await openPgliteBrainStore(), root = await mkdtemp(join(tmpdir(), "manas-chat-workspace-change-"));
 try {
  const profile = join(root, "claude");
  await store.query("INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,account_label,workspace_id,workspace_label,health,backfill_cursor,backfill_total) VALUES('connection-switch','local','brain-1','claude',$1,'owner@example.test','old-org','Old workspace','connected',$2::jsonb,40)", [profile, JSON.stringify({ phase: "active", page: "old-org:cursor-20" })]);
  await store.query("INSERT INTO brain_chat_sync_runs(id,tenant_id,brain_id,connection_id,mode,status,cursor) VALUES('run-old-workspace','local','brain-1','connection-switch','incremental','running',$1::jsonb)", [JSON.stringify({ phase: "active", page: "old-org:cursor-20" })]);
  await store.query("INSERT INTO brain_jobs(id,tenant_id,type,payload,status,worker_id,lease_expires_at) VALUES('job-old-workspace','local','chat-source-sync',$1::jsonb,'running','worker-1',now()+interval '1 minute')", [JSON.stringify({ brainId: "brain-1", connectionId: "connection-switch", provider: "claude", runId: "run-old-workspace", cursor: { phase: "active", page: "old-org:cursor-20" } })]);
  await store.query("INSERT INTO brain_chat_schedules(tenant_id,brain_id,connection_id,enabled,next_run_at) VALUES('local','brain-1','connection-switch',true,now()+interval '1 day')");
  await store.query("INSERT INTO brain_job_schedules(id,tenant_id,type,payload,interval_seconds,next_run_at,enabled) VALUES('chat-schedule:brain-1:connection-switch','local','chat-source-sync',$1::jsonb,86400,now()+interval '1 day',true)", [JSON.stringify({ brainId: "brain-1", connectionId: "connection-switch", provider: "claude", scheduled: true, cursor: { phase: "active", page: "old-org:cursor-20" }, limit: 100 })]);
  const reader = { async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "old-org", label: "Old workspace" }, { id: "new-org", label: "New workspace" }] }; } };
  const inspectBrowser = async (_profile: string, _provider: string, action: (command: (method: string) => Promise<Record<string, unknown>>, target: { targetId: string; type: string; url: string; title: string }) => Promise<unknown>) => action(async () => ({}), { targetId: "tab", type: "page", url: "https://claude.ai/", title: "Claude" });
  const result = await selectChatWorkspace({ store, stateRoot: root, inspectBrowser, readerFor: () => reader as never }, { scope: "admin", tenantId: "local", brainId: "brain-1", principal: "owner" }, { provider: "claude", workspaceId: "new-org" });
  expect(result).toMatchObject({ workspace: "New workspace", connected: true });
  const connection = await store.query("SELECT workspace_id,backfill_cursor,backfill_total FROM brain_chat_connections WHERE id='connection-switch'") as Array<{ workspace_id: string; backfill_cursor: unknown; backfill_total: number | null }>;
  expect(connection).toEqual([{ workspace_id: "new-org", backfill_cursor: null, backfill_total: null }]);
  const run = await store.query("SELECT status,last_error FROM brain_chat_sync_runs WHERE id='run-old-workspace'") as Array<{ status: string; last_error: string }>;
  expect(run).toEqual([{ status: "cancelled", last_error: "workspace_changed" }]);
  const job = await store.query("SELECT status,worker_id,lease_expires_at FROM brain_jobs WHERE id='job-old-workspace'") as Array<{ status: string; worker_id: string | null; lease_expires_at: string | null }>;
  expect(job[0]).toMatchObject({ status: "cancelled", worker_id: null, lease_expires_at: null });
  const schedule = await store.query("SELECT payload FROM brain_job_schedules WHERE id='chat-schedule:brain-1:connection-switch'") as Array<{ payload: { cursor: { page: string } } }>;
  expect(schedule[0]?.payload.cursor.page).toBe("new-org:");
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
