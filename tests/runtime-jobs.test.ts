import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { defaultConfig } from "../src/config";
import { createBrainEngine } from "../src/engine";
import { createRuntimeJobHandlers } from "../src/brain/runtime-jobs";
import { enqueueJob, runOneJob, listJobs } from "../src/brain/jobs";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const unscheduledConfig = () => defaultConfig({ MANAS_STATE: join(tmpdir(), "manas-runtime-jobs-no-schedule") });
async function fixture() {
 const root = await mkdtemp(join(tmpdir(), "manas-runtime-jobs-")); roots.push(root);
 const config = defaultConfig({ MANAS_STATE: join(root, "state"), MANAS_ARCHIVE: join(root, "archive") });
 const engine = await createBrainEngine({ config, repositoryRoot: join(root, "brain"), storePath: join(root, "store") });
 execFileSync("git", ["-C", engine.repository.root, "config", "user.name", "Test"]);
 execFileSync("git", ["-C", engine.repository.root, "config", "user.email", "test@example.invalid"]);
 await engine.repository.putPage("notes/start.md", "Canonical evidence.");
 const handlers = createRuntimeJobHandlers({ store: engine.store!, repository: engine.repository, providers: engine.providers, config, workerId: "test-worker" });
 return { root, engine, handlers };
}
test("local coding-session jobs import discovered sessions into the canonical brain", async () => {
 const { root, engine } = await fixture();
 try {
  const sessionRoot = join(root, "codex-sessions");
  await mkdir(join(sessionRoot, "sessions"), { recursive: true });
  await writeFile(join(sessionRoot, "sessions", "one.jsonl"), [
   JSON.stringify({ type: "session_meta", payload: { id: "runtime-local-session", cwd: root } }),
   JSON.stringify({ type: "ai-title", aiTitle: "Runtime local session" }),
   JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Durable local session evidence" } }),
  ].join("\n") + "\n");
  const brainId = (await engine.repository.getIdentity()).brainId;
  const job = await enqueueJob(engine.store!, { type: "local-chat-sync", payload: { brainId, provider: "codex" } });
  const handlers = createRuntimeJobHandlers({ store: engine.store!, repository: engine.repository, providers: engine.providers, config: engine.config, workerId: "local-chat-test", localChatRoots: { codex: sessionRoot } });
  expect(await runOneJob(engine.store!, "local-chat-test", handlers)).toMatchObject({ status: "complete" });
  const pages = await engine.repository.listPages();
  expect(pages.some((page) => page.source?.type === "manas-conversation" && page.source.externalId === "codex:runtime-local-session")).toBe(true);
  expect((await listJobs(engine.store!, 10)).find((item) => item.id === job.id)?.progress).toMatchObject({ phase: "Local session import complete", imported: 1, scanned: 1 });
 } finally { await engine.close(); }
});

test("durable search embedding jobs report chunk progress and finish coverage", async () => {
 const { engine } = await fixture();
 try {
  const { indexBrainRepository } = await import(["..", "src", "brain", "pglite-indexer"].join(String.fromCharCode(47)));
  await engine.repository.putPage("notes/second.md", "A second item for embedding progress.");
  await indexBrainRepository(engine.store!, engine.repository);
  const identity = await engine.repository.getIdentity();
  let jobId = "";
  const observed: Array<{ embedded: number; scanned: number }> = [];
  const embedding = { model: { id: "progress-model", fingerprint: "progress-model", dimensions: 2 }, embed: async (texts: string[]) => { const rows = await engine.store!.query<{ progress: Record<string, unknown> }>("SELECT progress FROM brain_jobs WHERE id=$1", [jobId]); if (typeof rows[0]?.progress?.embedded === "number" && typeof rows[0]?.progress?.scanned === "number") observed.push({ embedded: rows[0].progress.embedded, scanned: rows[0].progress.scanned }); return texts.map(() => [1, 0]); } };
  const handlers = createRuntimeJobHandlers({ store: engine.store!, repository: engine.repository, providers: { ...engine.providers, embedding }, config: engine.config, workerId: "embedding-progress-test" });
  const job = await enqueueJob(engine.store!, { type: "embedding", payload: { repositoryRoot: engine.repository.root, brainId: identity.brainId, modelIdentity: "progress-model", batchSize: 1 }, idempotencyKey: "embedding-progress-test" });
  jobId = job.id;
  expect(await runOneJob(engine.store!, "embedding-progress-test", handlers)).toMatchObject({ status: "complete" });
  const completed = (await listJobs(engine.store!, 10)).find((item) => item.id === job.id)!;
  expect(completed.progress).toMatchObject({ phase: "complete" });
  expect(observed).toEqual(expect.arrayContaining([{ embedded: 0, scanned: expect.any(Number) }, { embedded: 1, scanned: expect.any(Number) }]));
 } finally { await engine.close(); }
});

test("runtime jobs reject foreign repositories, tenants, brains, and managed source impersonation", async () => {
 const { root, engine, handlers } = await fixture();
 try {
  const head = await engine.repository.head();
  const foreign = join(root, "outside"); await symlink(root, foreign);
  for (const [type, payload, tenantId, code] of [
   ["index", { repositoryRoot: foreign }, "local", "job_repository_mismatch"],
   ["index", { brainId: "other" }, "local", "job_scope_mismatch"],
   ["index", {}, "other", "job_scope_mismatch"],
   ["source-synchronization", { sourceId: "manas-memory", documents: [] }, "local", "reserved_source"],
   ["source-synchronization", { sourceId: "google:account:gmail:hash", documents: [] }, "local", "reserved_source"],
  ] as const) {
   const job = await enqueueJob(engine.store!, { type, payload, tenantId });
   await expect(handlers[type]!(job)).rejects.toMatchObject({ code, retryable: false });
  }
  expect(await engine.repository.head()).toBe(head);
 } finally { await engine.close(); }
});
test("projection jobs use the configured repository object and accept only its realpath aliases", async () => {
 const { root, engine, handlers } = await fixture();
 try {
  let snapshots = 0;
  const snapshot = engine.repository.snapshot.bind(engine.repository);
  engine.repository.snapshot = async (...args) => { snapshots++; return snapshot(...args); };
  const alias = join(root, "brain-alias"); await symlink(engine.repository.root, alias);
  await enqueueJob(engine.store!, { type: "index", payload: { repositoryRoot: alias } });
  expect(await runOneJob(engine.store!, "test-worker", handlers)).toMatchObject({ status: "complete" });
  expect(snapshots).toBeGreaterThan(0);
  const brainId = (await engine.repository.getIdentity()).brainId;
  expect(await engine.store!.query("SELECT brain_id, git_commit FROM brain_active_projection_runs")).toMatchObject([{ brain_id: brainId, git_commit: await engine.repository.head() }]);
 } finally { await engine.close(); }
});
test("source jobs inherit canonical scope and schedule a projection for that same brain", async () => {
 const { engine, handlers } = await fixture();
 try {
  await enqueueJob(engine.store!, { type: "source-synchronization", payload: { sourceId: "fixture", documents: [{ externalId: "one", suggestedPath: "files/one.md", content: "Imported Juniper evidence.", deleted: false, provenance: { sourceType: "fixture", retrievedAt: "2026-10-21T00:00:00Z" } }] } });
  expect(await runOneJob(engine.store!, "test-worker", handlers)).toMatchObject({ status: "complete" });
  expect((await engine.repository.getPage("files/one.md"))?.content).toContain("Juniper evidence");
  expect(await runOneJob(engine.store!, "test-worker", handlers)).toMatchObject({ type: "projection", status: "complete" });
  const brainId = (await engine.repository.getIdentity()).brainId;
  expect(await engine.store!.query("SELECT brain_id FROM brain_ingestion_runs")).toMatchObject([{ brain_id: brainId }]);
 } finally { await engine.close(); }
});
test("restricted clients cannot schedule owner work, inspect job payloads, cancel it, or run the worker", async () => {
 const { engine } = await fixture();
 try {
  const restricted = { scope: "admin" as const, tenantId: "local", allowedAccessLabels: [] };
  for (const [operation, input] of [
   ["jobs.enqueue", { type: "index", payload: {} }],
   ["jobs.schedule", { type: "index", payload: {}, intervalSeconds: 60 }],
   ["jobs.list", {}], ["jobs.schedules", {}], ["jobs.cancel", { id: "job" }], ["jobs.run-one", {}],
  ] as const) await expect(engine.operations.execute(restricted, operation, input)).rejects.toMatchObject({ code: "owner_access_required" });
  await expect(engine.operations.execute({ scope: "write", tenantId: "local" }, "jobs.enqueue", { type: "index", payload: {} })).rejects.toMatchObject({ code: "insufficient_scope" });
  expect(await engine.store!.query("SELECT id FROM brain_jobs")).toEqual([]);
 } finally { await engine.close(); }
});

test("runtime maintenance aliases scan canonical content instead of echoing supplied findings", async () => {
 const { engine, handlers } = await fixture();
 try {
  await engine.repository.putPage("notes/second.md", "Canonical evidence.");
  await enqueueJob(engine.store!, { type: "dream-maintenance", payload: { findings: ["invented assertion"], facts: [{ subject: "forged", predicate: "owns", object: "everything" }] } });
  expect(await runOneJob(engine.store!, "test-worker", handlers)).toMatchObject({ status: "complete" });
  const listed = await engine.operations.execute({ scope: "admin" }, "maintenance.proposals", {});
  expect(listed).toMatchObject({ items: [{ kind: "duplicate" }] });
  expect(JSON.stringify(listed)).not.toContain("invented assertion");
  expect(await engine.store!.query("SELECT * FROM brain_facts")).toHaveLength(0);
  const page = (await engine.repository.snapshot()).pages.find((page) => page.source?.type === "manas-maintenance-proposal")!;
  await expect(engine.operations.execute({ scope: "admin" }, "put_page", { path: page.path, content: "erased", expectedHead: await engine.repository.head(), expectedRevision: page.revision })).rejects.toMatchObject({ code: "graph_lifecycle_required" });
 } finally { await engine.close(); }
});

test("runtime meeting preparation and reminder scans use current canonical evidence", async () => {
 const { engine, handlers } = await fixture();
 try {
  const fact = await engine.repository.putPage("notes/meeting.md", "Maya discussed the Juniper proposal.");
  await enqueueJob(engine.store!, { type: "meeting-preparation", payload: { title: "Juniper", participants: ["Maya"] } });
  const result = await runOneJob(engine.store!, "test-worker", handlers);
  expect(result).toMatchObject({ status: "complete" });
  const saved = (await listJobs(engine.store!)).find((job) => job.id === result!.id)!;
  expect(saved.progress).toMatchObject({ freshness: "current" });
  const id = saved.progress!.preparationId as string;
  const brief = await engine.operations.execute({ scope: "admin", principal: "owner" }, "meetings.get", { id });
  expect(brief).toMatchObject({ outcome: "prepared", recentInteractions: [{ documentId: fact.id }] });
  await enqueueJob(engine.store!, { type: "reminders", payload: { reminders: [{ title: "Untrusted supplied reminder" }] } });
  const scan = await runOneJob(engine.store!, "test-worker", handlers);
  expect(scan).toMatchObject({ status: "complete" });
  expect((await listJobs(engine.store!)).find((job) => job.id === scan!.id)?.progress).toMatchObject({ due: 0, notificationsEnabled: false });
  expect(await engine.store!.query("SELECT id FROM brain_admin_action_receipts WHERE action='open-loop-reminder'")).toEqual([]);
 } finally { await engine.close(); }
});

test("long topic labeling yields between windows so projection and embedding work can run", async () => {
 const { engine } = await fixture();
 try {
  let calls=0;
  const page=await engine.repository.putPage("codex/long-label.md",["# Long transcript","","## Transcript","", "Search indexing and vector retrieval. ".repeat(500)].join("\n"),undefined,{type:"manas-conversation",externalId:"codex:long-label",contentHash:"long-label-hash",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",project:"manas"}}});
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"gemma4-long",async generate(){calls++;return JSON.stringify({tags:[`window-${calls}`]});}},embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"embedding-long"},async embed(texts:string[]){return texts.map(()=>[1,0]);}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"long-label-test"});
  const queued=await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"long-label-hash",modelIdentity:"gemma4-long",properties:{source:"codex",contentType:"transcript",project:"manas"}},idempotencyKey:"long-label-window-yield"});
  expect(await runOneJob(engine.store!,"long-label-test",handlers)).toMatchObject({id:queued.id,status:"pending",attempts:0,progress:{topicLabeling:{nextWindow:1}}});
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='labeling'",[page.id])).toEqual([{status:"pending"}]);
  expect(calls).toBe(1);
  expect(await runOneJob(engine.store!,"long-label-test",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"long-label-test",handlers)).toMatchObject({type:"embedding",status:"complete"});
  expect(await runOneJob(engine.store!,"long-label-test",handlers)).toMatchObject({id:queued.id,status:"pending",attempts:0,progress:{topicLabeling:{nextWindow:2}}});
  expect(calls).toBe(2);
 } finally { await engine.close(); }
});

test("backfill resets failed label state to pending when its durable retry is queued", async () => {
 const { engine } = await fixture();
 try {
  const page=await engine.repository.putPage("meetings/fathom/retry-label.md","# Retry label\n\nFathom transcript about product search.",undefined,{type:"fathom:personal-key",externalId:"fathom:retry-label",contentHash:"retry-label-hash",provenance:{sourceType:"fathom:meeting",retrievedAt:new Date().toISOString(),metadata:{provider:"fathom"}}});
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"gemma4-retry",async generate(){return JSON.stringify({tags:["Product Search"]});}}};
  const brainId=(await engine.repository.getIdentity()).brainId;
  await engine.store!.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status,last_error) VALUES ('local',$1,$2,'retry-label-hash','gemma4-retry','labeling','failed','temporary timeout')",[brainId,page.id]);
  const failed=await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"retry-label-hash",modelIdentity:"gemma4-retry",properties:{source:"fathom",contentType:"transcript"}},idempotencyKey:`label:${brainId}:${page.id}:retry-label-hash:gemma4-retry`});
  await engine.store!.query("UPDATE brain_jobs SET status='failed',dead_lettered=true,attempts=8 WHERE id=$1",[failed.id]);
  await enqueueJob(engine.store!,{type:"brain-backfill",payload:{repositoryRoot:engine.repository.root,cursor:"",batchSize:1,modelIdentity:"gemma4-retry"},idempotencyKey:"retry-label-backfill"});
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"retry-label-backfill"});
  expect(await runOneJob(engine.store!,"retry-label-backfill",handlers)).toMatchObject({type:"brain-backfill",status:"complete"});
  expect(await engine.store!.query("SELECT status,last_error FROM brain_document_processing WHERE document_id=$1 AND content_hash='retry-label-hash' AND model_identity='gemma4-retry' AND kind='labeling'",[page.id])).toEqual([{status:"pending",last_error:null}]);
  expect(await engine.store!.query("SELECT status,dead_lettered FROM brain_jobs WHERE type='topic-labeling' AND payload->>'documentId'=$1",[page.id])).toEqual([{status:"pending",dead_lettered:false}]);
 } finally { await engine.close(); }
});

test("yielded topic windows rotate behind same-priority notes", async () => {
 const { engine } = await fixture();
 try {
  const body=["# Long transcript","","## Transcript","", "Search indexing and vector retrieval. ".repeat(500)].join("\n");
  const first=await engine.repository.putPage("codex/long-label-first.md",body,undefined,{type:"manas-conversation",externalId:"codex:long-label-first",contentHash:"long-label-first",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex"}}});
  const second=await engine.repository.putPage("codex/long-label-second.md",body,undefined,{type:"manas-conversation",externalId:"codex:long-label-second",contentHash:"long-label-second",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex"}}});
  const provider={id:"gemma4:31b",fingerprint:"gemma4-fair",async generate(){return JSON.stringify({tags:["Search Systems"]});}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:{...engine.providers,generation:provider},config:unscheduledConfig(),workerId:"fair-label-test"});
  const payload=(documentId:string,contentHash:string)=>({repositoryRoot:engine.repository.root,documentId,contentHash,modelIdentity:"gemma4-fair",properties:{source:"codex",contentType:"transcript"}});
  const firstJob=await enqueueJob(engine.store!,{type:"topic-labeling",priority:30,payload:payload(first.id,"long-label-first"),idempotencyKey:"fair-label-first"});
  const secondJob=await enqueueJob(engine.store!,{type:"topic-labeling",priority:30,payload:payload(second.id,"long-label-second"),idempotencyKey:"fair-label-second"});
  expect(await runOneJob(engine.store!,"fair-label-test",handlers)).toMatchObject({id:firstJob.id,status:"pending",progress:{topicLabeling:{nextWindow:1}}});
  expect(await runOneJob(engine.store!,"fair-label-test",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"fair-label-test",handlers)).toMatchObject({id:secondJob.id,status:"pending",progress:{topicLabeling:{nextWindow:1}}});
 } finally { await engine.close(); }
});

test("topic labeling writes Obsidian properties and leaves embeddings independent of label failures", async () => {
 const { engine } = await fixture();
 try {
  const body="Search indexing and vector retrieval were discussed by Maya.";
  const page=await engine.repository.putPage("codex/labeled.md",["---","title: Labeled chat",'tags: ["personal"]',"---","",body,"","## Notes","Keep this annotation."].join("\n"),undefined,{type:"manas-conversation",externalId:"codex:labelled",contentHash:"source-hash",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",project:"manas"}}});
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"gemma4-test",async generate(){return JSON.stringify({tags:["Search Systems","Vector Retrieval"],businessLabels:["Client/Example Studio","Company/Example Agency","Platform/WordPress"]});}},embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"embedding-test"},async embed(texts:string[]){return texts.map(()=>[1,0]);}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"label-test"});
  await engine.store!.query("INSERT INTO brain_topic_label_cache (tenant_id,brain_id,content_hash,model_identity,tags) VALUES ('local',$1,'source-hash','gemma4-test',$2::jsonb)",[(await engine.repository.getIdentity()).brainId,JSON.stringify(["old-topic-only-cache"])]);

  await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"source-hash",modelIdentity:"gemma4-test",properties:{source:"codex",contentType:"transcript",project:"manas"}}});
  expect(await runOneJob(engine.store!,"label-test",handlers)).toMatchObject({status:"complete",type:"topic-labeling"});
  expect(await runOneJob(engine.store!,"label-test",handlers)).toMatchObject({status:"complete",type:"projection"});
  const labeled=(await engine.repository.getPage(page.path))!.content;
  expect(labeled).toContain('source/codex'); expect(labeled).toContain('project/manas'); expect(labeled).toContain('topic/search-systems'); expect(labeled).toContain('topic/vector-retrieval'); expect(labeled).toContain('"personal"'); expect(labeled).toContain("Keep this annotation.");
  expect(labeled).toContain("client/example-studio"); expect(labeled).toContain("company/example-agency"); expect(labeled).toContain("platform/wordpress");
  const search=await engine.operations.execute({scope:"read",principal:"test",tenantId:"local"},"retrieval.search",{query:"Search indexing vector retrieval",options:{mode:"keyword"}}) as {results:Array<{path:string;metadata?:Record<string,unknown>}>};
  expect(search.results.find(result=>result.path===page.path)?.metadata).toMatchObject({source:"codex",contentType:"transcript",project:"manas",topicTags:["search-systems","vector-retrieval"],businessLabels:["client/example-studio","company/example-agency","platform/wordpress"]});
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='labeling'",[page.id])).toEqual([{status:"complete"}]);
  expect(await engine.store!.query("SELECT tags FROM brain_topic_label_cache WHERE brain_id=$1 AND content_hash='source-hash' AND model_identity='gemma4-test'",[(await engine.repository.getIdentity()).brainId])).toHaveLength(1);
  const fathomPage=await engine.repository.putPage("meetings/fathom/123.md",["# Product planning","","- **Source:** https://fathom.video/share/123","","## Summary","Launch plan.","","## Action items","- Prepare the launch","","## Transcript","- **00:00 Ada:** Let us plan the launch."].join("\n"),undefined,{type:"fathom:personal-key",externalId:"fathom:123",contentHash:"fathom-hash",provenance:{sourceType:"fathom:meeting",retrievedAt:new Date().toISOString(),metadata:{provider:"fathom"}}});
  await enqueueJob(engine.store!,{type:"topic-labeling",priority:200,payload:{repositoryRoot:engine.repository.root,documentId:fathomPage.id,contentHash:"fathom-hash",modelIdentity:"gemma4-test",properties:{source:"fathom",contentType:"transcript",recordingAvailable:false,recordingLinks:[]}}});
  expect(await runOneJob(engine.store!,"label-test",handlers)).toMatchObject({status:"complete",type:"topic-labeling"});
  const labeledFathom=(await engine.repository.getPage(fathomPage.path))!.content;
  expect(labeledFathom).toContain("recording_available: true");
  expect(labeledFathom).toContain('source_url: "https://fathom.video/share/123"');
  expect(labeledFathom).toContain('recording_links: ["https://fathom.video/share/123"]');
  const duplicatePage=await engine.repository.putPage("codex/labeled-duplicate.md",["---","title: Duplicate","---","",body].join("\n"),undefined,{type:"manas-conversation",externalId:"codex:labelled-duplicate",contentHash:"source-hash",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",project:"manas"}}});
  let duplicateModelCalls=0;
  const cachedHandlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:{...providers,generation:{id:"gemma4:31b",fingerprint:"gemma4-test",async generate(){duplicateModelCalls++;throw new Error("cached labels should avoid model inference");}}},config:unscheduledConfig(),workerId:"label-cache-test"});
  await enqueueJob(engine.store!,{type:"topic-labeling",priority:200,payload:{repositoryRoot:engine.repository.root,documentId:duplicatePage.id,contentHash:"source-hash",modelIdentity:"gemma4-test",properties:{source:"codex",contentType:"transcript",project:"manas"}}});
  expect(await runOneJob(engine.store!,"label-cache-test",cachedHandlers)).toMatchObject({status:"complete",type:"topic-labeling"});
  expect(duplicateModelCalls).toBe(0);
  expect((await engine.repository.getPage(duplicatePage.path))!.content).toContain("topic/vector-retrieval");
  expect((await engine.repository.getPage(duplicatePage.path))!.content).toContain("client/example-studio");
  const resumePage=await engine.repository.putPage("codex/label-resume.md","---\ntitle: Resume\n---\n\n"+"x".repeat(7_000),undefined,{type:"manas-conversation",externalId:"codex:label-resume",contentHash:"resume-hash",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex"}}});
  const resumePrompts:string[]=[];
  const resumeHandlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:{...providers,generation:{id:"gemma4:31b",fingerprint:"gemma4-resume",async generate(prompt){resumePrompts.push(prompt);return JSON.stringify({tags:["Later Window"]});}}},config:unscheduledConfig(),workerId:"label-resume-test"});
  await enqueueJob(engine.store!,{type:"topic-labeling",priority:250,payload:{repositoryRoot:engine.repository.root,documentId:resumePage.id,contentHash:"resume-hash",modelIdentity:"gemma4-resume",properties:{source:"codex",contentType:"transcript"}}});
  const resumeJob=(await listJobs(engine.store!)).find(job=>job.type==="topic-labeling"&&job.payload&&typeof job.payload==="object"&&(job.payload as {documentId?:string}).documentId===resumePage.id)!;
  await engine.store!.query("UPDATE brain_jobs SET progress=$2::jsonb WHERE id=$1",[resumeJob.id,JSON.stringify({topicLabeling:{version:2,businessLabels:["company/example-agency"],businessCounts:{"company/example-agency":1},contentHash:"resume-hash",modelIdentity:"gemma4-resume",nextWindow:1,tags:["earlier-topic"]}})]);
  expect(await runOneJob(engine.store!,"label-resume-test",resumeHandlers)).toMatchObject({status:"complete",type:"topic-labeling"});
  expect((await engine.repository.getPage(resumePage.path))!.content).toContain("company/example-agency");
  expect(resumePrompts).toHaveLength(1); expect(resumePrompts[0]).toContain("Window 2 of 2:");
  expect((await engine.repository.getPage(resumePage.path))!.content).toContain("topic/earlier-topic");
  expect((await engine.repository.getPage(resumePage.path))!.content).toContain("topic/later-window");
  const savedResume=(await listJobs(engine.store!)).find(job=>job.id===resumeJob.id)!;
  expect(savedResume.progress?.topicLabeling).toMatchObject({nextWindow:2,tags:["earlier-topic","later-window"]});
  const index=await Bun.file(join(engine.repository.root,"Brain Index.md")).text(); expect(index).toContain("By topic"); expect(index).toContain("search-systems");
  for(let index=0;index<5;index++) await runOneJob(engine.store!,"label-test",handlers);
  const failingPage=await engine.repository.putPage("codex/label-failure.md","---\n---\n\nLexical search remains useful.",undefined,{type:"manas-conversation",externalId:"codex:label-failure",contentHash:"source-hash-failure",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex"}}});
  const failingHandlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:{...providers,generation:{id:"gemma4:31b",fingerprint:"gemma4-fail",async generate(){throw new Error("local model temporarily unavailable");}}},config:unscheduledConfig(),workerId:"label-fail-test"});
  await enqueueJob(engine.store!,{type:"topic-labeling",priority:200,payload:{repositoryRoot:engine.repository.root,documentId:failingPage.id,contentHash:"source-hash-failure",modelIdentity:"gemma4-fail",properties:{source:"codex",contentType:"transcript"}}});
  await expect(runOneJob(engine.store!,"label-fail-test",failingHandlers)).rejects.toThrow("local model temporarily unavailable");
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='labeling'",[failingPage.id])).toEqual([{status:"pending"}]);
  expect((await engine.repository.getPage(failingPage.path))!.content).toContain("source/codex");
  expect(await engine.store!.query("SELECT id FROM brain_jobs WHERE type='embedding' AND payload->>'documentId'=$1 AND status='pending'",[failingPage.id])).toHaveLength(1);
  for(let attempt=0;attempt<30;attempt++) {
   await runOneJob(engine.store!,"label-fail-test",failingHandlers);
   const embeddingStatus=await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[failingPage.id]);
   if(embeddingStatus[0]?.status==="complete") break;
  }
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[failingPage.id])).toEqual([{status:"complete"}]);
 } finally { await engine.close(); }
}, 15_000);

test("backfill applies source properties and embeds before unavailable topic inference while preserving edits", async () => {
 const { engine } = await fixture();
 try {
  const content='---\ntags: ["personal", "topic/search"]\nmanas_generated_tags: ["topic/search"]\n---\n# Existing transcript\n\nSearch indexing evidence.\n\n## Notes\nKeep my annotation.';
  const page=await engine.repository.putPage("codex/backfill-independent.md",content,undefined,{type:"manas-conversation",externalId:"codex:backfill-independent",contentHash:"backfill-source",visibilityLabels:["private"],updatedAt:"2025-01-01T00:00:00Z",provenance:{sourceType:"conversation:codex",retrievedAt:"2025-01-01T00:00:00Z",metadata:{provider:"codex",project:"manas"}}});
  let generationCalls=0;
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"backfill-label-model",async generate(){generationCalls++;throw new Error("model unavailable");}},embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"backfill-embedding-model"},async embed(texts:string[]){return texts.map(()=>[1,0]);}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"backfill-independent"});
  const payload={repositoryRoot:engine.repository.root,cursor:"",batchSize:10,modelIdentity:"backfill-label-model"};
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload,idempotencyKey:"independent-backfill"});
  expect(await runOneJob(engine.store!,"backfill-independent",handlers)).toMatchObject({type:"brain-backfill",status:"complete"});
  const updated=await engine.repository.getPage(page.path);
  expect(updated).toMatchObject({id:page.id,path:page.path,accessLabels:["private"],source:{externalId:"codex:backfill-independent",contentHash:"backfill-source",updatedAt:"2025-01-01T00:00:00Z"}});
  expect(updated!.content).toContain('tags: ["personal","project/manas","source/codex","topic/search","type/transcript"]');
  expect(updated!.content).toContain("## Notes\nKeep my annotation.");
  expect(generationCalls).toBe(0);
  expect(await runOneJob(engine.store!,"backfill-independent",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"backfill-independent",handlers)).toMatchObject({type:"embedding",status:"complete"});
  expect(generationCalls).toBe(0);
  const head=await engine.repository.head();
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload,idempotencyKey:"independent-backfill-replay"});
  expect(await runOneJob(engine.store!,"backfill-independent",handlers)).toMatchObject({type:"brain-backfill",status:"complete"});
  expect(await engine.repository.head()).toBe(head);
  expect((await listJobs(engine.store!)).filter(job=>job.type==="embedding")).toHaveLength(1);
  expect((await listJobs(engine.store!)).filter(job=>job.type==="topic-labeling")).toHaveLength(1);
 } finally { await engine.close(); }
});

test("backfill cursors cover mixed-case migrated IDs and share one projection per bounded batch", async () => {
 const {engine}=await fixture();
 try {
  const ids=["A1111111-1111-4111-8111-111111111111","b1111111-1111-4111-8111-111111111111","B1111111-1111-4111-8111-111111111111"];
  for(const [index,id] of ids.entries())await engine.repository.putPage(`codex/case-${index}.md`,`Transcript ${index}.`,undefined,{type:"legacy-archive",externalId:`case-${index}`,contentHash:`case-${index}`},undefined,id);
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"case-label",async generate(){throw new Error("inference must follow source backfill");}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"case-backfill"});
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload:{repositoryRoot:engine.repository.root,cursor:"",batchSize:2,modelIdentity:"case-label",runId:"case-label-run"}});
  for(let index=0;index<4;index++)expect(await runOneJob(engine.store!,"case-backfill",handlers)).toMatchObject({status:"complete"});
  const jobs=await listJobs(engine.store!);
  expect(jobs.filter(job=>job.type==="topic-labeling").map(job=>(job.payload as {documentId:string}).documentId).sort()).toEqual([...ids].sort());
  expect(jobs.filter(job=>["brain-backfill","topic-labeling"].includes(job.type)).map(job=>(job.payload as {runId?:string}).runId)).toEqual(["case-label-run","case-label-run","case-label-run","case-label-run","case-label-run"]);
  expect(jobs.filter(job=>job.type==="projection")).toHaveLength(2);
  expect(jobs.filter(job=>job.type==="brain-backfill")).toHaveLength(2);
  expect(jobs.filter(job=>job.type==="brain-backfill").some(job=>job.progress?.hasMore===false)).toBe(true);
  for(const index of ids.keys())expect((await engine.repository.getPage(`codex/case-${index}.md`))!.content).toContain("source/codex");
  // A later run must traverse completed cursor positions again to discover notes
  // added on either side of the old cursor.
  const addedId="01111111-1111-4111-8111-111111111111";
  await engine.repository.putPage("codex/case-added.md","Later migrated transcript.",undefined,{type:"legacy-archive",externalId:"case-added",contentHash:"case-added"},undefined,addedId);
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload:{repositoryRoot:engine.repository.root,cursor:"",batchSize:2,modelIdentity:"case-label"}});
  for(let index=0;index<10;index++) {
   const work=(await listJobs(engine.store!)).some(job=>["brain-backfill","projection"].includes(job.type)&&job.status==="pending");
   if(!work)break;
   expect(await runOneJob(engine.store!,"case-backfill",handlers)).toMatchObject({status:"complete"});
  }
  const replayed=await listJobs(engine.store!);
  expect(replayed.filter(job=>job.type==="topic-labeling").map(job=>(job.payload as {documentId:string}).documentId).sort()).toEqual([...ids,addedId].sort());
  expect(replayed.filter(job=>job.type==="brain-backfill")).toHaveLength(4);
 } finally {await engine.close();}
});

test("temporary embedding failures retain pending state and resume the same durable job", async () => {
 const {engine}=await fixture();
 try {
  const page=await engine.repository.putPage("codex/retry-embedding.md","A transcript about semantic retrieval.");
  const {indexBrainRepository}=await import("../src/brain/pglite-indexer");
  await indexBrainRepository(engine.store!,engine.repository);
  let unavailable=true;
  const providers={...engine.providers,embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"retry-embedding"},async embed(texts:string[]){if(unavailable)throw new Error("embedding model temporarily unavailable");return texts.map(()=>[1,0]);}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"retry-embedding-worker"});
  const job=await enqueueJob(engine.store!,{type:"embedding",maxAttempts:8,payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:page.contentHash,modelIdentity:"retry-embedding",batchSize:1}});
  await expect(runOneJob(engine.store!,"retry-embedding-worker",handlers)).rejects.toThrow("embedding model temporarily unavailable");
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[page.id])).toEqual([{status:"pending"}]);
  expect((await listJobs(engine.store!)).find(entry=>entry.id===job.id)).toMatchObject({status:"pending",attempts:1});
  unavailable=false;
  expect(await runOneJob(engine.store!,"retry-embedding-worker",handlers)).toMatchObject({id:job.id,status:"complete",attempts:2});
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[page.id])).toEqual([{status:"complete"}]);
  const index=await Bun.file(join(engine.repository.root,"Brain Index.md")).text();expect(index).toContain("embedding **complete** (embeddinggemma-2:latest)");
 } finally {await engine.close();}
});

test("an embedding attempt that loses its lease cannot overwrite the replacement processing state", async () => {
 const {engine}=await fixture();
 try {
  const {indexBrainRepository}=await import("../src/brain/pglite-indexer");
  const page=await engine.repository.putPage("codex/stale-embedding.md","Evidence for a replacement embedding run.");
  await indexBrainRepository(engine.store!,engine.repository);
  const job=await enqueueJob(engine.store!,{type:"embedding",maxAttempts:8,payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:page.contentHash,modelIdentity:"stale-embedding-model",batchSize:1}});
  const providers={...engine.providers,embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"stale-embedding-model"},async embed(){
   await engine.store!.query("UPDATE brain_jobs SET worker_id='replacement',attempts=attempts+1 WHERE id=$1",[job.id]);
   throw new Error("old model request failed after replacement");
  }}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"stale-embedding-worker"});
  await expect(runOneJob(engine.store!,"stale-embedding-worker",handlers)).rejects.toThrow("old model request failed after replacement");
  expect((await listJobs(engine.store!)).find(entry=>entry.id===job.id)).toMatchObject({status:"running",workerId:"replacement",attempts:2});
  expect(await engine.store!.query("SELECT status,last_error FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[page.id])).toEqual([{status:"processing",last_error:null}]);
 } finally {await engine.close();}
});

test("Fathom partial scan failures queue current document embeddings and recover unchanged retries without duplicates", async () => {
 const {root,engine}=await fixture();
 try {
  let fail=true;
  const meeting={recording_id:987654,title:"Recovery planning",share_url:"https://fathom.video/share/recovery",transcript:[{speaker:{display_name:"Ada"},timestamp:"00:00",text:"Automatic indexing survives a partial source failure."}]};
  const fetcher=async(input:string)=>{
   if(new URL(input).searchParams.has("cursor"))return fail?new Response("unavailable",{status:503}):Response.json({items:[],next_cursor:null});
   return Response.json({items:[meeting],next_cursor:"second-page"});
  };
  const providers={...engine.providers,embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"fathom-recovery-embedding"},async embed(texts:string[]){return texts.map(()=>[1,0]);}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:defaultConfig({MANAS_STATE:join(root,"state"),MANAS_ARCHIVE:join(root,"archive")}),workerId:"fathom-recovery-worker",fathom:{credentials:{async get(){return "test-key";}},fetcher}});
  const activityRunId="fathom-partial-sync-run";
  const scan=await enqueueJob(engine.store!,{type:"fathom-source-sync",priority:80,maxAttempts:8,payload:{activityRunId}});
  const failedAttemptStartedAt=Date.now();
  await expect(runOneJob(engine.store!,"fathom-recovery-worker",handlers)).rejects.toThrow("http_503");
  const page=await engine.repository.getPage("meetings/fathom/987654.md");expect(page).toBeTruthy();
  expect(page!.content).toContain("source/fathom");expect(page!.content).toContain("recording_available: true");
  const pending=await listJobs(engine.store!);
  expect(pending.find(job=>job.id===scan.id)!.payload).toMatchObject({activityRunId});
  const retryAt=new Date(pending.find(job=>job.id===scan.id)!.availableAt);
  expect(retryAt.getTime()).toBeGreaterThan(failedAttemptStartedAt);
  expect(pending.filter(job=>job.type==="embedding")).toHaveLength(1);
  expect(pending.find(job=>job.type==="embedding")!.payload).toMatchObject({documentId:page!.id,contentHash:page!.contentHash,modelIdentity:"fathom-recovery-embedding",batchSize:16});
  expect(await runOneJob(engine.store!,"fathom-recovery-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"fathom-recovery-worker",handlers)).toMatchObject({type:"embedding",status:"complete"});
  const {semanticSearch}=await import("../src/brain/local-embeddings");
  const hits=await semanticSearch(engine.store!,providers.embedding,"source failure",10,{tenantId:"local",brainId:(await engine.repository.getIdentity()).brainId});
  expect(hits.some(hit=>hit.document_id===page!.id&&hit.text.includes("partial source failure"))).toBe(true);
  fail=false;
  expect(await runOneJob(engine.store!,"fathom-recovery-worker",handlers,{now:retryAt})).toMatchObject({id:scan.id,type:"fathom-source-sync",status:"complete"});
  const retried=await listJobs(engine.store!);
  expect(retried.filter(job=>job.type==="embedding")).toHaveLength(1);
  expect(retried.filter(job=>job.type==="projection")).toHaveLength(1);
  expect((await engine.repository.getPage(page!.path))!.id).toBe(page!.id);
 } finally {await engine.close();}
});

test("aggregate Fathom sync preserves run IDs through pagination, downloads, rate-limit retries, and worker recovery", async () => {
 const {root,engine}=await fixture();
 try {
  const stateRoot=join(root,"state"), archiveRoot=join(root,"archive"), activityRunId="fathom-continuation-run";
  await engine.operations.execute({scope:"admin",tenantId:"local"},"fathom.recordings",{enabled:true});
  const meeting={recording_id:654321,title:"Grouped sync",transcript:[{speaker:{display_name:"Ada"},timestamp:"00:00",text:"A grouped meeting transcript."}]};
  const fetcher=async(input:string)=>new URL(input).searchParams.has("cursor")?Response.json({items:[],next_cursor:null}):Response.json({items:[meeting],next_cursor:"page-two"});
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:engine.providers,config:defaultConfig({MANAS_STATE:stateRoot,MANAS_ARCHIVE:archiveRoot}),workerId:"fathom-group-test",fathom:{credentials:{async get(){return "test-key";}},fetcher,maxPages:1}});
  const scan=await enqueueJob(engine.store!,{type:"fathom-source-sync",priority:80,maxAttempts:8,payload:{activityRunId},idempotencyKey:"fathom-grouped-start"});
  expect(await runOneJob(engine.store!,"fathom-group-test",handlers)).toMatchObject({id:scan.id,status:"complete"});
  const jobs=await listJobs(engine.store!);
  const grouped=jobs.filter(job=>["fathom-source-sync","fathom-recording-download"].includes(job.type));
  expect(grouped.filter(job=>job.type==="fathom-source-sync")).toHaveLength(2);
  expect(grouped.filter(job=>job.type==="fathom-recording-download")).toHaveLength(1);
  expect(grouped.every(job=>(job.payload as {activityRunId?:string}).activityRunId===activityRunId)).toBe(true);
  expect(grouped.find(job=>job.type==="fathom-recording-download")!.payload).toMatchObject({recordingId:"654321",activityRunId});
  const continuation=grouped.find(job=>job.type==="fathom-source-sync"&&job.id!==scan.id)!;
  expect(await runOneJob(engine.store!,"fathom-group-test",handlers)).toMatchObject({type:"projection",status:"complete"});
  const interruptedAt=new Date(), expiredAt=new Date(interruptedAt.getTime()+1000).toISOString();
  await engine.store!.query("UPDATE brain_jobs SET status='running',worker_id='fathom-crashed-worker',attempts=attempts+1,lease_expires_at=$2 WHERE id=$1",[continuation.id,expiredAt]);
  const recoveryHandlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:engine.providers,config:defaultConfig({MANAS_STATE:stateRoot,MANAS_ARCHIVE:archiveRoot}),workerId:"fathom-restarted-worker",fathom:{credentials:{async get(){return "test-key";}},fetcher,maxPages:1}});
  expect(await runOneJob(engine.store!,"fathom-restarted-worker",recoveryHandlers,{now:new Date(interruptedAt.getTime()+1001),leaseMs:1000})).toMatchObject({id:continuation.id,status:"complete",attempts:2,payload:{activityRunId}});

  const rateLimitedHandler=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:engine.providers,config:defaultConfig({MANAS_STATE:stateRoot,MANAS_ARCHIVE:archiveRoot}),workerId:"fathom-rate-limit-test",fathom:{credentials:{async get(){return "test-key";}},fetcher:async()=>new Response("private response",{status:429,headers:{"retry-after":"5"}})}});
  const rateLimited=await enqueueJob(engine.store!,{type:"fathom-source-sync",priority:100,maxAttempts:8,payload:{activityRunId},idempotencyKey:"fathom-rate-limited"});
  const startedAt=Date.now();
  await expect(runOneJob(engine.store!,"fathom-rate-limit-test",rateLimitedHandler)).rejects.toMatchObject({code:"http_429",retryAfterMs:5000});
  const retry=(await listJobs(engine.store!)).find(job=>job.id===rateLimited.id)!;
  expect(retry).toMatchObject({status:"pending",payload:{activityRunId}});
  expect(new Date(retry.availableAt).getTime()).toBeGreaterThanOrEqual(startedAt+4500);
 } finally {await engine.close();}
});

test("stale topic jobs reload current project metadata and remove only a former generated project label", async () => {
 const {engine}=await fixture();
 try {
  const page=await engine.repository.putPage("codex/current-project.md",'---\ntags: ["personal"]\n---\nSearch indexing discussion.\n\n## Notes\nOwner annotation.',undefined,{type:"manas-conversation",externalId:"current-project",contentHash:"new-source",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",project:"new-project"}}});
  let calls=0;
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"current-project-label",async generate(){calls++;return JSON.stringify({tags:["search"]});}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"current-project-worker"});
  await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"old-source",modelIdentity:"current-project-label",properties:{source:"codex",contentType:"transcript",project:"old-project"}}});
  expect(await runOneJob(engine.store!,"current-project-worker",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  expect(calls).toBe(0);
  expect(await runOneJob(engine.store!,"current-project-worker",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  const labeled=(await engine.repository.getPage(page.path))!;
  expect(labeled.content).toContain('project: "new-project"');expect(labeled.content).not.toContain("old-project");
  const source={...labeled.source!,provenance:{...labeled.source!.provenance!,metadata:{provider:"codex"}}};
  await engine.repository.putPage(page.path,labeled.content,labeled.revision,source);
  await enqueueJob(engine.store!,{type:"topic-labeling",priority:200,payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"new-source",modelIdentity:"current-project-label",properties:{source:"codex",contentType:"transcript",project:"old-project"}}});
  expect(await runOneJob(engine.store!,"current-project-worker",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  const updated=(await engine.repository.getPage(page.path))!;
  expect(updated.content).not.toContain("project:");expect(updated.content).not.toContain("project/new-project");expect(updated.content).not.toContain("old-project");
  expect(updated.content).toContain('"personal"');expect(updated.content).toContain("Owner annotation.");expect(updated.content).toContain("topic/search");
  expect(calls).toBe(1);
 } finally {await engine.close();}
});

test("stale embedding jobs queue the current canonical revision and configured model",async()=>{
 const {engine}=await fixture();
 try {
  const page=await engine.repository.putPage("notes/stale-vector.md","Current searchable content.");
  let calls=0;
  const providers={...engine.providers,embedding:{model:{id:"embeddinggemma-2:latest",dimensions:2,fingerprint:"current-vector-model"},async embed(texts:string[]){calls++;return texts.map(()=>[1,0]);}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"current-vector-worker"});
  await enqueueJob(engine.store!,{type:"embedding",payload:{documentId:page.id,contentHash:"old-hash",modelIdentity:"old-model"}});
  expect(await runOneJob(engine.store!,"current-vector-worker",handlers)).toMatchObject({type:"embedding",status:"complete"});
  expect(calls).toBe(0);
  const pending=(await listJobs(engine.store!)).find(job=>job.type==="embedding"&&job.status==="pending")!;
  expect(pending.payload).toMatchObject({documentId:page.id,contentHash:page.contentHash,modelIdentity:"current-vector-model"});
  expect(await runOneJob(engine.store!,"current-vector-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"current-vector-worker",handlers)).toMatchObject({id:pending.id,type:"embedding",status:"complete"});
  expect(calls).toBeGreaterThan(0);
  expect(await engine.store!.query("SELECT content_hash,model_identity,status FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[page.id])).toMatchObject([{content_hash:page.contentHash,model_identity:"current-vector-model",status:"complete"}]);
 }finally{await engine.close();}
});


test("stale Fathom labeling cannot restore removed recording URLs or projects",async()=>{
 const {engine}=await fixture();
 try {
  const page=await engine.repository.putPage("meetings/fathom/removed-link.md",'---\ntags: ["personal","source/fathom","project/former"]\nmanas_generated_tags: ["source/fathom","project/former"]\nsource_url: "https://fathom.video/share/removed"\nproject: "former"\n---\n<!-- brain:managed:start -->\nMeeting transcript about search.\n<!-- brain:managed:end -->\n\n## Notes\nOwner annotation.',undefined,{type:"fathom:fixture",externalId:"removed-link",contentHash:"current-fathom-source",provenance:{sourceType:"fathom",retrievedAt:new Date().toISOString(),metadata:{provider:"fathom",contentType:"transcript",recordingAvailable:"false",recordingLinks:"[]"}}});
  const providers={...engine.providers,generation:{id:"gemma4:31b",fingerprint:"fathom-links-label",async generate(){return JSON.stringify({tags:["search"]});}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"fathom-links-worker"});
  await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"current-fathom-source",modelIdentity:"fathom-links-label",properties:{source:"fathom",contentType:"transcript",project:"former",sourceUrl:"https://fathom.video/share/removed",recordingAvailable:true,recordingLinks:["https://fathom.video/share/removed"]}}});
  expect(await runOneJob(engine.store!,"fathom-links-worker",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  const updated=(await engine.repository.getPage(page.path))!;
  expect(updated.content).not.toContain("https://fathom.video/share/removed");expect(updated.content).not.toContain("former");
  expect(updated.content).toContain("recording_available: false");expect(updated.content).toContain('recording_links: []');
  expect(updated.content).toContain('"personal"');expect(updated.content).toContain("Owner annotation.");
  expect(updated.source?.provenance?.metadata).toMatchObject({recordingAvailable:"false",recordingLinks:"[]",topics:'["search"]'});
  expect(updated.source?.provenance?.metadata?.sourceUrl).toBeUndefined();expect(updated.source?.provenance?.metadata?.project).toBeUndefined();
  expect(await runOneJob(engine.store!,"fathom-links-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await engine.store!.query("SELECT source_metadata FROM brain_documents WHERE id=$1",[page.id])).toMatchObject([{source_metadata:{recordingAvailable:"false",recordingLinks:"[]",topics:'["search"]'}}]);
 }finally{await engine.close();}
});

test("legacy backfill carries Markdown project properties into tags and current labeling metadata", async () => {
 const {engine}=await fixture();
 try {
  const content=['---','project: "Berry-AI"','tags: ["personal"]','---','# Migrated transcript','','Website project evidence.','','## Notes','Keep my annotation.'].join('\n');
  const page=await engine.repository.putPage("codex/legacy-project.md",content,undefined,{type:"legacy-archive",externalId:"legacy-project",contentHash:"legacy-project-source",updatedAt:"2025-01-01T00:00:00Z",visibilityLabels:["private"],provenance:{sourceType:"legacy-archive",retrievedAt:"2025-01-01T00:00:00Z",metadata:{migrationId:"legacy-import"}}});
  const providers={generation:{id:"gemma4:31b",fingerprint:"legacy-project-model",async generate(){return JSON.stringify({tags:["web-design"]});}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"legacy-project-test"});
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload:{repositoryRoot:engine.repository.root,cursor:"",batchSize:100,modelIdentity:"legacy-project-model"}});
  expect(await runOneJob(engine.store!,"legacy-project-test",handlers)).toMatchObject({type:"brain-backfill",status:"complete"});
  const labeled=await engine.repository.getPage(page.path);
  expect(labeled!.content).toContain('project/berry-ai');
  expect(labeled!.content).toContain('"personal"');
  expect(labeled!.content).toContain('Keep my annotation.');
  expect(labeled).toMatchObject({id:page.id,accessLabels:["private"],source:{contentHash:"legacy-project-source",updatedAt:"2025-01-01T00:00:00Z",provenance:{metadata:{project:"Berry-AI"}}}});
  expect(await runOneJob(engine.store!,"legacy-project-test",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"legacy-project-test",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  const complete=await engine.repository.getPage(page.path);
  expect(complete!.content).toContain('project/berry-ai');
  expect(complete!.content).toContain('topic/web-design');
  expect(complete!.source?.provenance?.metadata?.project).toBe("Berry-AI");
  const direct=await engine.repository.putPage("codex/legacy-direct-project.md",content,undefined,{type:"legacy-archive",externalId:"legacy-direct-project",contentHash:"legacy-direct-source",provenance:{sourceType:"legacy-archive",retrievedAt:new Date().toISOString(),metadata:{migrationId:"legacy-import"}}});
  await enqueueJob(engine.store!,{type:"topic-labeling",priority:200,payload:{repositoryRoot:engine.repository.root,documentId:direct.id,contentHash:"legacy-direct-source",modelIdentity:"legacy-project-model",properties:{source:"codex",contentType:"transcript"}}});
  expect(await runOneJob(engine.store!,"legacy-project-test",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  const directlyLabeled=await engine.repository.getPage(direct.path);
  expect(directlyLabeled!.content).toContain("project/berry-ai");
  expect(directlyLabeled!.source?.provenance?.metadata?.project).toBe("Berry-AI");
 } finally {await engine.close();}
},15_000);


test("legacy backfill keeps label identity stable across generated properties", async () => {
 const {engine}=await fixture();
 try {
  const {createHash}=await import("node:crypto");
  const body="WordPress work for Example Studio.\n\n## Notes\nKeep this annotation.";
  const page=await engine.repository.putPage("codex/legacy-source-identity.md",'---\ntags: ["personal"]\n---\n\n'+body,undefined,{type:"legacy-archive",externalId:"legacy-source-identity",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",businessLabels:'["client/example-studio","company/example-agency","platform/wordpress"]'}}});
  const expectedHash=createHash("sha256").update(body).digest("hex");
  const providers={generation:{id:"gemma4:31b",fingerprint:"legacy-source-model",async generate(){return '{"tags":["wordpress"],"businessLabels":["client/example-studio","company/example-agency","platform/wordpress"]}';}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"legacy-source-worker"});
  const payload={repositoryRoot:engine.repository.root,cursor:"",batchSize:100,modelIdentity:"legacy-source-model"};
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload});
  expect(await runOneJob(engine.store!,"legacy-source-worker",handlers)).toMatchObject({type:"brain-backfill",status:"complete"});
  const labeling=(await listJobs(engine.store!)).filter(job=>job.type==="topic-labeling");
  expect(labeling).toHaveLength(1);
  expect(labeling[0]!.payload).toMatchObject({contentHash:expectedHash});
  expect(await runOneJob(engine.store!,"legacy-source-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"legacy-source-worker",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  expect(await runOneJob(engine.store!,"legacy-source-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload});
  let replay;
  for(let attempt=0;attempt<5;attempt++){
   replay=await runOneJob(engine.store!,"legacy-source-worker",handlers);
   expect(replay?.status).toBe("complete");
   if(replay?.type==="brain-backfill")break;
   expect(replay?.type).toBe("projection");
  }
  expect(replay?.type).toBe("brain-backfill");
  expect((await listJobs(engine.store!)).filter(job=>job.type==="topic-labeling")).toHaveLength(1);
  const updated=await engine.repository.getPage(page.path);
  for(const tag of ["client/example-studio","company/example-agency","platform/wordpress"])expect(updated!.content).toContain(tag);
  expect(updated!.content).toContain("Keep this annotation.");
 } finally {await engine.close();}
},15_000);

test("scheduled Gemma labeling yields to current GPT-6 Luna labels without claiming Gemma completion", async () => {
 const { engine } = await fixture();
 try {
  const hash = "gpt6-current-source";
  const page = await engine.repository.putPage("codex/gpt6-current.md", "---\ntags: [\"topic/performance\"]\nmanas_generated_tags: [\"topic/performance\"]\n---\n\nKeep current GPT labels.", undefined, { type: "legacy-archive", externalId: "gpt6-current", contentHash: hash, provenance: { sourceType: "conversation:codex", retrievedAt: new Date().toISOString(), metadata: { provider: "codex", topics: '[\"performance\"]', labelingModel: "gpt-6-luna-high", labelingReasoningEffort: "high", labelingSourceHash: hash, labelingStatus: "complete" } } });
  let modelCalls = 0;
  const handlers = createRuntimeJobHandlers({ store: engine.store!, repository: engine.repository, providers: { ...engine.providers, generation: { id: "gemma4:31b", fingerprint: "gemma4-gpt6-skip", async generate() { modelCalls++; return JSON.stringify({ tags: ["wrong"] }); } } }, config: defaultConfig({ MANAS_STATE: join(tmpdir(), "manas-runtime-jobs-no-schedule") }), workerId: "gpt6-skip-test" });
  const job = await enqueueJob(engine.store!, { type: "topic-labeling", payload: { repositoryRoot: engine.repository.root, documentId: page.id, contentHash: hash, modelIdentity: "gemma4-gpt6-skip", properties: { source: "codex", contentType: "transcript" } }, idempotencyKey: "gpt6-label-wins" });
  expect(await runOneJob(engine.store!, "gpt6-skip-test", handlers)).toMatchObject({ id: job.id, status: "cancelled" });
  expect(modelCalls).toBe(0);
  expect((await engine.repository.getPage(page.path))!.content).toContain("topic/performance");
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND model_identity='gemma4-gpt6-skip' AND kind='labeling'", [page.id])).not.toEqual([{ status: "complete" }]);
 } finally { await engine.close(); }
});

test("backfill upgrades completed topic-only labels once and retains explicit empty business classifications", async () => {
 const {engine}=await fixture();
 try {
  const model="business-upgrade-model",brainId=(await engine.repository.getIdentity()).brainId;
  const page=await engine.repository.putPage("codex/topic-only.md",'---\ntags: ["personal"]\n---\n\nExample Agency maintains the Example Studio WordPress website.\n\n## Notes\nKeep my annotation.',undefined,{type:"legacy-archive",externalId:"topic-only",contentHash:"business-upgrade-source",visibilityLabels:["private"],updatedAt:"2025-01-01T00:00:00Z",provenance:{sourceType:"conversation:codex",retrievedAt:"2025-01-01T00:00:00Z",metadata:{provider:"codex",topics:'["website"]',labelingStatus:"complete",labelingModel:"gemma4:31b"}}});
  const empty=await engine.repository.putPage("codex/empty-business.md","A personal thought.",undefined,{type:"legacy-archive",externalId:"empty-business",contentHash:"empty-business-source",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",topics:"[]",businessLabels:"[]",labelingStatus:"complete",labelingModel:"gemma4:31b"}}});
  for(const entry of [page,empty])await engine.store!.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status,completed_at) VALUES ('local',$1,$2,$3,$4,'labeling','complete',now())",[brainId,entry.id,entry.source!.contentHash!,model]);
  await engine.store!.query("INSERT INTO brain_topic_label_cache (tenant_id,brain_id,content_hash,model_identity,tags) VALUES ('local',$1,$2,$3,'[\"website\"]'::jsonb)",[brainId,page.source!.contentHash!,model]);
  const old=await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:page.source!.contentHash,modelIdentity:model,properties:{source:"codex",contentType:"transcript"},runId:"business-upgrade-run"},idempotencyKey:`label:${brainId}:${page.id}:${page.source!.contentHash}:${model}`});
  await engine.store!.query("UPDATE brain_jobs SET status='complete' WHERE id=$1",[old.id]);
  let calls=0;
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers:{generation:{id:"gemma4:31b",fingerprint:model,async generate(){calls++;return JSON.stringify({tags:["website-maintenance"],businessLabels:["client/example-studio","company/example-agency","platform/wordpress"]});}}},config:unscheduledConfig(),workerId:"business-upgrade-worker"});
  const payload={repositoryRoot:engine.repository.root,cursor:"",batchSize:100,modelIdentity:model,runId:"business-upgrade-run"};
  const backfill=async()=>{await enqueueJob(engine.store!,{type:"brain-backfill",priority:75,payload});for(let i=0;i<8;i++){const job=await runOneJob(engine.store!,"business-upgrade-worker",handlers);if(job?.type==="brain-backfill")return;expect(job?.status).toBe("complete");}throw new Error("backfill did not run");};
  await backfill();
  const queued=(await listJobs(engine.store!)).filter(job=>job.type==="topic-labeling");
  expect(queued).toHaveLength(1);expect(queued[0]).toMatchObject({id:old.id,status:"pending",payload:{labelSchemaVersion:2}});
  expect(await runOneJob(engine.store!,"business-upgrade-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"business-upgrade-worker",handlers)).toMatchObject({id:old.id,type:"topic-labeling",status:"complete"});
  expect(calls).toBe(1);
  const labeled=(await engine.repository.getPage(page.path))!;
  expect(labeled).toMatchObject({id:page.id,accessLabels:["private"],source:{updatedAt:"2025-01-01T00:00:00Z",provenance:{metadata:{businessLabels:'["client/example-studio","company/example-agency","platform/wordpress"]'}}}});
  expect(labeled.content).toContain('"personal"');expect(labeled.content).toContain("Keep my annotation.");
  await backfill();expect((await listJobs(engine.store!)).filter(job=>job.type==="topic-labeling")).toHaveLength(1);expect(calls).toBe(1);
 }finally{await engine.close();}
},20_000);

test("in-flight topic labeling reloads a source-only revision instead of restoring stale metadata", async () => {
 const {engine}=await fixture();
 try {
  const page=await engine.repository.putPage("codex/source-only-label-race.md","Website maintenance evidence.",undefined,{type:"manas-conversation",externalId:"source-only-label-race",contentHash:"before-source",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex",project:"before-project"}}});
  let calls=0;
  const providers={generation:{id:"gemma4:31b",fingerprint:"source-only-label-model",async generate(){
   calls++;
   if(calls===1){const live=(await engine.repository.getPage(page.path))!;await engine.repository.putPage(live.path,live.content,live.revision,{...live.source!,contentHash:"after-source",provenance:{...live.source!.provenance!,metadata:{...live.source!.provenance!.metadata,project:"after-project"}}},await engine.repository.head());}
   return JSON.stringify({tags:[calls===1?"stale-topic":"current-topic"],businessLabels:[]});
  }}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"source-only-label-worker"});
  await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"before-source",modelIdentity:"source-only-label-model",properties:{source:"codex",contentType:"transcript",project:"before-project"}}});
  expect(await runOneJob(engine.store!,"source-only-label-worker",handlers)).toMatchObject({type:"topic-labeling",status:"complete"});
  const current=(await engine.repository.getPage(page.path))!;
  expect(current.source?.contentHash).toBe("after-source");expect(current.source?.provenance?.metadata?.project).toBe("after-project");expect(current.content).not.toContain("topic/stale-topic");
  const replacement=(await listJobs(engine.store!)).find(job=>job.type==="topic-labeling"&&job.status==="pending")!;
  expect(replacement).toMatchObject({payload:{documentId:page.id,contentHash:"after-source",properties:{project:"after-project"}}});
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND content_hash='after-source' AND kind='labeling'",[page.id])).toEqual([{status:"pending"}]);
  expect(await runOneJob(engine.store!,"source-only-label-worker",handlers)).toMatchObject({type:"projection",status:"complete"});
  expect(await runOneJob(engine.store!,"source-only-label-worker",handlers)).toMatchObject({id:replacement.id,type:"topic-labeling",status:"complete"});
  const labeled=(await engine.repository.getPage(page.path))!;
  expect(labeled.source).toMatchObject({contentHash:"after-source",provenance:{metadata:{project:"after-project",labelingSourceHash:"after-source",labelingStatus:"complete"}}});
  expect(labeled.content).toContain("topic/current-topic");expect(labeled.content).toContain("project/after-project");expect(calls).toBe(2);
 }finally{await engine.close();}
},15_000);

test("in-flight label updates yield to personal edits and reuse cached inference on retry", async () => {
 const {engine}=await fixture();
 try {
  const page=await engine.repository.putPage("codex/personal-label-race.md",'---\ntags: ["personal"]\n---\n\nSource evidence.',undefined,{type:"manas-conversation",externalId:"personal-label-race",contentHash:"personal-edit-source",provenance:{sourceType:"conversation:codex",retrievedAt:new Date().toISOString(),metadata:{provider:"codex"}}});
  let calls=0;
  const providers={generation:{id:"gemma4:31b",fingerprint:"personal-label-model",async generate(){calls++;const live=(await engine.repository.getPage(page.path))!;const content=live.content.replace('"personal"','"personal","keep-manual"')+'\n\n## Notes\nNew personal annotation.\n';await engine.repository.putPage(live.path,content,live.revision,live.source,await engine.repository.head());return JSON.stringify({tags:["source-evidence"],businessLabels:[]});}}};
  const handlers=createRuntimeJobHandlers({store:engine.store!,repository:engine.repository,providers,config:unscheduledConfig(),workerId:"personal-label-worker"});
  const job=await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"personal-edit-source",modelIdentity:"personal-label-model",properties:{source:"codex",contentType:"transcript"}}});
  expect(await runOneJob(engine.store!,"personal-label-worker",handlers)).toMatchObject({id:job.id,status:"pending",attempts:0});
  expect((await engine.repository.getPage(page.path))!.content).toContain("New personal annotation.");
  let completed=false;for(let i=0;i<5;i++){const next=await runOneJob(engine.store!,"personal-label-worker",handlers);if(next?.id===job.id&&next.status==="complete"){completed=true;break;}expect(next?.type).toBe("projection");}
  expect(completed).toBe(true);expect(calls).toBe(1);
  const labeled=(await engine.repository.getPage(page.path))!;
  expect(labeled.content).toContain('"keep-manual"');expect(labeled.content).toContain("New personal annotation.");expect(labeled.content).toContain("topic/source-evidence");expect(labeled.source?.provenance?.metadata?.labelingSourceHash).toBe("personal-edit-source");
 }finally{await engine.close();}
},15_000);
