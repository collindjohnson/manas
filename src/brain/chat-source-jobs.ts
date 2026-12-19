import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { BrainJob } from "./jobs";
import { enqueueJob, updateJobProgress } from "./jobs";
import { ingestConversation } from "./conversation-ingestion";
import type { BrainRepository } from "./repository";
import type { BrainStore } from "./store";
import { candidateReader, ChatReaderError, type ChatProvider, type ChatReader } from "./chat-provider-adapters";
import { listChromePages, withChromeCdp, withLaunchedChromeCdp, type CdpCommand } from "./chrome-cdp";

const origins: Record<ChatProvider, string> = { chatgpt: "https://chatgpt.com", claude: "https://claude.ai", grok: "https://grok.com", cursor: "https://cursor.com" };
type Cursor = { phase: "active" | "archived"; page?: string; offset?: number };
type Payload = { brainId: string; connectionId: string; provider: ChatProvider; runId: string; full: boolean; cursor: Cursor; limit: number; remaining?: number; scheduled?: boolean };
type Connection = { id: string; provider: ChatProvider; profile_path: string; account_label: string | null; workspace_id: string | null; health: string; backfill_cursor?: unknown };
function retryThread(provider: ChatProvider, connection: Connection, sourceId: string, rawMetadata: unknown) {
 let metadata: Record<string, unknown> | undefined;
 try {
  const value = typeof rawMetadata === "string" ? JSON.parse(rawMetadata) as unknown : rawMetadata;
  if (value && typeof value === "object" && !Array.isArray(value)) metadata = value as Record<string, unknown>;
 } catch {}
 if (!metadata || sourceId.length > 512 || typeof metadata.title !== "string" || typeof metadata.url !== "string") return undefined;
 try {
  const url = new URL(metadata.url);
  if (url.origin !== origins[provider] || url.username || url.password || url.search || url.hash) return undefined;
  const organizationId = typeof metadata.organizationId === "string" ? metadata.organizationId : connection.workspace_id ?? undefined;
  if (provider === "claude" && (!connection.workspace_id || organizationId !== connection.workspace_id)) return undefined;
  return { id: sourceId, title: metadata.title.slice(0, 256), url: url.href, archived: metadata.archived === true, ...(typeof metadata.providerRevision === "string" ? { updatedAt: metadata.providerRevision } : {}), ...(organizationId ? { organizationId } : {}) };
 } catch { return undefined; }
}

export async function enqueueChatSourceSync(store: BrainStore, context: { scope: string; tenantId?: string; allowedAccessLabels?: string[] }, input: { brainId: string; connection: Connection; full: boolean; limit?: number }) {
 if (context.scope !== "admin" || context.allowedAccessLabels !== undefined || context.tenantId && context.tenantId !== "local") throw Object.assign(new Error("unrestricted local owner access is required"), { code: "owner_access_required" });
 const reader = candidateReader(input.connection.provider);
 if (!reader || !reader.liveAcceptanceVerified) throw Object.assign(new Error("provider reader has not passed signed-in live acceptance"), { code: "reader_not_verified", retryable: false });
 if (input.connection.health !== "connected" || !input.connection.account_label) throw Object.assign(new Error("verify the signed-in account before syncing"), { code: "connection_not_ready" });
 return store.transaction(async (transaction) => {
  const locked = await transaction.query("SELECT id FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND id=$2 FOR UPDATE", [input.brainId, input.connection.id]);
  if (!locked.length) throw Object.assign(new Error("chat connection is no longer available"), { code: "connection_not_ready" });
  const active = await transaction.query<{ id: string }>("SELECT id FROM brain_jobs WHERE tenant_id='local' AND type='chat-source-sync' AND status IN ('pending','running') AND payload->>'brainId'=$1 AND payload->>'connectionId'=$2 LIMIT 1", [input.brainId, input.connection.id]);
  if (active.length) return { jobId: active[0]!.id, alreadyRunning: true };
  const runId = randomUUID();
  let cursor: Cursor = { phase: "active", ...(input.connection.provider === "claude" && input.connection.workspace_id ? { page: input.connection.workspace_id + ":" } : {}) };
  if (!input.full && input.connection.backfill_cursor) { try { const saved = (typeof input.connection.backfill_cursor === "string" ? JSON.parse(input.connection.backfill_cursor) : input.connection.backfill_cursor) as Cursor; if (saved && ["active", "archived"].includes(saved.phase) && (saved.offset === undefined || Number.isInteger(saved.offset) && saved.offset > 0 && saved.offset <= 100) && (input.connection.provider !== "claude" || Boolean(input.connection.workspace_id && saved.page?.startsWith(input.connection.workspace_id + ":")))) cursor = saved; } catch {} }
  const payload: Payload = { brainId: input.brainId, connectionId: input.connection.id, provider: input.connection.provider, runId, full: input.full, cursor, limit: 100, ...(input.limit !== undefined ? { remaining: input.limit } : {}) };
  await transaction.query("INSERT INTO brain_chat_sync_runs(id,tenant_id,brain_id,connection_id,mode,status,cursor) VALUES($1,'local',$2,$3,$4,'queued',$5::jsonb)", [runId, input.brainId, input.connection.id, input.full ? "full" : "incremental", JSON.stringify(payload.cursor)]);
  const job = await enqueueJob(transaction, { type: "chat-source-sync", tenantId: "local", maxAttempts: 8, idempotencyKey: "chat-sync:" + runId, payload });
  return { runId, jobId: job.id, queued: true };
 });
}

type SyncDependencies = { store: BrainStore; repository: BrainRepository; stateRoot: string; workerId: string; readerFor?: (provider: ChatProvider) => ChatReader | undefined; withBrowser?: <T>(connection: Connection, scheduled: boolean, action: (command: CdpCommand) => Promise<T>) => Promise<T>; ingest?: typeof ingestConversation; };
export function chatSourceSyncHandler(dependencies: SyncDependencies) {
 return async (job: BrainJob) => {
  const rawPayload = job.payload as Omit<Payload, "runId"> & { runId?: string };
  const payload = { ...rawPayload, runId: typeof rawPayload?.runId === "string" ? rawPayload.runId : job.id } as Payload;
  if (job.tenantId !== "local" || !payload || typeof payload.brainId !== "string" || typeof payload.connectionId !== "string" || !["chatgpt", "claude", "grok", "cursor"].includes(payload.provider) || !payload.cursor || typeof payload.cursor !== "object" || Array.isArray(payload.cursor) || !["active", "archived"].includes(payload.cursor.phase) || payload.cursor.page !== undefined && (typeof payload.cursor.page !== "string" || payload.cursor.page.length > 8192) || payload.cursor.offset !== undefined && (!Number.isInteger(payload.cursor.offset) || payload.cursor.offset < 1 || payload.cursor.offset > 100) || payload.provider === "chatgpt" && payload.cursor.page !== undefined && !/^\d+$/u.test(payload.cursor.page) || !Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > 100 || payload.remaining !== undefined && (!Number.isInteger(payload.remaining) || payload.remaining < 1 || payload.remaining > 10000)) throw Object.assign(new Error("invalid chat-source-sync job"), { code: "invalid_chat_sync_job" });
  const identity = await dependencies.repository.getIdentity();
  if (identity.brainId !== payload.brainId) throw Object.assign(new Error("chat sync job belongs to another brain"), { code: "brain_scope_mismatch" });
  const rows = await dependencies.store.query<Connection>("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$1 AND id=$2", [payload.brainId, payload.connectionId]);
  const storedConnection = rows[0];
  if (!storedConnection || storedConnection.provider !== payload.provider || storedConnection.health !== "connected" || !storedConnection.account_label) throw Object.assign(new Error("chat connection needs reconnection"), { code: "connection_not_ready" });
  const profile = join(dependencies.stateRoot, "chat-connectors", payload.provider);
  const connection = { ...storedConnection, profile_path: profile };
  const reader = (dependencies.readerFor ?? candidateReader)(payload.provider);
  if (!reader || !reader.liveAcceptanceVerified) throw Object.assign(new Error("provider reader has not passed signed-in live acceptance"), { code: "reader_not_verified", retryable: false });
  const lease = async () => {
   const current = await dependencies.store.query<{ id: string }>("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id='local' AND worker_id=$2 AND attempts=$3 AND status='running' AND lease_expires_at>now() AND EXISTS(SELECT 1 FROM brain_chat_connections WHERE tenant_id='local' AND brain_id=$4 AND id=$5 AND health='connected') RETURNING id", [job.id, dependencies.workerId, job.attempts, payload.brainId, payload.connectionId]);
   if (!current.length) {
    const state = await dependencies.store.query<{ status: string }>("SELECT status FROM brain_jobs WHERE tenant_id='local' AND id=$1", [job.id]);
    if (state[0]?.status === "cancelled") throw Object.assign(new Error("chat sync was cancelled"), { code: "chat_sync_cancelled", retryable: false });
    throw Object.assign(new Error("chat sync lease was lost"), { code: "chat_sync_lease_lost", retryable: true });
   }
  };
  await dependencies.store.query("INSERT INTO brain_chat_sync_runs(id,tenant_id,brain_id,connection_id,mode,status,cursor) VALUES($1,'local',$2,$3,$4,'running',$5::jsonb) ON CONFLICT(id) DO NOTHING", [payload.runId, payload.brainId, connection.id, payload.full ? "full" : "incremental", JSON.stringify(payload.cursor)]);
  const runRows = await dependencies.store.query<{ status: string; cursor: unknown }>("SELECT status,cursor FROM brain_chat_sync_runs WHERE id=$1 AND tenant_id='local' AND brain_id=$2", [payload.runId, payload.brainId]);
  const storedRun = runRows[0];
  if (storedRun && ["complete", "partial", "failed", "cancelled"].includes(storedRun.status)) return;
  if (storedRun?.cursor) {
   const storedCursor = typeof storedRun.cursor === "string" ? JSON.parse(storedRun.cursor) as Cursor : storedRun.cursor as Cursor;
   if (storedCursor.phase !== payload.cursor.phase || (storedCursor.page || undefined) !== (payload.cursor.page || undefined) || (storedCursor.offset || undefined) !== (payload.cursor.offset || undefined)) return;
  }
  await dependencies.store.query("UPDATE brain_chat_sync_runs SET status='running' WHERE id=$1 AND tenant_id='local' AND brain_id=$2 AND status IN ('queued','retrying','running')", [payload.runId, payload.brainId]);
  try {
  const runWithBrowser = dependencies.withBrowser
   ? <T>(action: (command: CdpCommand) => Promise<T>) => dependencies.withBrowser!(connection, payload.scheduled === true, action)
   : <T>(action: (command: CdpCommand) => Promise<T>) => payload.scheduled ? withLaunchedChromeCdp(profile, action, true, origins[payload.provider]) : withChromeCdp(profile, action);
  await runWithBrowser(async (command) => {
   if (payload.provider === "claude" && (!connection.workspace_id || !payload.cursor.page?.startsWith(connection.workspace_id + ":"))) throw Object.assign(new Error("the sync cursor belongs to a different Claude workspace; restart sync for the selected workspace"), { code: "workspace_mismatch", retryable: false });
   const pages = await listChromePages(command);
   const target = pages.find((item) => { try { return new URL(item.url).origin === origins[payload.provider]; } catch { return false; } });
   if (!target) throw new ChatReaderError("auth_required", "The provider tab needs sign-in.", false);
   const verification = await reader.verifyAccount(command, target);
   if (verification.account.toLowerCase() !== connection.account_label!.toLowerCase()) throw Object.assign(new Error("signed-in account changed; reconnect to bind the account"), { code: "account_mismatch", retryable: false });
   if (payload.provider === "claude" && (!connection.workspace_id || !verification.workspaces.some((workspace) => workspace.id === connection.workspace_id))) throw Object.assign(new Error("selected Claude organization changed; select a verified workspace again"), { code: "workspace_mismatch", retryable: false });
   let imported = 0, skipped = 0, failed = 0;
   const retriedIds = new Set<string>();
   const recordFailure = async (thread: { id: string; title: string; url: string; updatedAt?: string; archived?: boolean; organizationId?: string }, error: unknown, previousAttempts: number) => {
    const rawCode = (error as { code?: unknown })?.code, code = typeof rawCode === "string" ? rawCode.slice(0, 128) : "conversation_sync_failed";
    const retryable = (error as { retryable?: unknown })?.retryable === true;
    const requestedDelay = (error as { retryAfterMs?: unknown })?.retryAfterMs;
    const retryAfterMs = retryable ? typeof requestedDelay === "number" && Number.isFinite(requestedDelay) && requestedDelay > 0 ? Math.min(3_600_000, Math.max(1_000, requestedDelay)) : Math.min(3_600_000, 5_000 * 2 ** Math.min(10, Math.max(0, previousAttempts))) : undefined;
    const id = createHash("sha256").update(payload.brainId + ":" + connection.id + ":" + thread.id).digest("hex");
    await dependencies.store.query("INSERT INTO brain_chat_failures(id,tenant_id,brain_id,connection_id,source_id,error_code,retryable,next_attempt_at,metadata) VALUES($1,'local',$2,$3,$4,$5,$6,CASE WHEN $6 THEN now()+($7::bigint * interval '1 millisecond') ELSE NULL END,$8::jsonb) ON CONFLICT(id) DO UPDATE SET attempts=brain_chat_failures.attempts+1,error_code=EXCLUDED.error_code,retryable=EXCLUDED.retryable,next_attempt_at=EXCLUDED.next_attempt_at,metadata=EXCLUDED.metadata,updated_at=now()", [id, payload.brainId, connection.id, thread.id.slice(0, 512), code, retryable, retryAfterMs ?? null, JSON.stringify({ title: thread.title.slice(0, 256), url: thread.url, providerRevision: thread.updatedAt ?? null, readerVersion: reader.version, archived: thread.archived === true, ...(thread.organizationId ? { organizationId: thread.organizationId } : {}) })]);
   };
   if (payload.remaining === undefined) {
    const dueFailures = await dependencies.store.query<{ source_id: string; metadata: unknown; attempts: number }>("SELECT source_id,metadata,attempts FROM brain_chat_failures WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND resolved_at IS NULL AND retryable=true AND (next_attempt_at IS NULL OR next_attempt_at<=now()) ORDER BY COALESCE(next_attempt_at,created_at),created_at LIMIT 10", [payload.brainId, connection.id]);
    for (const failure of dueFailures) {
     const thread = retryThread(payload.provider, connection, failure.source_id, failure.metadata);
     if (!thread) {
      await dependencies.store.query("UPDATE brain_chat_failures SET error_code='failure_metadata_invalid',retryable=false,next_attempt_at=NULL,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, failure.source_id]);
      continue;
     }
     retriedIds.add(thread.id);
     await lease();
     try {
      const conversation = await reader.getConversation(command, target, thread);
      if (conversation.provider !== payload.provider || conversation.sourceId !== thread.id) throw Object.assign(new Error("reader returned a different conversation identity"), { code: "schema_changed", retryable: false });
      conversation.connectionId = connection.id;
      const contentHash = createHash("sha256").update(JSON.stringify(conversation)).digest("hex");
      const prior = await dependencies.store.query<{ provider_revision: string | null; content_hash: string }>("SELECT provider_revision,content_hash FROM brain_chat_revisions WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3", [payload.brainId, connection.id, thread.id]);
      if (prior[0]?.content_hash === contentHash) {
       await lease();
       await dependencies.store.query("UPDATE brain_chat_revisions SET provider_revision=COALESCE($4,provider_revision),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3", [payload.brainId, connection.id, thread.id, thread.updatedAt ?? null]);
       await dependencies.store.query("UPDATE brain_chat_failures SET resolved_at=now(),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, thread.id]);
       skipped++;
       continue;
      }
      await lease();
      const result = await (dependencies.ingest ?? ingestConversation)({ repository: dependencies.repository, store: dependencies.store }, { scope: "admin", tenantId: "local", brainId: payload.brainId, principal: "chat-source-sync" }, { conversation });
      await lease();
      await dependencies.store.query("INSERT INTO brain_chat_revisions(tenant_id,brain_id,connection_id,source_id,provider_revision,content_hash,document_id) VALUES('local',$1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,brain_id,connection_id,source_id) DO UPDATE SET provider_revision=EXCLUDED.provider_revision,content_hash=EXCLUDED.content_hash,document_id=EXCLUDED.document_id,updated_at=now()", [payload.brainId, connection.id, thread.id, thread.updatedAt ?? conversation.updatedAt ?? null, contentHash, result.documentId]);
      await dependencies.store.query("UPDATE brain_chat_failures SET resolved_at=now(),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, thread.id]);
      if (result.action === "skip") skipped++; else imported++;
     } catch (error) {
      const itemCode = (error as { code?: unknown })?.code;
      if (itemCode === "chat_sync_cancelled" || itemCode === "chat_sync_lease_lost" || itemCode === "cancelled") throw error;
      if (error instanceof ChatReaderError && ["auth_required", "challenge", "rate_limited", "schema_changed", "provider_unavailable"].includes(error.code)) throw error;
      failed++;
      await recordFailure(thread, error, failure.attempts ?? 0);
     }
    }
   }
   const page = await reader.list(command, target, payload.cursor.page, undefined, payload.cursor.phase === "archived");
   const pageOffset = payload.cursor.offset ?? 0;
   const items = page.items.slice(pageOffset, pageOffset + Math.min(payload.limit, payload.remaining ?? payload.limit));
   for (const thread of items) {
    if (retriedIds.has(thread.id)) continue;
    await lease();
    const failureState = await dependencies.store.query<{ error_code: string; retryable: boolean; attempts: number; next_attempt_at: string | null; provider_revision: string | null; reader_version: string | null }>("SELECT error_code,retryable,attempts,next_attempt_at,metadata->>'providerRevision' AS provider_revision,metadata->>'readerVersion' AS reader_version FROM brain_chat_failures WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, thread.id]);
    try {
     if (!payload.full && failureState[0]?.retryable && failureState[0].next_attempt_at && Date.parse(failureState[0].next_attempt_at) > Date.now()) { failed++; continue; }
     if (!payload.full && failureState[0] && !failureState[0].retryable && !["auth_required", "challenge", "rate_limited"].includes(failureState[0].error_code) && failureState[0].reader_version === reader.version && (!thread.updatedAt || failureState[0].provider_revision === thread.updatedAt)) { failed++; continue; }
     const prior = await dependencies.store.query<{ provider_revision: string | null; content_hash: string }>("SELECT provider_revision,content_hash FROM brain_chat_revisions WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3", [payload.brainId, connection.id, thread.id]);
     const withinOverlap = thread.updatedAt !== undefined && Number.isFinite(Date.parse(thread.updatedAt)) && Date.parse(thread.updatedAt) >= Date.now() - 7 * 86_400_000;
     if (!payload.full && !withinOverlap && thread.updatedAt && prior[0]?.provider_revision === thread.updatedAt) {
      await dependencies.store.query("UPDATE brain_chat_failures SET resolved_at=now(),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, thread.id]);
      skipped++; continue;
     }
     const conversation = await reader.getConversation(command, target, thread);
     conversation.connectionId = connection.id;
     const contentHash = createHash("sha256").update(JSON.stringify(conversation)).digest("hex");
     if (prior[0]?.content_hash === contentHash) {
      await lease();
      await dependencies.store.query("UPDATE brain_chat_revisions SET provider_revision=COALESCE($4,provider_revision),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3", [payload.brainId, connection.id, conversation.sourceId, thread.updatedAt ?? conversation.updatedAt ?? null]);
      await dependencies.store.query("UPDATE brain_chat_failures SET resolved_at=now(),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, conversation.sourceId]);
      skipped++; continue;
     }
     await lease();
     const result = await (dependencies.ingest ?? ingestConversation)({ repository: dependencies.repository, store: dependencies.store }, { scope: "admin", tenantId: "local", brainId: payload.brainId, principal: "chat-source-sync" }, { conversation });
     await lease();
     await dependencies.store.query("INSERT INTO brain_chat_revisions(tenant_id,brain_id,connection_id,source_id,provider_revision,content_hash,document_id) VALUES('local',$1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,brain_id,connection_id,source_id) DO UPDATE SET provider_revision=EXCLUDED.provider_revision,content_hash=EXCLUDED.content_hash,document_id=EXCLUDED.document_id,updated_at=now()", [payload.brainId, connection.id, conversation.sourceId, thread.updatedAt ?? conversation.updatedAt ?? null, contentHash, result.documentId]);
     await dependencies.store.query("UPDATE brain_chat_failures SET resolved_at=now(),updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND source_id=$3 AND resolved_at IS NULL", [payload.brainId, connection.id, conversation.sourceId]);
     if (result.action === "skip") skipped++; else imported++;
    } catch (error) {
     const itemCode = (error as { code?: unknown })?.code;
     if (itemCode === "chat_sync_cancelled" || itemCode === "chat_sync_lease_lost" || itemCode === "cancelled") throw error;
     if (error instanceof ChatReaderError && ["auth_required", "challenge", "rate_limited"].includes(error.code)) throw error;
     if (error instanceof ChatReaderError && ["auth_required", "challenge", "rate_limited", "schema_changed", "provider_unavailable"].includes(error.code)) throw error;
     failed++;
     await recordFailure(thread, error, failureState[0]?.attempts ?? 0);
    }
   }
   const remaining = payload.remaining === undefined ? undefined : Math.max(0, payload.remaining - items.length);
   const limitReached = remaining === 0;
   let next: Cursor | undefined;
   if (limitReached) {
    if (pageOffset + items.length < page.items.length) next = { ...payload.cursor, offset: pageOffset + items.length };
    else if (page.nextCursor) next = { phase: payload.cursor.phase, page: payload.provider === "claude" ? (connection.workspace_id || "") + ":" + page.nextCursor : page.nextCursor };
    else if (payload.cursor.phase === "active" && payload.provider === "chatgpt") next = { phase: "archived" };
   } else if (page.nextCursor) next = { phase: payload.cursor.phase, page: payload.provider === "claude" ? (connection.workspace_id || "") + ":" + page.nextCursor : page.nextCursor };
   else if (payload.cursor.phase === "active" && payload.provider === "chatgpt") next = { phase: "archived" };
   await lease();
   if (next && !limitReached) {
    if (next.phase === payload.cursor.phase && (next.page || undefined) === (payload.cursor.page || undefined)) throw Object.assign(new Error("provider pagination cursor did not advance"), { code: "chat_sync_cursor_cycle", retryable: false });
    const continued: Payload = { ...payload, cursor: next, ...(remaining !== undefined ? { remaining } : {}) };
    await dependencies.store.transaction(async (transaction) => {
     await transaction.query("UPDATE brain_chat_connections SET backfill_cursor=$3::jsonb,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND id=$2", [payload.brainId, connection.id, JSON.stringify(next)]);
     await transaction.query("UPDATE brain_chat_sync_runs SET cursor=$2::jsonb,listed=listed+$3,imported=imported+$4,skipped=skipped+$5 WHERE id=$1 AND tenant_id='local'", [payload.runId, JSON.stringify(next), items.length, imported, skipped]);
     const queued = await enqueueJob(transaction, { type: "chat-source-sync", tenantId: "local", maxAttempts: 8, idempotencyKey: "chat-sync-page:" + payload.runId + ":" + next.phase + ":" + (next.page || "first"), payload: continued });
     if (["complete", "failed", "cancelled"].includes(queued.status)) throw Object.assign(new Error("provider pagination cursor repeated a completed page"), { code: "chat_sync_cursor_cycle", retryable: false });
    });
   } else {
    await dependencies.store.transaction(async (transaction) => {
     const unresolved = await transaction.query<{ count: number | string }>("SELECT count(*) AS count FROM brain_chat_failures WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND resolved_at IS NULL", [payload.brainId, connection.id]);
     const cleanRun = Number(unresolved[0]?.count ?? 0) === 0;
     const completedEnumeration = cleanRun && !next;
     await transaction.query("UPDATE brain_chat_sync_runs SET status=$2,completed_at=now(),cursor=$3::jsonb,listed=listed+$4,imported=imported+$5,skipped=skipped+$6 WHERE id=$1 AND tenant_id='local'", [payload.runId, completedEnumeration ? "complete" : "partial", JSON.stringify(next ?? { phase: "done" }), items.length, imported, skipped]);
     if (next) await transaction.query(`UPDATE brain_chat_connections SET backfill_cursor=$3::jsonb,${completedEnumeration ? "last_success_at=now()," : ""}updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND id=$2`, [payload.brainId, connection.id, JSON.stringify(next)]);
     else await transaction.query(`UPDATE brain_chat_connections SET backfill_cursor=NULL,${cleanRun ? "last_success_at=now()," : ""}updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND id=$2`, [payload.brainId, connection.id]);
     if (payload.scheduled && completedEnumeration) await transaction.query("UPDATE brain_chat_schedules SET successful_runs=successful_runs+1,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND connection_id=$2 AND enabled=true", [payload.brainId, connection.id]);
    });
   }
   await updateJobProgress(dependencies.store, job.id, dependencies.workerId, { phase: next?.phase || "done", listed: items.length, imported, skipped, failed, complete: !next || limitReached }, job.tenantId, job.attempts);
  });
  } catch (error) {
   const jobState = await dependencies.store.query<{ status: string; worker_id: string | null }>("SELECT status,worker_id FROM brain_jobs WHERE tenant_id='local' AND id=$1", [job.id]);
   if (jobState[0]?.status === "cancelled") {
    await dependencies.store.query("UPDATE brain_chat_sync_runs SET status='cancelled',last_error=NULL WHERE id=$1 AND tenant_id='local' AND completed_at IS NULL", [payload.runId]);
    throw Object.assign(new Error("chat sync was cancelled"), { code: "chat_sync_cancelled", retryable: false });
   }
   if (jobState[0] && (jobState[0].status !== "running" || jobState[0].worker_id !== dependencies.workerId)) throw Object.assign(new Error("chat sync lease was lost"), { code: "chat_sync_lease_lost", retryable: true });
   const rawCode = (error as { code?: unknown })?.code, code = typeof rawCode === "string" ? rawCode.slice(0, 128) : "chat_sync_failed";
   const retryable = (error as { retryable?: unknown })?.retryable === true;
   if (code === "chat_sync_lease_lost") throw error;
   const cancelled = code === "chat_sync_cancelled" || code === "cancelled";
   const health = code === "auth_required" ? "auth_required" : code === "challenge" ? "challenge" : code === "account_mismatch" ? "account_mismatch" : code === "workspace_mismatch" ? "workspace_mismatch" : code === "schema_changed" || code === "chat_sync_cursor_cycle" ? "schema_changed" : undefined;
   if (health) await dependencies.store.query("UPDATE brain_chat_connections SET health=$3,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND id=$2", [payload.brainId, connection.id, health]);
   if (!retryable && !cancelled) await dependencies.store.query("UPDATE brain_jobs SET max_attempts=attempts WHERE id=$1 AND tenant_id='local' AND worker_id=$2 AND status='running'", [job.id, dependencies.workerId]);
   await dependencies.store.query("UPDATE brain_chat_sync_runs SET status=$2,last_error=CASE WHEN $2='cancelled' THEN NULL ELSE $3 END WHERE id=$1 AND tenant_id='local' AND completed_at IS NULL", [payload.runId, cancelled ? "cancelled" : retryable ? "retrying" : "failed", code]);
   throw error;
  }
 };
}
