import { expect, test } from "bun:test";
import { chatSourceSyncHandler } from "../src/brain/chat-source-jobs";
import { ChatReaderError, type ChatReader, type ChatThread } from "../src/brain/chat-provider-adapters";
import type { BrainJob } from "../src/brain/jobs";
import type { BrainRepository } from "../src/brain/repository";
import type { BrainStore } from "../src/brain/store";
import type { Conversation } from "../src/model";

const target = { targetId: "claude-tab", type: "page", url: "https://claude.ai/", title: "Claude" };
const threads: ChatThread[] = [
 { id: "thread-1", organizationId: "org-1", title: "First", archived: false, url: "https://claude.ai/chat/thread-1" },
 { id: "unchanged", organizationId: "org-1", title: "Already current", updatedAt: new Date(Date.now() - 30 * 86_400_000).toISOString(), archived: false, url: "https://claude.ai/chat/unchanged" },
];

test("chat source worker verifies scope, ingests complete transcripts, persists revisions and finishes the run", async () => {
 const statements: string[] = [], ingested: string[] = [], fetched: string[] = []; let finalRunParameters: unknown[] | undefined, finalTransactionCount = 0;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   statements.push(sql);
   if (sql.includes("SET status=$2,completed_at=now()")) finalRunParameters = parameters;
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-1" }];
   if (sql.startsWith("SELECT provider_revision,content_hash FROM brain_chat_revisions")) return parameters?.[2] === "unchanged" ? [{ provider_revision: threads[1]!.updatedAt!, content_hash: "same" }] : [];
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { finalTransactionCount++; return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: threads, complete: true }; },
  async getConversation(_command, _target, thread) {
   fetched.push(thread.id);
   return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "hello" }, { role: "assistant", text: "world" }], redactions: 0, fingerprint: "fixture-hash" };
  },
 };
 const job: BrainJob = {
  id: "job-1", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-1", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 const handler = chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-1",
  readerFor: () => reader,
  withBrowser: async (_connection, scheduled, action) => {
   expect(_connection.profile_path).toBe("/managed/chat-connectors/claude");
   expect(scheduled).toBe(false);
   return action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {});
  },
  ingest: async (_dependencies, _context, input) => { ingested.push((input.conversation as Conversation).sourceId); return { documentId: "document-1", action: "created" } as never; },
 });
 await handler(job);
 expect(ingested).toEqual(["thread-1"]);
 expect(fetched).toEqual(["thread-1"]);
 expect(statements.some((sql) => sql.startsWith("INSERT INTO brain_chat_revisions"))).toBe(true);
 expect(statements.some((sql) => sql.includes("SET status=$2,completed_at=now()"))).toBe(true);
 expect(finalRunParameters?.[1]).toBe("complete");
 expect(statements.some((sql) => sql.includes("last_success_at=now()"))).toBe(true);
 expect(finalTransactionCount).toBe(1);
});

test("chat source worker persists retry timing and applies bounded backoff to transient conversation failures", async () => {
 let failureParameters: unknown[] | undefined;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-2" }];
   if (sql.startsWith("SELECT error_code,retryable,attempts")) return [{ error_code: "provider_unavailable", retryable: true, attempts: 1, next_attempt_at: new Date(Date.now() - 1_000).toISOString(), provider_revision: null, reader_version: "fixture-v1" }];
   if (sql.startsWith("INSERT INTO brain_chat_failures")) failureParameters = parameters;
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [threads[0]!], complete: true }; },
  async getConversation() { throw Object.assign(new Error("temporary provider outage"), { code: "provider_unavailable", retryable: true }); },
 };
 const job: BrainJob = {
  id: "job-2", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 2, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-2", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 const handler = chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-1",
  readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
 });
 await handler(job);
 expect(failureParameters?.[5]).toBe(true);
 expect(failureParameters?.[6]).toBe(10_000);
});

test("chat source worker keeps permanent failures visible while importing unrelated conversations", async () => {
 const statements: string[] = [], ingested: string[] = []; let finalRunParameters: unknown[] | undefined, finalProgress: Record<string, unknown> | undefined;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   statements.push(sql);
   if (sql.includes("SET status=$2,completed_at=now()")) finalRunParameters = parameters;
   if (sql.startsWith("UPDATE brain_jobs SET progress")) finalProgress = JSON.parse(parameters?.[3] as string) as Record<string, unknown>;
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-3" }];
   if (sql.startsWith("SELECT count(*) AS count FROM brain_chat_failures")) return [{ count: 1 }];
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: threads, complete: true }; },
  async getConversation(_command, _target, thread) {
   if (thread.id === "thread-1") throw Object.assign(new Error("transcript too large"), { code: "conversation_too_large", retryable: false });
   return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "hello" }], redactions: 0, fingerprint: "fixture-hash" };
  },
 };
 const job: BrainJob = {
  id: "job-3", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-3", full: true, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 await chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-1",
  readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async (_dependencies, _context, input) => { ingested.push((input.conversation as Conversation).sourceId); return { documentId: "document-2", action: "created" } as never; },
 })(job);
 expect(ingested).toEqual(["unchanged"]);
 expect(statements.some((sql) => sql.startsWith("INSERT INTO brain_chat_failures"))).toBe(true);
 expect(finalProgress?.failed).toBe(1);
 expect(finalRunParameters?.[1]).toBe("partial");
 expect(statements.some((sql) => sql.includes("last_success_at=now()"))).toBe(false);
});

test("chat source cancellation stops before ingestion without recording a conversation failure", async () => {
 let leaseCalls = 0, failureRecorded = false, ingestCalls = 0, runStatus: unknown;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("SELECT status FROM brain_jobs")) return [{ status: "cancelled" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at")) return ++leaseCalls === 1 ? [{ id: "job-4" }] : [];
   if (sql.startsWith("INSERT INTO brain_chat_failures")) failureRecorded = true;
   if (sql.startsWith("UPDATE brain_chat_sync_runs SET status='cancelled'")) runStatus = "cancelled";
   if (sql.startsWith("UPDATE brain_chat_sync_runs SET status=$2,last_error")) runStatus = parameters?.[1];
   return [];
  },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [threads[0]!], complete: true }; },
  async getConversation(_command, _target, thread) { return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "hello" }], redactions: 0, fingerprint: "fixture-hash" }; },
 };
 const job: BrainJob = {
  id: "job-4", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-4", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 const handler = chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-1",
  readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async () => { ingestCalls++; return { documentId: "document-4", action: "created" } as never; },
 });
 await expect(handler(job)).rejects.toMatchObject({ code: "chat_sync_cancelled" });
 expect(ingestCalls).toBe(0);
 expect(failureRecorded).toBe(false);
 expect(runStatus).toBe("cancelled");
});

test("chat continuation checkpoints and enqueues atomically, then ignores a stale page retry", async () => {
 const statements: Array<{ sql: string; inTransaction: boolean }> = [];
 let inTransaction = false, transactionCount = 0, persistedCursor: unknown = { phase: "active", page: "org-1:" }, listCalls = 0;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   statements.push({ sql, inTransaction });
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-continuation" }];
   if (sql.startsWith("SELECT status,cursor FROM brain_chat_sync_runs")) return [{ status: "running", cursor: persistedCursor }];
   if (sql.startsWith("UPDATE brain_chat_sync_runs SET cursor=")) persistedCursor = JSON.parse(parameters?.[1] as string);
   if (sql.startsWith("INSERT INTO brain_jobs")) return [{
    id: "child-job", tenant_id: "local", type: "chat-source-sync", payload: JSON.parse(parameters?.[3] as string), status: "pending", priority: 0, attempts: 0, max_attempts: 8,
    worker_id: null, lease_expires_at: null, available_at: new Date().toISOString(), last_error: null, idempotency_key: parameters?.[7], dependency_ids: [], dependency_failure_policy: "cancel", degraded_input: false, dead_lettered: false, progress: {},
   }];
   return [];
  },
  async transaction<T>(action: (transaction: unknown) => Promise<T>) {
   transactionCount++; inTransaction = true;
   try { return await action(this); } finally { inTransaction = false; }
  },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { listCalls++; return { items: [], nextCursor: "next-page", complete: false }; },
  async getConversation() { throw new Error("no transcript expected"); },
 };
 const job: BrainJob = {
  id: "job-continuation", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-continuation", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 const handler = chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-continuation", readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
 });
 await handler(job);
 expect(transactionCount).toBe(1);
 expect(persistedCursor).toEqual({ phase: "active", page: "org-1:next-page" });
 expect(statements.filter((entry) => entry.sql.startsWith("UPDATE brain_chat_connections SET backfill_cursor") || entry.sql.startsWith("UPDATE brain_chat_sync_runs SET cursor=") || entry.sql.startsWith("INSERT INTO brain_jobs")).every((entry) => entry.inTransaction)).toBe(true);
 await handler(job);
 expect(transactionCount).toBe(1);
 expect(listCalls).toBe(1);
});

test("limited sample sync remains partial and leaves its continuation resumable", async () => {
 let finalRunStatus: unknown, savedBackfillCursor: unknown, markedSuccess = false;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-sample" }];
   if (sql.startsWith("SELECT count(*) AS count FROM brain_chat_failures")) return [{ count: 0 }];
   if (sql.includes("SET status=$2,completed_at=now()")) finalRunStatus = parameters?.[1];
   if (sql.startsWith("UPDATE brain_chat_connections SET backfill_cursor")) savedBackfillCursor = JSON.parse(parameters?.[2] as string);
   if (sql.includes("last_success_at=now()")) markedSuccess = true;
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [threads[0]!, threads[1]!], complete: false, nextCursor: "after-first" }; },
  async getConversation(_command, _target, thread) { return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "sample" }], redactions: 0, fingerprint: "sample-hash" }; },
 };
 const job: BrainJob = {
  id: "job-sample", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-sample", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100, remaining: 1 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 await chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-sample", readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async () => ({ documentId: "document-sample", action: "created" }) as never,
 })(job);
 expect(finalRunStatus).toBe("partial");
 expect(savedBackfillCursor).toEqual({ phase: "active", page: "org-1:", offset: 1 });
 expect(markedSuccess).toBe(false);
});

test("a resumed limited sample starts at its saved item offset within the provider page", async () => {
 const fetched: string[] = [], ingested: string[] = [];
 const store = {
  async query(sql: string) {
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-resume" }];
   if (sql.startsWith("SELECT count(*) AS count FROM brain_chat_failures")) return [{ count: 0 }];
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [threads[0]!, threads[1]!], complete: true }; },
  async getConversation(_command, _target, thread) { fetched.push(thread.id); return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "resumed sample" }], redactions: 0, fingerprint: "resumed" }; },
 };
 const job: BrainJob = {
  id: "job-resume", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-resume", full: false, cursor: { phase: "active", page: "org-1:", offset: 1 }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 await chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-resume", readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async (_dependencies, _context, input) => { ingested.push((input.conversation as Conversation).sourceId); return { documentId: "document-resumed", action: "created" } as never; },
 })(job);
 expect(fetched).toEqual(["unchanged"]);
 expect(ingested).toEqual(["unchanged"]);
});

test("due failures retry from their durable ledger even after the listing cursor passed them", async () => {
 const fetched: string[] = [], ingested: string[] = [];
 const store = {
  async query(sql: string) {
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-ledger-retry" }];
   if (sql.startsWith("SELECT source_id,metadata,attempts FROM brain_chat_failures")) return [{ source_id: "thread-1", attempts: 2, metadata: { title: "First", url: "https://claude.ai/chat/thread-1", providerRevision: "2026-07-22T00:00:00.000Z", readerVersion: "fixture-v1", organizationId: "org-1", archived: false } }];
   if (sql.startsWith("SELECT count(*) AS count FROM brain_chat_failures")) return [{ count: 0 }];
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [], complete: true }; },
  async getConversation(_command, _target, thread) { fetched.push(thread.id); return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "recovered" }], redactions: 0, fingerprint: "recovered" }; },
 };
 const job: BrainJob = {
  id: "job-ledger-retry", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-ledger-retry", full: false, cursor: { phase: "active", page: "org-1:after-thread" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 await chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-ledger-retry", readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async (_dependencies, _context, input) => { ingested.push((input.conversation as Conversation).sourceId); return { documentId: "document-recovered", action: "created" } as never; },
 })(job);
 expect(fetched).toEqual(["thread-1"]);
 expect(ingested).toEqual(["thread-1"]);
});

test("incremental sync refetches recent transcripts even when the provider revision is unchanged", async () => {
 const recent = { ...threads[1]!, id: "recent", updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() };
 let fetched = false, ingested = false;
 const store = {
  async query(sql: string, parameters?: unknown[]) {
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-overlap" }];
   if (sql.startsWith("SELECT provider_revision,content_hash FROM brain_chat_revisions")) return [{ provider_revision: recent.updatedAt!, content_hash: "stale-normalized-content" }];
   if (sql.startsWith("SELECT count(*) AS count FROM brain_chat_failures")) return [{ count: 0 }];
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [recent], complete: true }; },
  async getConversation() { fetched = true; return { provider: "claude", sourceId: recent.id, sourcePath: recent.url, title: recent.title, messages: [{ role: "assistant", text: "late edit" }], redactions: 0, fingerprint: "late-edit" }; },
 };
 const job: BrainJob = {
  id: "job-overlap", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-overlap", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 await chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-overlap", readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async () => { ingested = true; return { documentId: "document-overlap", action: "updated" } as never; },
 })(job);
 expect(fetched).toBe(true);
 expect(ingested).toBe(true);
});


test("authentication and browser challenges stop sync without creating permanent item failures", async () => {
 for (const code of ["auth_required", "challenge"] as const) {
  const statements: string[] = [], job: BrainJob = {
   id: "job-connection-error-" + code, tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
   payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-connection-error-" + code, full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
   availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
  };
  const store = {
   async query(sql: string) {
    statements.push(sql);
    if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
    if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at")) return [{ id: job.id }];
    if (sql.startsWith("SELECT status FROM brain_jobs")) return [{ status: "running", worker_id: "worker-connection-error" }];
    return [];
   },
  } as unknown as BrainStore;
  const reader: ChatReader = {
   provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
   async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
   async list() { return { items: [threads[0]!], complete: true }; },
   async getConversation() { throw new ChatReaderError(code, "interactive browser action required", false); },
  };
  const handler = chatSourceSyncHandler({ stateRoot: "/managed",
   store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-connection-error", readerFor: () => reader,
   withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  });
  await expect(handler(job)).rejects.toMatchObject({ code });
  expect(statements.some((sql) => sql.startsWith("INSERT INTO brain_chat_failures"))).toBe(false);
  expect(statements.some((sql) => sql.startsWith("UPDATE brain_chat_connections SET health=$3"))).toBe(true);
 }
});

test("previous auth and challenge failures become retryable after the user reconnects", async () => {
 const statements: string[] = []; let ingested = false;
 const store = {
  async query(sql: string) {
   statements.push(sql);
   if (sql.startsWith("SELECT id,provider,account_label,workspace_id,health FROM brain_chat_connections")) return [{ id: "connection-1", provider: "claude", profile_path: "/private/profile", account_label: "owner@example.test", workspace_id: "org-1", health: "connected" }];
   if (sql.startsWith("UPDATE brain_jobs SET lease_expires_at") || sql.startsWith("UPDATE brain_jobs SET progress")) return [{ id: "job-reconnected" }];
   if (sql.startsWith("SELECT error_code,retryable,next_attempt_at")) return [{ error_code: "auth_required", retryable: false, next_attempt_at: null, provider_revision: threads[0]!.updatedAt ?? null, reader_version: "fixture-v1" }];
   if (sql.startsWith("SELECT count(*) AS count FROM brain_chat_failures")) return [{ count: 0 }];
   return [];
  },
  async transaction<T>(action: (transaction: BrainStore) => Promise<T>) { return action(this as unknown as BrainStore); },
 } as unknown as BrainStore;
 const reader: ChatReader = {
  provider: "claude", version: "fixture-v1", liveAcceptanceVerified: true,
  async verifyAccount() { return { account: "owner@example.test", workspaces: [{ id: "org-1", label: "Personal" }] }; },
  async list() { return { items: [threads[0]!], complete: true }; },
  async getConversation(_command, _target, thread) { return { provider: "claude", sourceId: thread.id, sourcePath: thread.url, title: thread.title, messages: [{ role: "user", text: "reconnected" }], redactions: 0, fingerprint: "reconnected" }; },
 };
 const job: BrainJob = {
  id: "job-reconnected", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "claude", runId: "run-reconnected", full: false, cursor: { phase: "active", page: "org-1:" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 };
 await chatSourceSyncHandler({ stateRoot: "/managed",
  store, repository: { getIdentity: async () => ({ brainId: "brain-1" }) } as BrainRepository, workerId: "worker-reconnected", readerFor: () => reader,
  withBrowser: async (_connection, _scheduled, action) => action(async (method) => method === "Target.getTargets" ? { targetInfos: [target] } : {}),
  ingest: async () => { ingested = true; return { documentId: "reconnected-document", action: "created" } as never; },
 })(job);
 expect(ingested).toBe(true);
 expect(statements.some((sql) => sql.startsWith("UPDATE brain_chat_failures SET resolved_at=now()"))).toBe(true);
});

test("chat source worker rejects malformed provider cursors before any browser or store access", async () => {
 const job = {
  id: "job-invalid-cursor", tenantId: "local", type: "chat-source-sync", status: "running", priority: 0, attempts: 1, maxAttempts: 8,
  payload: { brainId: "brain-1", connectionId: "connection-1", provider: "chatgpt", runId: "run-invalid-cursor", full: false, cursor: { phase: "active", page: "not-an-offset" }, limit: 100 },
  availableAt: new Date().toISOString(), dependencyIds: [], dependencyFailurePolicy: "cancel",
 } as unknown as BrainJob;
 const handler = chatSourceSyncHandler({ stateRoot: "/managed",
  store: { async query() { throw new Error("store must not be touched"); } } as unknown as BrainStore,
  repository: { getIdentity: async () => { throw new Error("repository must not be touched"); } } as unknown as BrainRepository,
  workerId: "worker-invalid-cursor",
 });
 await expect(handler(job)).rejects.toMatchObject({ code: "invalid_chat_sync_job" });
});
