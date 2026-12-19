import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrainStore } from "./store";
import type { OperationContext } from "./operation-registry";
import { chromeProfileIsRunning, installedChromePath, listChromePages, withChromeCdp, type CdpCommand, type TargetInfo } from "./chrome-cdp";
import { candidateReader, CHAT_PROVIDERS, ChatReaderError, type ChatProvider, type ChatReader, type ChatThread } from "./chat-provider-adapters";
import { enqueueChatSourceSync } from "./chat-source-jobs";

const allowed = new Set<string>(CHAT_PROVIDERS);
const providerOrigins: Record<ChatProvider, string> = { chatgpt: "https://chatgpt.com", claude: "https://claude.ai", grok: "https://grok.com", cursor: "https://cursor.com" };
function provider(value: unknown): ChatProvider {
 if (typeof value !== "string" || !allowed.has(value)) throw new Error("provider must be chatgpt, claude, grok, or cursor");
 return value as ChatProvider;
}
function owner(context: OperationContext) {
 if (context.scope !== "admin" || context.allowedAccessLabels !== undefined || context.tenantId && context.tenantId !== "local") throw Object.assign(new Error("unrestricted local owner access is required"), { code: "owner_access_required" });
}
function stateDirectory(stateRoot: string, p: ChatProvider) { return join(stateRoot, "chat-connectors", p); }
type BrowserInspector = <T>(profile: string, p: ChatProvider, action: (command: CdpCommand, target: TargetInfo | undefined) => Promise<T>) => Promise<T>;
export type ConnectorDependencies = { store: BrainStore; stateRoot: string; findChrome?: typeof installedChromePath; launchChrome?: (chromePath: string, args: string[]) => Bun.Subprocess; profileIsRunning?: typeof chromeProfileIsRunning; inspectBrowser?: BrowserInspector; readerFor?: (p: ChatProvider) => ChatReader | undefined };
const ownedChrome = new Map<string, Bun.Subprocess>();

type ConnectionRow = { id: string; provider: ChatProvider; profile_path: string; account_label: string | null; workspace_id: string | null; workspace_label: string | null; health: string; backfill_cursor: unknown; backfill_total: number | null; last_success_at: string | null; operation_id: string | null; };
function key(brainId: string, p: ChatProvider) { return `${brainId}:${p}`; }
function upsertHealth(store: BrainStore, brainId: string, id: string, health: string, account?: string, workspace?: { id: string; label: string }) {
 return store.query("UPDATE brain_chat_connections SET health=$3,account_label=COALESCE($4,account_label),workspace_id=COALESCE($5,workspace_id),workspace_label=COALESCE($6,workspace_label),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND id=$2", [brainId, id, health, account ?? null, workspace?.id ?? null, workspace?.label ?? null]);
}
async function inspectBrowser<T>(profile: string, p: ChatProvider, action: (command: CdpCommand, target: TargetInfo | undefined) => Promise<T>): Promise<T> {
 if (!(await chromeProfileIsRunning(profile))) throw Object.assign(new Error("the managed Chrome profile is not running"), { code: "chrome_unavailable", retryable: true });
 return withChromeCdp(profile, async (command) => {
  const pages = await listChromePages(command);
  const target = pages.find((page) => { try { return new URL(page.url).origin === providerOrigins[p]; } catch { return false; } });
  return action(command, target);
 });
}

const connecting = new Map<string, Promise<Record<string, unknown>>>();
export function connectChatSource(dependencies: ConnectorDependencies, context: OperationContext, input: { provider: unknown }): Promise<Record<string, unknown>> {
 owner(context); const p = provider(input.provider), brainId = context.brainId ?? "local", ownedKey = key(brainId, p);
 const active = connecting.get(ownedKey); if (active) return active;
 const attempt = connectChatSourceOnce(dependencies, context, p);
 connecting.set(ownedKey, attempt);
 return attempt.finally(() => { if (connecting.get(ownedKey) === attempt) connecting.delete(ownedKey); });
}
async function connectChatSourceOnce(dependencies: ConnectorDependencies, context: OperationContext, p: ChatProvider): Promise<Record<string, unknown>> {
 owner(context); const brainId = context.brainId ?? "local", ownedKey = key(brainId, p), profile = stateDirectory(dependencies.stateRoot, p);
 if (!candidateReader(p)) return { provider: p, status: "reader_not_implemented" };
 const previous = await dependencies.store.query<{ id: string; operation_id: string | null; health: string }>("SELECT id,operation_id,health FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND provider=$2", [brainId, p]);
 if (ownedChrome.has(ownedKey)) return { operationId: previous[0]?.operation_id ?? null, provider: p, status: previous[0]?.health ?? "awaiting_sign_in", alreadyOpen: true };
 const browserAlreadyOpen = await (dependencies.profileIsRunning ?? chromeProfileIsRunning)(profile);
 if (previous[0] && browserAlreadyOpen) return { operationId: previous[0].operation_id, provider: p, status: previous[0].health, alreadyOpen: true };
 const chrome = await (dependencies.findChrome ?? installedChromePath)(), operationId = randomBytes(18).toString("base64url");
 await mkdir(profile, { recursive: true, mode: 0o700 }); await chmod(profile, 0o700);
 const id = previous[0]?.id ?? randomBytes(18).toString("base64url");
 const startHealth = chrome || browserAlreadyOpen ? "awaiting_sign_in" : "chrome_missing";
 await dependencies.store.query(`INSERT INTO brain_chat_connections(id,tenant_id,brain_id,provider,profile_path,health,operation_id)
 VALUES($1,'local',$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,brain_id,provider) DO UPDATE SET profile_path=EXCLUDED.profile_path,health=EXCLUDED.health,operation_id=EXCLUDED.operation_id,updated_at=now()`,
 [id, brainId, p, profile, startHealth, operationId]);
 if (browserAlreadyOpen) return { operationId, provider: p, status: startHealth, alreadyOpen: true };
 if (!chrome) return { operationId, provider: p, status: "chrome_missing" };
 try {
  const args = [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", providerHome(p)];
  const proc = (dependencies.launchChrome ?? ((path, argv) => Bun.spawn([path, ...argv], { stdout: "ignore", stderr: "ignore", stdin: "ignore" })))(chrome, args);
  ownedChrome.set(ownedKey, proc);
  void proc.exited.then(() => {
   if (ownedChrome.get(ownedKey) === proc) ownedChrome.delete(ownedKey);
   void dependencies.store.query("UPDATE brain_chat_connections SET health='browser_unavailable',updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND provider=$2 AND health='awaiting_sign_in' AND operation_id=$3", [brainId, p, operationId]).catch(() => {});
  });
 } catch {
  await upsertHealth(dependencies.store, brainId, id, "chrome_missing");
  return { operationId, provider: p, status: "chrome_missing" };
 }
 return { operationId, provider: p, status: "awaiting_sign_in" };
}
function providerHome(p: ChatProvider) { return ({ chatgpt: "https://chatgpt.com/", claude: "https://claude.ai/", grok: "https://grok.com/", cursor: "https://cursor.com/agents" })[p]; }

export async function chatSourceStatus(dependencies: ConnectorDependencies, context: OperationContext, input: { provider?: unknown }) {
 owner(context); const p = input.provider === undefined ? undefined : provider(input.provider), brainId = context.brainId ?? "local";
 const rows = await dependencies.store.query<ConnectionRow & Record<string, unknown>>(`SELECT c.id,c.provider,c.profile_path,c.account_label,c.workspace_id,c.workspace_label,c.health,c.backfill_cursor,c.backfill_total,c.last_success_at,c.operation_id,s.enabled AS scheduled,
 s.next_run_at,(SELECT count(*) FROM brain_chat_failures f WHERE f.tenant_id=c.tenant_id AND f.brain_id=c.brain_id AND f.connection_id=c.id AND f.resolved_at IS NULL) AS unresolved_failures,
 (SELECT COALESCE(json_agg(json_build_object('title',f.metadata->>'title','errorCode',f.error_code,'retryable',f.retryable,'nextAttemptAt',f.next_attempt_at) ORDER BY f.created_at DESC),'[]'::json) FROM (SELECT metadata,error_code,retryable,next_attempt_at,created_at FROM brain_chat_failures WHERE tenant_id=c.tenant_id AND brain_id=c.brain_id AND connection_id=c.id AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 20) f) AS unresolved_failure_items,
 r.status AS latest_run_status,r.listed AS latest_run_listed,r.imported AS latest_run_imported,r.skipped AS latest_run_skipped,r.last_error AS latest_run_error,r.started_at AS latest_run_started_at,r.completed_at AS latest_run_completed_at
 FROM brain_chat_connections c LEFT JOIN brain_chat_schedules s ON s.tenant_id=c.tenant_id AND s.brain_id=c.brain_id AND s.connection_id=c.id
 LEFT JOIN LATERAL (SELECT status,listed,imported,skipped,last_error,started_at,completed_at FROM brain_chat_sync_runs WHERE tenant_id=c.tenant_id AND brain_id=c.brain_id AND connection_id=c.id ORDER BY started_at DESC LIMIT 1) r ON true
 WHERE c.tenant_id='local' AND c.brain_id=$1 AND ($2::text IS NULL OR c.provider=$2) ORDER BY c.provider`, [brainId, p ?? null]);
 const connections = await Promise.all(rows.map(async (row) => {
  let browserReady = false, providerTabOpen = false, availableWorkspaces: Array<{ id: string; label: string }> = [];
  const reader = (dependencies.readerFor ?? candidateReader)(row.provider);
  try {
   await (dependencies.inspectBrowser ?? inspectBrowser)(stateDirectory(dependencies.stateRoot, row.provider), row.provider, async (command, target) => {
    browserReady = true; providerTabOpen = Boolean(target);
    if (!target || !reader) return;
    const verification = await reader.verifyAccount(command, target);
    if (row.account_label && row.account_label.toLowerCase() !== verification.account.toLowerCase()) await upsertHealth(dependencies.store, brainId, row.id, "account_mismatch");
    else if (row.workspace_id && !verification.workspaces.some((workspace) => workspace.id === row.workspace_id)) await upsertHealth(dependencies.store, brainId, row.id, "workspace_mismatch", verification.account);
    else if (row.provider === "claude" && !row.workspace_id && verification.workspaces.length > 1) {
     availableWorkspaces = verification.workspaces; await upsertHealth(dependencies.store, brainId, row.id, "workspace_selection_required", verification.account);
    } else {
     const workspace = row.workspace_id ? verification.workspaces.find((item) => item.id === row.workspace_id) : verification.workspaces.length === 1 ? verification.workspaces[0] : undefined;
     const health = row.provider === "claude" && !workspace ? "workspace_selection_required" : "connected";
     if (health === "workspace_selection_required") availableWorkspaces = verification.workspaces;
     await upsertHealth(dependencies.store, brainId, row.id, health, verification.account, workspace);
    }
   });
  } catch (error) {
   const readerError = error instanceof ChatReaderError ? error.code : undefined;
   if (readerError === "auth_required" || readerError === "challenge" || readerError === "account_unverified" || readerError === "schema_changed" || readerError === "provider_unavailable" || readerError === "rate_limited") await upsertHealth(dependencies.store, brainId, row.id, readerError);
  }
  const { profile_path: _profilePath, ...safe } = row;
  const latest = await dependencies.store.query<{ health: string; account_label: string | null; workspace_id: string | null; workspace_label: string | null }>("SELECT health,account_label,workspace_id,workspace_label FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND id=$2", [brainId, row.id]);
  return { ...safe, ...latest[0], browserReady, providerTabOpen, availableWorkspaces, readerSupport: reader?.liveAcceptanceVerified ? "supported" : reader ? "candidate_not_live_verified" : "not_implemented" };
 }));
 const providerSupport = Object.fromEntries(CHAT_PROVIDERS.map((item) => {
  const reader = candidateReader(item);
  return [item, reader?.liveAcceptanceVerified ? "supported" : reader ? "candidate_not_live_verified" : "not_implemented"];
 }));
 return { connections, providerSupport };
}

export async function selectChatWorkspace(dependencies: ConnectorDependencies, context: OperationContext, input: { provider: unknown; workspaceId: string }) {
 owner(context); const p = provider(input.provider), brainId = context.brainId ?? "local";
 if (p !== "claude") throw new Error("this provider does not use selectable workspaces");
 const rows = await dependencies.store.query<ConnectionRow>("SELECT id,provider,profile_path,account_label,workspace_id,workspace_label,health,backfill_cursor,backfill_total,last_success_at,operation_id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND provider=$2", [brainId, p]);
 const connection = rows[0]; if (!connection) throw new Error(`connect ${p} before selecting a workspace`);
 const reader = (dependencies.readerFor ?? candidateReader)(p); if (!reader) throw new Error("provider reader is unavailable");
 return (dependencies.inspectBrowser ?? inspectBrowser)(stateDirectory(dependencies.stateRoot, p), p, async (command, target) => {
  if (!target) throw new Error("open the provider tab and sign in before selecting a workspace");
  const verified = await reader.verifyAccount(command, target);
  if (connection.account_label && connection.account_label.toLowerCase() !== verified.account.toLowerCase()) { await upsertHealth(dependencies.store, brainId, connection.id, "account_mismatch"); throw Object.assign(new Error("the signed-in account changed; reconnect to bind this account"), { code: "account_mismatch" }); }
  const workspace = verified.workspaces.find((item) => item.id === input.workspaceId); if (!workspace) throw new Error("select a workspace returned by the current signed-in account");
  const changed = connection.workspace_id !== workspace.id;
  await dependencies.store.transaction(async (transaction) => {
   await transaction.query("UPDATE brain_chat_connections SET health='connected',account_label=$3,workspace_id=$4,workspace_label=$5,backfill_cursor=CASE WHEN workspace_id IS DISTINCT FROM $4 THEN NULL ELSE backfill_cursor END,backfill_total=CASE WHEN workspace_id IS DISTINCT FROM $4 THEN NULL ELSE backfill_total END,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND id=$2", [brainId, connection.id, verified.account, workspace.id, workspace.label]);
   if (!changed) return;
   await transaction.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE tenant_id='local' AND type='chat-source-sync' AND payload->>'brainId'=$1 AND payload->>'connectionId'=$2 AND status IN ('pending','running')", [brainId, connection.id]);
   await transaction.query("UPDATE brain_chat_sync_runs SET status='cancelled',completed_at=COALESCE(completed_at,now()),last_error='workspace_changed' WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND status IN ('queued','running','retrying')", [brainId, connection.id]);
   const schedules = await transaction.query<{ payload: unknown }>("SELECT payload FROM brain_job_schedules WHERE tenant_id='local' AND id=$1 AND type='chat-source-sync' AND enabled=true", ["chat-schedule:" + brainId + ":" + connection.id]);
   if (schedules[0]) {
    const saved = typeof schedules[0].payload === "string" ? JSON.parse(schedules[0].payload) as Record<string, unknown> : schedules[0].payload as Record<string, unknown>;
    const cursor = { phase: "active", page: workspace.id + ":" };
    await transaction.query("UPDATE brain_job_schedules SET payload=$2::jsonb,updated_at=now() WHERE tenant_id='local' AND id=$1 AND type='chat-source-sync' AND enabled=true", ["chat-schedule:" + brainId + ":" + connection.id, JSON.stringify({ ...saved, cursor })]);
   }
  });
  return { provider: p, account: verified.account, workspace: workspace.label, connected: true };
 });
}

export async function disconnectChatSource(dependencies: ConnectorDependencies, context: OperationContext, input: { provider: unknown }) {
 owner(context); const p = provider(input.provider), brainId = context.brainId ?? "local", rows = await dependencies.store.query<{ id: string }>("SELECT id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND provider=$2", [brainId, p]);
 if (!rows.length) return { provider: p, disconnected: false };
 const ownedKey = key(brainId, p), profile = stateDirectory(dependencies.stateRoot, p), proc = ownedChrome.get(ownedKey);
 if (proc) { proc.kill(); await proc.exited; ownedChrome.delete(ownedKey); }
 else {
  const browserRunning = await (dependencies.profileIsRunning ?? chromeProfileIsRunning)(profile);
  const closed = !browserRunning || await (dependencies.inspectBrowser ?? inspectBrowser)(profile, p, async (command) => { await command("Browser.close"); return true; }).catch(() => false);
  if (browserRunning && !closed) throw Object.assign(new Error("the managed Chrome profile is still in use; close its browser window and retry disconnect"), { code: "profile_in_use", retryable: true });
 }
 await dependencies.store.transaction(async (transaction) => {
  await transaction.query("UPDATE brain_chat_schedules SET enabled=false,next_run_at=NULL,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2", [brainId, rows[0]!.id]);
  await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE tenant_id='local' AND type='chat-source-sync' AND payload->>'brainId'=$1 AND payload->>'connectionId'=$2", [brainId, rows[0]!.id]);
  await transaction.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE tenant_id='local' AND type='chat-source-sync' AND payload->>'brainId'=$1 AND payload->>'connectionId'=$2 AND status IN ('pending','running')", [brainId, rows[0]!.id]);
 });
 await dependencies.store.query("UPDATE brain_chat_connections SET health='disconnected',operation_id=NULL,updated_at=now() WHERE tenant_id='local' AND brain_id=$2 AND id=$1", [rows[0]!.id, brainId]);
 await rm(profile, { recursive: true, force: true });
 return { provider: p, disconnected: true, importedConversationsRetained: true };
}
export async function scheduleChatSource(dependencies: ConnectorDependencies, context: OperationContext, input: { provider: unknown; enabled: boolean }) {
 owner(context); const p = provider(input.provider), brainId = context.brainId ?? "local";
 if (typeof input.enabled !== "boolean") throw new Error("enabled must be boolean");
 const connections = await dependencies.store.query<ConnectionRow>("SELECT id,provider,profile_path,account_label,workspace_id,workspace_label,health,backfill_cursor,backfill_total,last_success_at,operation_id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND provider=$2", [brainId, p]);
 const connection = connections[0];
 if (!connection) { if (input.enabled) throw new Error("connect the provider before scheduling sync"); return { provider: p, enabled: false }; }
 const scheduleId = "chat-schedule:" + brainId + ":" + connection.id;
 if (input.enabled) {
  const reader = (dependencies.readerFor ?? candidateReader)(p);
  if (!reader || !reader.liveAcceptanceVerified) throw Object.assign(new Error(`${p} daily sync is unavailable until its signed-in reader passes live acceptance`), { code: "reader_not_verified", retryable: false, suggestedFix: `Verify the ${p} web history reader before enabling its schedule.` });
  if (connection.health !== "connected" || !connection.account_label || p === "claude" && !connection.workspace_id) throw Object.assign(new Error("verify the signed-in account and selected workspace before scheduling"), { code: "connection_not_ready" });
  const nextRunAt = new Date(Date.now() + 86400_000).toISOString();
  let cursor: { phase: "active" | "archived"; page?: string; offset?: number } = { phase: "active", ...(p === "claude" && connection.workspace_id ? { page: connection.workspace_id + ":" } : {}) };
  if (connection.backfill_cursor) {
   try {
    const saved = (typeof connection.backfill_cursor === "string" ? JSON.parse(connection.backfill_cursor) : connection.backfill_cursor) as typeof cursor;
    if (saved && (saved.phase === "active" || saved.phase === "archived") && (saved.offset === undefined || Number.isInteger(saved.offset) && saved.offset > 0 && saved.offset <= 100) && (p !== "claude" || Boolean(connection.workspace_id && saved.page?.startsWith(connection.workspace_id + ":")))) cursor = saved;
   } catch {}
  }
  const payload = { brainId, connectionId: connection.id, provider: p, full: false, scheduled: true, cursor, limit: 100 };
  await dependencies.store.transaction(async (transaction) => {
   await transaction.query("INSERT INTO brain_chat_schedules(tenant_id,brain_id,connection_id,enabled,next_run_at) VALUES('local',$1,$2,true,$3) ON CONFLICT(tenant_id,brain_id,connection_id) DO UPDATE SET enabled=true,next_run_at=EXCLUDED.next_run_at,updated_at=now()", [brainId, connection.id, nextRunAt]);
   await transaction.query("INSERT INTO brain_job_schedules(id,tenant_id,type,payload,interval_seconds,next_run_at,enabled) VALUES($1,'local','chat-source-sync',$2::jsonb,86400,$3,true) ON CONFLICT(id) DO UPDATE SET payload=EXCLUDED.payload,interval_seconds=86400,next_run_at=EXCLUDED.next_run_at,enabled=true,updated_at=now()", [scheduleId, JSON.stringify(payload), nextRunAt]);
  });
  return { provider: p, connectionId: connection.id, enabled: true, nextRunAt, intervalSeconds: 86400 };
 }
 await dependencies.store.transaction(async (transaction) => {
  await transaction.query("UPDATE brain_chat_schedules SET enabled=false,next_run_at=NULL,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2", [brainId, connection.id]);
  await transaction.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE id=$1 AND tenant_id='local' AND type='chat-source-sync'", [scheduleId]);
  await transaction.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE tenant_id='local' AND type='chat-source-sync' AND status IN ('pending','running') AND payload->>'brainId'=$1 AND payload->>'connectionId'=$2 AND payload->>'scheduled'='true'", [brainId, connection.id]);
 });
 return { provider: p, connectionId: connection.id, enabled: false };
}
async function transcriptSample(reader: ChatReader, command: CdpCommand, target: TargetInfo, thread: ChatThread) {
 try {
  const conversation = await reader.getConversation(command, target, thread);
  return { id: thread.id, title: thread.title, url: thread.url, createdAt: thread.createdAt, updatedAt: thread.updatedAt, archived: thread.archived, transcriptComplete: conversation.messages.length > 0, messageCount: conversation.messages.length, textBytes: conversation.messages.reduce((total, message) => total + Buffer.byteLength(message.text, "utf8"), 0), roles: [...new Set(conversation.messages.map((message) => message.role))], redactions: conversation.redactions };
 } catch (error) {
  const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "conversation_read_failed";
  return { id: thread.id, title: thread.title, url: thread.url, createdAt: thread.createdAt, updatedAt: thread.updatedAt, archived: thread.archived, transcriptComplete: false, errorCode: code };
 }
}

async function transcriptSamples(reader: ChatReader, command: CdpCommand, target: TargetInfo, threads: ChatThread[]) {
 const samples: Array<Awaited<ReturnType<typeof transcriptSample>>> = [];
 for (const thread of threads) samples.push(await transcriptSample(reader, command, target, thread));
 return samples;
}

export async function syncChatSource(dependencies: ConnectorDependencies, context: OperationContext, input: { provider: unknown; dryRun?: boolean; limit?: number; full?: boolean }) {
 owner(context); const p = provider(input.provider), brainId = context.brainId ?? "local";
 if (p === "claude") {
  const selected = await dependencies.store.query<{ workspace_id: string | null }>("SELECT workspace_id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND provider=$2", [brainId, p]);
  if (!selected[0]?.workspace_id) throw Object.assign(new Error("select the Claude workspace or organization before syncing"), { code: "workspace_selection_required" });
 }
 const rows = await dependencies.store.query<ConnectionRow>("SELECT id,provider,profile_path,account_label,workspace_id,workspace_label,health,backfill_cursor,backfill_total,last_success_at,operation_id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND provider=$2", [brainId, p]);
 const connection = rows[0]; if (!connection) throw new Error(`connect ${p} before syncing`);
 const reader = (dependencies.readerFor ?? candidateReader)(p); if (!reader) throw Object.assign(new Error(`${p} web history reader is not implemented`), { code: "reader_not_implemented" });
 return (dependencies.inspectBrowser ?? inspectBrowser)(stateDirectory(dependencies.stateRoot, p), p, async (command, target) => {
  if (!target) throw Object.assign(new Error("open the provider tab and sign in before previewing its history"), { code: "auth_required" });
  const account = await reader.verifyAccount(command, target);
  if (connection.account_label && connection.account_label.toLowerCase() !== account.account.toLowerCase()) throw Object.assign(new Error("the signed-in account differs from the account bound to this connection"), { code: "account_mismatch" });
  if (p === "claude" && (!connection.workspace_id || !account.workspaces.some((workspace) => workspace.id === connection.workspace_id))) {
   await upsertHealth(dependencies.store, brainId, connection.id, "workspace_mismatch", account.account);
   throw Object.assign(new Error("the selected workspace is no longer available on the bound Claude account"), { code: "workspace_mismatch", retryable: false });
  }
  if (!input.dryRun) return enqueueChatSourceSync(dependencies.store, context, { brainId, connection, full: input.full === true, ...(input.limit !== undefined ? { limit: input.limit } : {}) });
  const sampleLimit = Math.min(input.limit ?? 5, 10), firstCursor = p === "claude" ? `${connection.workspace_id}:` : undefined;
  const active = await reader.list(command, target, firstCursor, undefined, false);
  const samples = await transcriptSamples(reader, command, target, active.items.slice(0, sampleLimit));
  let archivedCount = 0, archivedSamples: Array<Awaited<ReturnType<typeof transcriptSample>>> = [];
  if (p === "chatgpt") {
   const archived = await reader.list(command, target, undefined, undefined, true);
   archivedCount = archived.items.length;
   archivedSamples = await transcriptSamples(reader, command, target, archived.items.slice(0, Math.min(sampleLimit, 3)));
  }
  let paginationCheck: Record<string, unknown> = { tested: false, complete: active.complete };
  if (!active.complete && active.nextCursor) {
   try {
    const cursor = p === "claude" ? `${connection.workspace_id}:${active.nextCursor}` : active.nextCursor;
    const nextPage = await reader.list(command, target, cursor, undefined, false);
    paginationCheck = { tested: true, nextPageItems: nextPage.items.length, nextPageComplete: nextPage.complete, hasFurtherPage: Boolean(nextPage.nextCursor) };
   } catch (error) {
    const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "pagination_read_failed";
    paginationCheck = { tested: true, errorCode: code };
   }
  } else if (!active.complete) paginationCheck = { tested: true, errorCode: "continuation_cursor_missing" };
  return { provider: p, account: account.account, workspace: connection.workspace_label, preview: true, readerVersion: reader.version, liveAcceptanceVerified: reader.liveAcceptanceVerified, listedInFirstPage: active.items.length, archivedInFirstPage: archivedCount, complete: active.complete, paginationCheck, sample: samples, archivedSample: archivedSamples };
 });
}
