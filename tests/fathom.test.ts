import { describe, expect, test } from "bun:test";
import { FathomClient, FathomApiError, fathomRecordingId, renderFathomMeeting } from "../src/sources/fathom";
import { syncFathom, readFathomCheckpoint } from "../src/brain/fathom-sync";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Fathom connector", () => {
 test("paginates meetings and sends key only in the authorization header", async () => {
  const calls: string[] = [];
  const client = new FathomClient("secret", async (input, init) => {
   calls.push(String(input)); expect(new Headers(init?.headers).get("X-Api-Key")).toBe("secret");
   return new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200 });
  });
  await client.meetings("cursor");
  expect(new URL(calls[0]!).pathname).toBe("/external/v1/meetings");
  expect(calls[0]).toContain("cursor=cursor");
  expect(calls[0]).toContain("include_transcript=true");
 });
 test("classifies revoked key and rate limit responses without leaking response bodies", async () => {
  const client = new FathomClient("key", async () => new Response("sensitive", { status: 429, headers: { "retry-after": "2" } }));
  try { await client.meetings(); throw new Error("expected API failure"); }
  catch (error) { expect(error).toBeInstanceOf(FathomApiError); expect((error as FathomApiError).retryable).toBe(true); expect((error as Error).message).not.toContain("sensitive"); }
 });
 test("renders speaker timestamps and stable numeric recording IDs", () => {
  expect(fathomRecordingId(123)).toBe("123");
  expect(() => fathomRecordingId("../x")).toThrow();
  const page = renderFathomMeeting({ recording_id: 123, title: "Planning", share_url: "https://fathom.video/share/123", default_summary: { markdown_formatted: "Decision notes" }, action_items: [{ description: "Ship the change" }], transcript: [{ timestamp: "00:01:03", speaker: { display_name: "Ada" }, text: "ship the change" }] });
  expect(page).toContain("- **Source:** https://fathom.video/share/123"); expect(page).toContain("## Summary"); expect(page).toContain("## Action items");
  expect(page).toContain("00:01:03 Ada"); expect(page).toContain("ship the change");
 });
 test("resumes a durable pagination checkpoint and reconciles equal-timestamp transcript edits without losing notes", async () => {
  const root = await mkdtemp(join(tmpdir(), "manas-fathom-resume-"));
  try {
   const pages = new Map<string, string>(); let writes = 0, transcript = "first", callCount = 0;
   const repository = {
    getPage: async (path: string) => pages.has(path) ? { content: pages.get(path)! } : undefined,
    listPages: async () => [...pages.keys()].map(path => ({ path, revision: String(writes) })),
    putPage: async (path: string, content: string) => { pages.set(path, content); writes++; },
   } as never;
   const client = new FathomClient("key", async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/transcript")) return new Response(JSON.stringify({ transcript: [] }));
    callCount++;
    const cursor = url.searchParams.get("cursor");
    const meeting = { recording_id: cursor ? 2 : 1, title: "Same time", recording_start_time: "2025-01-01T00:00:00Z", transcript: [{ timestamp: "00:00:01", speaker: { display_name: "A" }, text: cursor ? "second" : transcript }] };
    return new Response(JSON.stringify({ items: [meeting], next_cursor: cursor ? null : "next" }));
   });
   const partial = await syncFathom({ client, repository, archiveRoot: root, maxPages: 1 });
   expect(partial.hasMore).toBe(true);
   const cursor = await readFathomCheckpoint(root); expect(cursor).toBe("next");
   await syncFathom({ client, repository, archiveRoot: root, cursor });
   const path = "meetings/fathom/1.md", content = pages.get(path)!;
   pages.set(path, content + "\nPersonal notes stay here.\n");
   transcript = "edited at the same time";
   await syncFathom({ client: new FathomClient("key", async () => new Response(JSON.stringify({ items: [{ recording_id: 1, title: "Same time", recording_start_time: "2025-01-01T00:00:00Z", transcript: [{ timestamp: "00:00:01", speaker: { display_name: "A" }, text: transcript }] }], next_cursor: null }))), repository, archiveRoot: root });
   expect(pages.get(path)).toContain("edited at the same time");
   expect(pages.get(path)).toContain("Personal notes stay here.");
   const before = writes;
   await syncFathom({ client: new FathomClient("key", async () => new Response(JSON.stringify({ items: [{ recording_id: 1, title: "Same time", recording_start_time: "2025-01-01T00:00:00Z", transcript: [{ timestamp: "00:00:01", speaker: { display_name: "A" }, text: transcript }] }], next_cursor: null }))), repository, archiveRoot: root });
   expect(writes).toBe(before);
   expect(callCount).toBeGreaterThan(0);
  } finally { await rm(root, { recursive: true, force: true }); }
 });
 test("imports full pagination and leaves unchanged pages untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "manas-fathom-"));
  try {
   let puts = 0, requests = 0;
   const repository = {
    getPage: async () => undefined,
    listPages: async () => [],
    putPage: async () => { puts++; },
   } as never;
   const client = new FathomClient("key", async (input) => {
    requests++;
    const url = new URL(String(input));
    const item = { recording_id: requests, title: "Meeting " + requests, transcript: [{ timestamp: "00:00:01", speaker: { display_name: "Speaker" }, text: "unique phrase" }] };
    return new Response(JSON.stringify({ items: [item], next_cursor: requests === 1 ? "next" : null }), { status: 200 });
   });
   const result = await syncFathom({ client, repository, archiveRoot: root });
   expect(result.scanned).toBe(2); expect(result.imported).toBe(2); expect(puts).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }); }
 });
 test("dry-run previews changes without writing archive files or meeting pages", async () => {
  const root = await mkdtemp(join(tmpdir(), "manas-fathom-dry-run-")); let puts = 0;
  try {
   const repository = { listPages: async () => [], getPage: async () => undefined, putPage: async () => { puts++; } } as never;
   const client = new FathomClient("key", async () => Response.json({ items: [{ recording_id: 37, title: "Preview only", transcript: [{ timestamp: "00:00:01", speaker: { display_name: "A" }, text: "preview phrase" }] }], next_cursor: null }));
   const result = await syncFathom({ client, repository, archiveRoot: root, dryRun: true });
   expect(result.imported).toBe(1); expect(puts).toBe(0);
   expect(await stat(join(root, "fathom")).catch(() => undefined)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
 });
});

test("recording downloads stream audio-only media atomically and never persist signed URLs", async () => {
 const { downloadFathomRecording } = await import("../src/brain/fathom-downloads");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-download-"));
 try {
  const seen: string[] = [];
  const client = new FathomClient("private-key", async (input, init) => {
   const url = new URL(String(input)); seen.push(url.toString());
   if (url.pathname.endsWith("/download")) {
    expect(init?.method).toBe("POST"); expect(init?.body).toBe("{}");
    return Response.json({ download_id: "dl_1", recording_id: 42, status: "completed", audio: { url: "https://media.fathom.ai/signed-audio?secret=one", content_type: "audio/mpeg", expires_at: "2099-01-01T00:00:00Z" } }, { status: 202 });
   }
   expect(new Headers(init?.headers).get("X-Api-Key")).toBeNull();
   return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
  });
  const result = await downloadFathomRecording({ client, archiveRoot: root, recordingId: "42" });
  const { hasFathomRecording } = await import("../src/brain/fathom-downloads");
  expect(await hasFathomRecording(root, "42")).toBe(true);
  expect(result.files[0]).toEndWith("recording-audio.mp3");
  expect(await Bun.file(result.files[0]!).arrayBuffer()).toEqual(new Uint8Array([1, 2, 3]).buffer);
  const files = await (await import("node:fs/promises")).readdir(join(root, "fathom", (await import("../src/sources/fathom")).fathomSourceId(), "42"));
  expect(files.some(name => name.endsWith(".tmp"))).toBe(false);
  expect(JSON.stringify(files)).not.toContain("secret=one"); expect(seen.some(url => url.includes("secret=one"))).toBe(true);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("refreshes expired recording URLs and supports separate video and audio assets", async () => {
 const { downloadFathomRecording } = await import("../src/brain/fathom-downloads");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-refresh-")); let requests = 0;
 try {
  const client = new FathomClient("key", async input => {
   const url = new URL(String(input));
   if (url.pathname.endsWith("/download")) {
    requests++;
    return Response.json({ download_id: "dl_" + requests, recording_id: 8, status: "completed", video: { url: `https://media.fathom.ai/video?generation=${requests}`, content_type: "video/mp4", expires_at: "2099-01-01T00:00:00Z" } }, { status: 202 });
   }
   if (url.searchParams.get("generation") === "1") return new Response("expired", { status: 403 });
   return new Response(new Uint8Array([4, 5]), { headers: { "content-type": "video/mp4" } });
  });
  const result = await downloadFathomRecording({ client, archiveRoot: root, recordingId: "8" });
  expect(requests).toBe(2); expect(result.files).toHaveLength(1); expect(result.files[0]).toEndWith("recording-video.mp4");
 } finally { await rm(root, { recursive: true, force: true }); }
});


test("download failures remove temporary media and permission errors remain distinguishable", async () => {
 const { downloadFathomRecording } = await import("../src/brain/fathom-downloads");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-interrupt-"));
 try {
  const client = new FathomClient("key", async input => {
   const url = new URL(String(input));
   if (url.pathname.endsWith("/download")) return Response.json({ download_id: "dl_x", recording_id: 9, status: "completed", video: { url: "https://media.fathom.ai/fail", content_type: "video/mp4" } }, { status: 202 });
   let sent = false; return new Response(new ReadableStream({ pull(controller) { if (sent) controller.error(new Error("interrupted")); else { sent = true; controller.enqueue(new Uint8Array([1, 2])); } } }));
  });
  await expect(downloadFathomRecording({ client, archiveRoot: root, recordingId: "9" })).rejects.toThrow();
  const dir = join(root, "fathom", (await import("../src/sources/fathom")).fathomSourceId(), "9");
  expect((await (await import("node:fs/promises")).readdir(dir)).filter(name => name.endsWith(".tmp"))).toHaveLength(0);
  const forbidden = new FathomClient("key", async () => new Response("permission denied", { status: 403 }));
  await expect(downloadFathomRecording({ client: forbidden, archiveRoot: root, recordingId: "10" })).rejects.toMatchObject({ code: "authorization_failed", status: 403 });
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("recording downloads default off and persist owner-only local settings", async () => {
 const { readFathomSettings, writeFathomSettings } = await import("../src/brain/fathom-settings");
 const { stat } = await import("node:fs/promises");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-settings-"));
 try {
  expect(await readFathomSettings(root)).toEqual({ downloadRecordings: false });
  await writeFathomSettings(root, { downloadRecordings: true });
  expect(await readFathomSettings(root)).toEqual({ downloadRecordings: true });
  expect((await stat(join(root, "fathom", "settings.json"))).mode & 0o777).toBe(0o600);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("Fathom Keychain keeps the API key out of command arguments and supports idempotent removal", async () => {
 const { MacFathomCredentialStore } = await import("../src/sources/fathom-keychain");
 let saved: string | undefined; const commands: string[] = [];
 const credentials = new MacFathomCredentialStore(async input => {
  commands.push(input);
  if (input.startsWith("add-generic-password")) { saved = input.match(/-w ([A-Za-z0-9+/=]+)/)?.[1]; return { code: saved ? 0 : 1, stdout: saved ?? "" }; }
  if (input.startsWith("find-generic-password")) return saved ? { code: 0, stdout: saved } : { code: 44, stdout: "" };
  if (input.startsWith("delete-generic-password")) { saved = undefined; return { code: 0, stdout: "" }; }
  return { code: 1, stdout: "" };
 });
 const key = "fth_secret_key_for_test";
 await credentials.put(key); expect(await credentials.get()).toBe(key);
 expect(commands.every(command => !command.includes(key))).toBe(true);
 expect(commands.some(command => command.includes(Buffer.from(key).toString("base64")))).toBe(true);
 await credentials.remove(); await credentials.remove();
 await expect(credentials.get()).rejects.toMatchObject({ code: "credential_not_found", retryable: false });
});

test("delayed transcripts remain eligible on later complete scans", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-delayed-")); let transcriptReady = false, writes = 0;
 try {
  const repository = { getPage: async () => undefined, listPages: async () => [], putPage: async () => { writes++; } } as never;
  const client = new FathomClient("key", async input => {
   const url = new URL(String(input));
   if (url.pathname.endsWith("/transcript")) return transcriptReady ? Response.json({ transcript: [{ timestamp: "00:00:03", speaker: { display_name: "Guest" }, text: "later available" }] }) : new Response("not ready", { status: 404 });
   return Response.json({ items: [{ recording_id: 70, title: "Delayed", transcript: [] }], next_cursor: null });
  });
  const first = await syncFathom({ client, repository, archiveRoot: root });
  expect(first.transcriptPending).toBe(1); expect(first.failed).toBe(0);
  transcriptReady = true;
  const second = await syncFathom({ client, repository, archiveRoot: root });
  expect(second.transcriptPending).toBe(0); expect(writes).toBe(2);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("owner catalog disconnect disables schedules and cancels sync and recording jobs", async () => {
 const { BrainRepository } = await import("../src/brain/repository");
 const { openPgliteBrainStore } = await import("../src/brain/store");
 const { createFullOperationRegistry } = await import("../src/brain/operation-catalog");
 const { enqueueJob } = await import("../src/brain/jobs");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-catalog-"));
 const repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore(join(root, "store"));
 try {
  await repository.initialize(); const brainId = (await repository.getIdentity()).brainId;
  let credentialRemovals=0;
  const credentials={async put(_key:string){},async get(){return "test-key";},async remove(){credentialRemovals++;}};
  const registry = createFullOperationRegistry({ repository, store, stateRoot: root, fathomCredentials:credentials });
  const owner = { scope: "admin" as const, tenantId: "local", brainId, principal: "fathom-test" };
  await registry.execute(owner, "jobs.schedule", { type: "fathom-source-sync", payload: {}, intervalSeconds: 86400, nextRunAt: new Date(Date.now() + 86400000).toISOString() });
  await enqueueJob(store, { type: "fathom-source-sync", payload: {} });
  await enqueueJob(store, { type: "fathom-recording-download", payload: { recordingId: "42" } });
  await store.query("UPDATE brain_jobs SET status='failed',progress=$1::jsonb WHERE type='fathom-recording-download'", [JSON.stringify({ permissionFailure: true })]);
  const status = await registry.execute(owner, "fathom.status", {}) as { downloads: { failed: { count: number; permissionFailures: number } } };
  expect(status.downloads.failed).toEqual({ count: 1, permissionFailures: 1 });
  await registry.execute(owner, "fathom.disconnect", {});
  expect(credentialRemovals).toBe(1);
  const schedules = await store.query<{ enabled: boolean }>("SELECT enabled FROM brain_job_schedules WHERE type='fathom-source-sync'");
  const jobs = await store.query<{ status: string }>("SELECT status FROM brain_jobs WHERE type IN ('fathom-source-sync','fathom-recording-download') ORDER BY type");
  expect(schedules[0]?.enabled).toBe(false); expect(jobs.map(job => job.status)).toEqual(["failed", "cancelled"]);
  await expect(registry.execute({ ...owner, scope: "read" }, "fathom.disconnect", {})).rejects.toThrow();
  expect(credentialRemovals).toBe(1);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("repository revision conflicts keep concurrent meeting edits intact", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-conflict-")); let revision = "r1", page = "<!-- brain:managed:start -->\nold transcript\n<!-- brain:managed:end -->\n\n## Notes\nowner note\n", puts = 0;
 try {
  const repository = {
   listPages: async () => [{ path: "meetings/fathom/5.md", revision }],
   getPage: async () => { revision = "r2"; page += "concurrent edit\n"; return { content: page }; },
   putPage: async (_path: string, _content: string, expected: string) => { puts++; if (expected !== revision) throw new Error("revision conflict"); },
  } as never;
  const client = new FathomClient("key", async () => Response.json({ items: [{ recording_id: 5, title: "changed", transcript: [{ timestamp: "00:00:01", speaker: { display_name: "A" }, text: "new transcript" }] }], next_cursor: null }));
  const result = await syncFathom({ client, repository, archiveRoot: root });
  expect(result.failed).toBe(1); expect(puts).toBe(1); expect(page).toContain("concurrent edit"); expect(page).toContain("owner note");
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("daily transcript reconciliation retains links to archived local recordings", async () => {
 const { mkdir, writeFile } = await import("node:fs/promises");
 const { fathomSourceId } = await import("../src/sources/fathom");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-media-link-"));
 try {
  const directory = join(root, "fathom", fathomSourceId(), "88"); await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "recording-video.mp4"), new Uint8Array([1]));
  await writeFile(join(directory, "recording-complete.json"), JSON.stringify({ files: ["recording-video.mp4"] }));
  const pages = new Map<string, string>(), repository = {
   root: join(root, "brain"), listPages: async () => [...pages.keys()].map(path => ({ path, revision: "1" })),
   getPage: async (path: string) => pages.has(path) ? { content: pages.get(path)! } : undefined,
   putPage: async (path: string, content: string) => { pages.set(path, content); },
  } as never;
  const client = new FathomClient("key", async () => Response.json({ items: [{ recording_id: 88, title: "Media call", transcript: [{ timestamp: "00:00:02", speaker: { display_name: "A" }, text: "local recording attached" }] }], next_cursor: null }));
  await syncFathom({ client, repository, archiveRoot: root });
  expect(pages.get("meetings/fathom/88.md")).toContain("[Local video]");
  expect(pages.get("meetings/fathom/88.md")).toContain("recording-video.mp4");
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("full transcript-only phrases are retrievable lexically and with configured local embeddings", async () => {
 const { BrainRepository } = await import("../src/brain/repository");
 const { openPgliteBrainStore } = await import("../src/brain/store");
 const { indexBrainRepositoryIsolated, searchBrainRepository, searchHybridBrainRepository } = await import("../src/brain/pglite-indexer");
 const { indexLocalEmbeddings } = await import("../src/brain/local-embeddings");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-retrieval-"));
 const repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore(join(root, "projection"));
 try {
  await repository.initialize(); const identity = await repository.getIdentity();
  const transcriptOnly = "quartz lantern protocol seven";
  await repository.putPage("meetings/fathom/101.md", `# Planning\n\n## Transcript\n\n- **00:02:14 Rowan:** ${transcriptOnly}\n`, undefined, { type: "fathom:personal", externalId: "101" });
  await indexBrainRepositoryIsolated(store, repository);
  expect((await searchBrainRepository(store, transcriptOnly, 10, identity.brainId))[0]?.path).toBe("meetings/fathom/101.md");
  const provider = { model: { id: "fathom-test-local", fingerprint: "fathom-test-local-v1", dimensions: 2 }, embed: async (texts: string[]) => texts.map(() => [1, 0]) };
  await indexLocalEmbeddings(store, provider, 32, { tenantId: "local", brainId: identity.brainId });
  const semantic = await searchHybridBrainRepository(store, transcriptOnly, { mode: "semantic", limit: 10, brainId: identity.brainId, embeddingProvider: provider });
  expect(semantic[0]?.path).toBe("meetings/fathom/101.md");
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("the persisted daily schedule materializes once per due interval", async () => {
 const { openPgliteBrainStore } = await import("../src/brain/store");
 const { materializeDueSchedules, enqueueJob } = await import("../src/brain/jobs");
 const store = await openPgliteBrainStore();
 try {
  const now = new Date("2026-10-22T12:00:00.000Z");
  await store.query("INSERT INTO brain_job_schedules(id,tenant_id,type,payload,interval_seconds,next_run_at,enabled) VALUES('fathom-daily','local','fathom-source-sync','{}'::jsonb,86400,$1,true)", [now.toISOString()]);
  const first = await materializeDueSchedules(store, "local", now, "fathom-test-scheduler");
  const second = await materializeDueSchedules(store, "local", now, "fathom-test-scheduler");
  expect(first).toHaveLength(1); expect(first[0]?.type).toBe("fathom-source-sync"); expect(second).toHaveLength(0);
  const direct = await enqueueJob(store, { type: "fathom-source-sync", payload: {}, idempotencyKey: "one-manual-run" });
  expect(direct.status).toBe("pending");
 } finally { await store.close(); }
});

test("a second scan cannot overlap an active Fathom source scan", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-lock-")); let started!: () => void, release!: () => void;
 const began = new Promise<void>(resolve => { started = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
 try {
  const repository = { listPages: async () => [], getPage: async () => undefined, putPage: async () => {} } as never;
  const client = new FathomClient("key", async () => { started(); await held; return Response.json({ items: [], next_cursor: null }); });
  const first = syncFathom({ client, repository, archiveRoot: root }); await began;
  await expect(syncFathom({ client, repository, archiveRoot: root })).rejects.toThrow("already running");
  release(); await expect(first).resolves.toMatchObject({ scanned: 0, hasMore: false });
 } finally { release(); await rm(root, { recursive: true, force: true }); }
});

test("shared Fathom management validates a key, queues imports, schedules daily work, and disconnects without deleting content", async () => {
 const { connectFathom, configureFathom, disconnectFathom, syncFathomNow } = await import("../src/brain/fathom-management");
 const { openPgliteBrainStore } = await import("../src/brain/store");
 const root = await mkdtemp(join(tmpdir(), "manas-fathom-management-")), store = await openPgliteBrainStore(join(root, "store"));
 let savedKey = "";
 const credentials = { put: async (key: string) => { savedKey = key; }, get: async () => { if (!savedKey) throw Object.assign(new Error("missing"), { code: "credential_not_found" }); return savedKey; }, remove: async () => { savedKey = ""; } };
 const fetcher = async (_input: string | URL | Request, init?: RequestInit) => { expect(["test-key", "operation-key"]).toContain(new Headers(init?.headers).get("X-Api-Key") ?? ""); return Response.json({ items: [], next_cursor: null }); };
 const dependencies = { store, stateRoot: join(root, "state"), credentials, fetcher };
 try {
  const connected = await connectFathom(dependencies, { apiKey: " test-key ", initialImport: true, dailySync: false, downloadRecordings: false });
  expect(connected).toMatchObject({ connected: true, initialImportQueued: true, dailySync: { enabled: false, nextRunAt: null } });
  expect(JSON.stringify(connected)).not.toContain("test-key");
  expect(savedKey).toBe("test-key");
  expect(await store.query("SELECT id FROM brain_jobs WHERE type='fathom-source-sync' AND status='pending'")).toHaveLength(1);
  expect(await store.query("SELECT id FROM brain_job_schedules WHERE type='fathom-source-sync' AND enabled=true")).toHaveLength(0);
  expect(await configureFathom(dependencies, { dailySync: true, downloadRecordings: true })).toMatchObject({ dailySync: { enabled: true }, downloadRecordings: true });
  expect(await store.query("SELECT id FROM brain_job_schedules WHERE type='fathom-source-sync' AND enabled=true")).toHaveLength(1);
  expect((await syncFathomNow(dependencies)).status).toBe("pending");
  const { BrainRepository } = await import("../src/brain/repository");
  const { createFullOperationRegistry } = await import("../src/brain/operation-catalog");
  const repository = new BrainRepository(join(root, "brain")); await repository.initialize();
  const registry = createFullOperationRegistry({ repository, store, stateRoot: dependencies.stateRoot, fathomCredentials: credentials, fathomFetcher: fetcher });
  const owner = { scope: "admin" as const, tenantId: "local", brainId: (await repository.getIdentity()).brainId, principal: "fathom-owner" };
  const operationResult = await registry.execute(owner, "fathom.connect", { apiKey: "operation-key", initialImport: false, dailySync: false, downloadRecordings: false });
  expect(JSON.stringify(operationResult)).not.toContain("operation-key");
  expect(await registry.execute(owner, "fathom.sync-now", {})).toMatchObject({ status: "pending" });
  await registry.execute(owner, "fathom.configure", { dailySync: true });
  await expect(registry.execute({ ...owner, scope: "read" }, "fathom.configure", { dailySync: false })).rejects.toThrow();
  await registry.execute(owner, "fathom.disconnect", {});
  expect(await disconnectFathom(dependencies)).toMatchObject({ disconnected: true, futureWorkCancelled: true, importedContentRetained: true });
  expect(savedKey).toBe("");
  expect(await store.query("SELECT id FROM brain_job_schedules WHERE type='fathom-source-sync' AND enabled=true")).toHaveLength(0);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
