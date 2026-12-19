import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile as callback } from "node:child_process";
import { promisify } from "node:util";
import { defaultConfig } from "../src/config";
import { startLocalService } from "../src/local-service";
import { createBrainEngine } from "../src/engine";
import { enqueueJob } from "../src/brain/jobs";
const execFile = promisify(callback);
const owner = { scope: "admin" as const, principal: "owner", tenantId: "local" };
test("legacy model flags, extraction, traversal, jobs and auth share the configured service", async () => {
 const root = await mkdtemp(join(tmpdir(), "runtime-cli-"));
 let embeddedRequests = 0, transcriptionRequests = 0, rerankingRequests = 0;
 const model = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
  if (new URL(request.url).pathname === "/transcribe") {
   transcriptionRequests++;
   expect((await request.formData()).get("model")).toBe("local-audio");
   return Response.json({ text: "A locally transcribed fixture." });
  }
  if (new URL(request.url).pathname === "/rerank") {
   rerankingRequests++;
   const body = await request.json() as { model: string; documents: string[] };
   expect(body.model).toBe("local-reranker");
   return Response.json({ results: body.documents.map((_, index) => ({ index, relevance_score: 1 })) });
  }
  embeddedRequests++;
  const body = await request.json() as { input: string[]; model: string };
  expect(body.model).toBe("local-vectors");
  return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) });
 } });
 const embedding = { endpoint: model.url.origin + "/embeddings", model: "local-vectors", dimensions: 2, privacy: "local" as const };
 const config = { ...defaultConfig({}), stateRoot: join(root, "state"), providers: { embedding, reranking: { endpoint: model.url.origin + "/rerank", model: "local-reranker", privacy: "local" as const }, transcription: { endpoint: model.url.origin + "/transcribe", model: "local-audio", privacy: "local" as const } } };
 const configPath = join(root, "config.json"), repositoryRoot = join(root, "brain"), store = join(root, "store");
 const env = { ...process.env, GIT_AUTHOR_NAME: "Runtime Test", GIT_AUTHOR_EMAIL: "runtime@example.invalid", GIT_COMMITTER_NAME: "Runtime Test", GIT_COMMITTER_EMAIL: "runtime@example.invalid" };
 const cli = async (...args: string[]) => JSON.parse((await execFile(process.execPath, ["src/cli.ts", "--config", configPath, ...args], { env })).stdout).data;
 const flags = ["--embedding-endpoint", embedding.endpoint, "--embedding-model", embedding.model, "--embedding-dimensions", "2"];
 let service: Awaited<ReturnType<typeof startLocalService>> | undefined;
 try {
  await writeFile(configPath, JSON.stringify(config));
  const plain = join(root, "plain.txt");
  await writeFile(plain, "Standalone plain extraction.");
  expect(await cli("brain", "extract", "--file", plain)).toMatchObject({ metadata: { extractor: "plain-text" } });
  await cli("brain", "init", "--repo", repositoryRoot);
  await cli("brain", "put", "--repo", repositoryRoot, "--path", "facts.md", "--content", "Quasar database maintenance belongs to Maya.");
  expect(await cli("brain", "embed", "--repo", repositoryRoot, "--store", store, ...flags)).toMatchObject({ embedded: 1, dimensions: 2 });
  expect((await cli("brain", "search", "--repo", repositoryRoot, "--store", store, "--query", "Quasar", "--semantic", ...flags)).results.some((result: { verifiedText: string }) => result.verifiedText.includes("Maya"))).toBe(true);
  const beforeService = embeddedRequests;
  service = await startLocalService({ config, repositoryRoot, storePath: store, worker: false });
  expect(await cli("brain", "embed", "--repo", repositoryRoot, "--store", store, ...flags)).toMatchObject({ embedded: 0 });
  expect(embeddedRequests).toBe(beforeService);
  const expanded = await cli("brain", "search", "--repo", repositoryRoot, "--store", store, "--query", "Quasar db", "--expand");
  expect(expanded.variants).toContain("Quasar database");
  expect(expanded.results[0].verifiedText).toContain("Maya");
  expect(embeddedRequests).toBe(beforeService);
  const beforeRerank = rerankingRequests;
  expect((await cli("brain", "search", "--repo", repositoryRoot, "--query", "Quasar", "--reranker-endpoint", config.providers.reranking.endpoint, "--reranker-model", "local-reranker")).results[0].verifiedText).toContain("Maya");
  expect(rerankingRequests).toBe(beforeRerank + 1);
  expect(embeddedRequests).toBe(beforeService);
  await expect(cli("brain", "search", "--repo", repositoryRoot, "--query", "Quasar", "--semantic", ...flags.slice(0, 3), "different-model", ...flags.slice(4))).rejects.toMatchObject({ stdout: expect.stringContaining("provider_config_mismatch") });
  await expect(cli("brain", "embed", "--repo", repositoryRoot, "--allow-hosted-model")).rejects.toMatchObject({ stdout: expect.stringContaining("local_inference_required") });
  expect(embeddedRequests).toBe(beforeService);
  const audio = join(root, "fixture.wav");
  await writeFile(audio, Buffer.from("RIFFfixture-audio", "utf8"));
  expect(await cli("brain", "extract", "--repo", repositoryRoot, "--file", audio)).toMatchObject({ metadata: { extractor: "local-transcription", model: "local-audio" } });
  expect(transcriptionRequests).toBe(1);
  expect(await cli("brain", "verify", "--repo", repositoryRoot)).toMatchObject({ valid: true });
  expect(await cli("brain", "doctor", "--repo", repositoryRoot, "--store", store)).toMatchObject({ ok: true, projection: { current: true } });
  expect(await cli("brain", "schema", "--repo", repositoryRoot, "--candidates")).toHaveProperty("candidates");
  expect(await cli("brain", "sources-list", "--repo", repositoryRoot)).toEqual({ sources: [] });
  const job = await cli("jobs", "enqueue-index", "--repo", repositoryRoot, "--store", store, "--at", "2099-01-01T00:00:00Z");
  expect(await cli("jobs", "list", "--store", store, "--limit", "1")).toMatchObject({ jobs: [{ id: job.job.id, status: "pending" }] });
  expect(await cli("jobs", "cancel", "--store", store, "--id", job.job.id)).toEqual({ cancelled: job.job.id });
  const created = await cli("auth", "create", "--store", store, "--name", "fixture client", "--scopes", "read");
  expect(await cli("auth", "list", "--store", store)).toMatchObject({ tokens: [{ id: created.record.id }] });
  expect(await cli("auth", "revoke", "--store", store, "--id", created.record.id)).toEqual({ revoked: created.record.id });
  expect(await cli("auth", "revoke", "--store", store, "--id", created.record.id)).toEqual({ revoked: created.record.id });
  expect(await cli("auth", "events", "--store", store)).toHaveProperty("events");
 } finally { await service?.close(); await model.stop(true); await rm(root, { recursive: true, force: true }); }
}, 30000);
test("catalog wiki traversal filters private intermediates and runtime operations require owner scope", async () => {
 const root = await mkdtemp(join(tmpdir(), "runtime-traversal-"));
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const engine = await createBrainEngine({ repositoryRoot: join(root, "brain"), storePath: join(root, "store"), config });
 try {
  await execFile("git", ["-C", engine.repository.root, "config", "user.name", "Test"]);
  await execFile("git", ["-C", engine.repository.root, "config", "user.email", "test@example.invalid"]);
  await engine.repository.putPage("start.md", "Inspect [[middle.md]].");
  const middle = await engine.repository.putPage("middle.md", "Inspect [[end.md]].");
  await engine.repository.setPageAccessLabels(middle.path, ["private"], middle.revision, middle.commit);
  await engine.repository.putPage("end.md", "Public endpoint evidence.");
  expect(await engine.operations.execute({ scope: "read", allowedAccessLabels: [] }, "retrieval.traverse", { path: "start.md", depth: 3 })).toEqual({ pages: [] });
  expect(await engine.operations.execute({ scope: "read", allowedAccessLabels: ["private"] }, "retrieval.traverse", { path: "start.md", depth: 3 })).toMatchObject({ pages: [{ path: "middle.md", depth: 1 }, { path: "end.md", depth: 2 }] });
  await expect(engine.operations.execute({ ...owner, allowedAccessLabels: [] }, "runtime.doctor", {})).rejects.toMatchObject({ code: "owner_access_required" });
  await expect(engine.operations.execute(owner, "projection.embed", {})).rejects.toMatchObject({ code: "local_model_not_configured" });
  const file = join(root, "plain.txt");
  await writeFile(file, "Local extraction without knowledge mutation.");
  const head = await engine.repository.head();
  expect(await engine.operations.execute(owner, "runtime.extract", { path: file })).toMatchObject({ metadata: { extractor: "plain-text" } });
  expect(await engine.repository.head()).toBe(head);
 } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test("brain backfill queues idempotent durable work from the current canonical commit", async () => {
 const root = await mkdtemp(join(tmpdir(), "runtime-backfill-"));
 const config = { ...defaultConfig({}), stateRoot: join(root, "state"), providers: { generation: { endpoint: "http://127.0.0.1:11434/v1/chat/completions", model: "gemma4:31b", privacy: "local" as const } } };
 const engine = await createBrainEngine({ repositoryRoot: join(root, "brain"), storePath: join(root, "store"), config });
 try {
  await execFile("git", ["-C", engine.repository.root, "config", "user.name", "Test"]);
  await execFile("git", ["-C", engine.repository.root, "config", "user.email", "test@example.invalid"]);
  await engine.repository.putPage("codex/session.md", "---\nprovider: codex\n---\nA migrated transcript.", undefined, { type: "legacy-archive", externalId: "session", contentHash: "source-hash", provenance: { sourceType: "conversation:codex", retrievedAt: new Date().toISOString(), metadata: { provider: "codex" } } });
  const modelIdentity=(engine.providers.generation as typeof engine.providers.generation & {fingerprint?:string}).fingerprint??engine.providers.generation!.id;
  const failed=await enqueueJob(engine.store!,{type:"topic-labeling",maxAttempts:8,payload:{modelIdentity},idempotencyKey:"failed-label-fixture"});
  await engine.store!.query("UPDATE brain_jobs SET status='failed',attempts=8,last_error='temporary timeout' WHERE id=$1",[failed.id]);
  const first = await engine.operations.execute(owner, "brain.backfill", { batchSize: 1, runId: "label-run-1" }) as { jobId: string; queued: boolean };
  expect(await engine.store!.query<{payload:Record<string,unknown>}>("SELECT payload FROM brain_jobs WHERE id=$1",[first.jobId])).toEqual([{payload:expect.objectContaining({runId:"label-run-1"})}]);
  expect(await engine.store!.query("SELECT status,attempts,last_error FROM brain_jobs WHERE id=$1",[failed.id])).toEqual([{status:"pending",attempts:0,last_error:null}]);
  await engine.store!.query("UPDATE brain_jobs SET priority=0,status='failed',dead_lettered=true,attempts=8 WHERE id=$1",[first.jobId]);
  const repeated = await engine.operations.execute(owner, "brain.backfill", { batchSize: 1 }) as { jobId: string; queued: boolean };
  expect(first.queued).toBe(true); expect(repeated.jobId).toBe(first.jobId);
  expect(await engine.store!.query("SELECT id FROM brain_jobs WHERE type='brain-backfill'")).toHaveLength(1);
  expect(await engine.store!.query("SELECT priority FROM brain_jobs WHERE id=$1",[first.jobId])).toEqual([{priority:75}]);
  expect(await engine.store!.query("SELECT status,dead_lettered,attempts FROM brain_jobs WHERE id=$1",[first.jobId])).toEqual([{status:"pending",dead_lettered:false,attempts:0}]);
  await engine.repository.putPage("notes/new-after-backfill.md","New canonical content during a traversal.");
  const resumed=await engine.operations.execute(owner,"brain.backfill",{batchSize:100}) as {jobId:string;resumed:boolean;batchSize:number};
  expect(resumed).toMatchObject({jobId:first.jobId,resumed:true,batchSize:1});
  expect(await engine.store!.query("SELECT id FROM brain_jobs WHERE type='brain-backfill'")).toHaveLength(1);
  await engine.store!.query("UPDATE brain_jobs SET status='complete' WHERE id=$1",[first.jobId]);
  const fresh=await engine.operations.execute(owner,"brain.backfill",{batchSize:100}) as {jobId:string};
  expect(fresh.jobId).not.toBe(first.jobId);

 } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test("external GPT labels apply only to current source revisions and remain separate from Gemma", async () => {
 const root = await mkdtemp(join(tmpdir(), "runtime-external-labels-"));
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const engine = await createBrainEngine({ repositoryRoot: join(root, "brain"), storePath: join(root, "store"), config });
 try {
  await execFile("git", ["-C", engine.repository.root, "config", "user.name", "Test"]);
  await execFile("git", ["-C", engine.repository.root, "config", "user.email", "test@example.invalid"]);
  const sourceHash = "a".repeat(64);
  const page = await engine.repository.putPage("codex/external-label.md", "---\ntags: [\"personal\"]\n---\n\nWordPress performance and WooCommerce checkout.\n\n## Notes\nKeep this annotation.", undefined, { type: "legacy-archive", externalId: "external-label", contentHash: sourceHash, visibilityLabels: ["private"], provenance: { sourceType: "conversation:codex", retrievedAt: new Date().toISOString(), metadata: { provider: "codex", project: "example-studio" } } });
  const unrelated=await engine.repository.putPage("codex/unrelated.md","Unrelated content should not be reread to apply a label batch.");
  const {ensureCurrentBrainProjection}=await import("../src/brain/pglite-indexer");
  await ensureCurrentBrainProjection(engine.store!,engine.repository);
  const readIds:string[]=[];
  const originalReadPage=engine.repository.readPage.bind(engine.repository);
  engine.repository.readPage=async(snapshot,id)=>{readIds.push(id);return originalReadPage(snapshot,id);};
  const result = await engine.operations.execute(owner, "brain.apply-label-batch", { runId: "gpt6-initial", modelIdentity: "gpt-6-luna-high:reasoning=high", items: [{ documentId: page.id, sourceHash, topics: ["Page Speed", "Performance", "page speed"], businessLabels: ["client/Example Studio", "platform/WordPress", "technology/WooCommerce"] }] }) as { completed: string[]; skipped: string[]; modelIdentity: string };
  expect(result).toMatchObject({ completed: [page.id], skipped: [], modelIdentity: "gpt-6-luna-high:reasoning=high" });
  expect(readIds).not.toContain(unrelated.id);
  const updated = await engine.repository.getPage(page.path);
  expect(updated).toMatchObject({ id: page.id, path: page.path, accessLabels: ["private"], source: { contentHash: sourceHash } });
  expect(updated!.content).toContain("topic/performance");
  expect(updated!.content).toContain("client/example-studio");
  expect(updated!.content).toContain("platform/wordpress");
  expect(updated!.content).toContain("technology/woocommerce");
  expect(updated!.content).toContain("personal");
  expect(updated!.content).toContain("Keep this annotation.");
  expect(updated!.source!.provenance!.metadata).toMatchObject({ labelingModel: "gpt-6-luna-high", labelingReasoningEffort: "high", labelingStatus: "complete", labelingSourceHash: sourceHash, topics: '["page-speed","performance"]' });
  expect(await engine.store!.query("SELECT status,model_identity FROM brain_document_processing WHERE document_id=$1 AND kind='labeling'", [page.id])).toEqual([{ status: "complete", model_identity: "gpt-6-luna-high:reasoning=high" }]);
  expect(await engine.store!.query("SELECT id FROM brain_jobs WHERE type='embedding' AND payload->>'documentId'=$1", [page.id])).toHaveLength(0);
  expect(await engine.store!.query("SELECT tags,business_labels FROM brain_topic_label_cache WHERE content_hash=$1 AND model_identity=$2",[sourceHash,"gpt-6-luna-high:reasoning=high"])).toEqual([{tags:["page-speed","performance"],business_labels:["client/example-studio","platform/wordpress","technology/woocommerce"]}]);
  const indexBeforeRetry=await Bun.file(join(engine.repository.root,"Brain Index.md")).text();
  const repeated = await engine.operations.execute(owner, "brain.apply-label-batch", { runId: "gpt6-initial", modelIdentity: "gpt-6-luna-high:reasoning=high", items: [{ documentId: page.id, sourceHash, topics: ["Performance"] }] }) as { completed: string[]; skipped: string[] };
  expect(repeated).toMatchObject({ completed: [], skipped: [page.id] });
  expect(await Bun.file(join(engine.repository.root,"Brain Index.md")).text()).toBe(indexBeforeRetry);
  await expect(engine.operations.execute(owner, "brain.apply-label-batch", { runId: "gpt6-initial", modelIdentity: "gpt-6-luna-high:reasoning=high", items: [{ documentId: page.id, sourceHash: "b".repeat(64), topics: ["Stale"] }] })).rejects.toMatchObject({ code: "stale_label_result" });
  const search = await engine.operations.execute({ scope: "read", principal: "test", tenantId: "local" }, "retrieval.search", { query: "WordPress performance", options: { mode: "keyword" } }) as { results: Array<{ path: string; metadata?: Record<string, unknown> }> };
  expect(search.results.find((row) => row.path === page.path)?.metadata).toMatchObject({ topicTags: ["page-speed", "performance"], businessLabels: ["client/example-studio", "platform/wordpress", "technology/woocommerce"] });
  const edited=(await engine.repository.getPage(page.path))!;
  const withoutDescriptiveTags=edited.content.split("\n").map(line=>line.startsWith("tags:")?'tags: ["personal"]':line).join("\n");
  await engine.repository.putPage(edited.path,withoutDescriptiveTags,edited.revision,edited.source);
  const afterRemoval=await engine.operations.execute({scope:"read",principal:"test",tenantId:"local"},"retrieval.search",{query:"WordPress performance",options:{mode:"keyword"}}) as {results:Array<{path:string;metadata?:Record<string,unknown>}>};
  expect(afterRemoval.results.find(row=>row.path===page.path)?.metadata).toMatchObject({topicTags:[],businessLabels:[]});
  expect(await engine.repository.verify()).toMatchObject({ valid: true });
 } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
});

test("completed Fathom reclassification requires explicit inclusion and preserves meeting content", async () => {
 const root=await mkdtemp(join(tmpdir(),"runtime-fathom-relabels-"));
 const config={...defaultConfig({}),stateRoot:join(root,"state")};
 const engine=await createBrainEngine({repositoryRoot:join(root,"brain"),storePath:join(root,"store"),config});
 try {
  await execFile("git",["-C",engine.repository.root,"config","user.name","Test"]);
  await execFile("git",["-C",engine.repository.root,"config","user.email","test@example.invalid"]);
  const sourceHash="f".repeat(64), sourceUrl="https://fathom.video/share/test";
  const body="<!-- brain:managed:start -->\n# Example Studio website review\n\n- **Source:** "+sourceUrl+"\n\nWordPress updates.\n<!-- brain:managed:end -->\n\n## Notes\nKeep my annotation.";
  const page=await engine.repository.putPage("meetings/fathom/test.md",'---\ntags: ["personal"]\n---\n\n'+body,undefined,{type:"fathom:test",externalId:"meeting-test",contentHash:sourceHash,visibilityLabels:["private"],updatedAt:"2025-01-01T00:00:00Z",provenance:{sourceType:"fathom",retrievedAt:"2025-01-01T00:00:00Z",metadata:{provider:"fathom",labelingStatus:"complete",labelingModel:"gemma4:31b",sourceUrl}}});
  const input={runId:"fathom-business-refresh",modelIdentity:"gpt-6-luna-high:reasoning=high",items:[{documentId:page.id,sourceHash,topics:["website-maintenance"],businessLabels:["client/example-studio","company/example-agency","platform/wordpress"]}]};
  await expect(engine.operations.execute(owner,"brain.apply-label-batch",input)).rejects.toMatchObject({code:"completed_source_skipped"});
  expect((await engine.repository.getPage(page.path))!.content).toBe(page.content);
  await expect(engine.operations.execute(owner,"brain.apply-label-batch",{...input,includeCompletedFathom:true,items:[{...input.items[0],sourceHash:"a".repeat(64)}]})).rejects.toMatchObject({code:"stale_label_result"});
  const result=await engine.operations.execute(owner,"brain.apply-label-batch",{...input,includeCompletedFathom:true});
  expect(result).toMatchObject({completed:[page.id],skipped:[]});
  const updated=(await engine.repository.getPage(page.path))!;
  expect(updated).toMatchObject({id:page.id,path:page.path,accessLabels:["private"],source:{externalId:"meeting-test",updatedAt:"2025-01-01T00:00:00Z"}});
  expect(updated.content).toContain(body);
  expect(updated.content).toContain('"personal"');
  expect(updated.source!.provenance!.metadata).toMatchObject({businessLabels:'["client/example-studio","company/example-agency","platform/wordpress"]',recordingLinks:JSON.stringify([sourceUrl]),recordingAvailable:"true"});
  expect(await engine.operations.execute(owner,"brain.apply-label-batch",{...input,includeCompletedFathom:true})).toMatchObject({completed:[],skipped:[page.id]});
  const manualProperties=updated.content.split("\n").map(line=>line.startsWith("tags:")?'tags:\n  - personal\n  - client/manual-client\n  - topic/manual-topic':line.startsWith("recording_links:")?'recording_links: []':line).join("\n");
  await engine.repository.putPage(updated.path,manualProperties,updated.revision,updated.source);
  const search=await engine.operations.execute({scope:"read",principal:"test",tenantId:"local"},"retrieval.search",{query:"WordPress",options:{mode:"keyword"}}) as {results:Array<{path:string;metadata?:Record<string,unknown>}>};
  expect(search.results.find(row=>row.path===page.path)?.metadata).toMatchObject({businessLabels:["client/manual-client"],topicTags:["manual-topic"],recordingLinks:[]});
 } finally {await engine.close();await rm(root,{recursive:true,force:true});}
});

test("external label retries repair interrupted embedding scheduling without rewriting labels", async () => {
 const root=await mkdtemp(join(tmpdir(),"runtime-label-embedding-recovery-"));
 const config={...defaultConfig({}),stateRoot:join(root,"state"),providers:{embedding:{endpoint:"http://127.0.0.1:11434/api/embed",model:"test-embedding",dimensions:2,privacy:"local" as const}}};
 const engine=await createBrainEngine({repositoryRoot:join(root,"brain"),storePath:join(root,"store"),config});
 try {
  await execFile("git",["-C",engine.repository.root,"config","user.name","Test"]);
  await execFile("git",["-C",engine.repository.root,"config","user.email","test@example.invalid"]);
  const sourceHash="c".repeat(64);
  const page=await engine.repository.putPage("codex/recover-labels.md","WordPress checkout maintenance.",undefined,{type:"legacy-archive",externalId:"recover-labels",contentHash:sourceHash});
  const input={runId:"recover-external-label-queue",modelIdentity:"gpt-6-luna-high:reasoning=high",items:[{documentId:page.id,sourceHash,topics:[],businessLabels:["company/example-agency","platform/wordpress"]}]};
  const query=engine.store!.query.bind(engine.store!);
  let interrupted=false;
  engine.store!.query=async(sql,parameters)=>{
   if(!interrupted&&sql.includes("INSERT INTO brain_jobs")){interrupted=true;throw new Error("simulated queue interruption");}
   return query(sql,parameters);
  };
  await expect(engine.operations.execute(owner,"brain.apply-label-batch",input)).rejects.toThrow("simulated queue interruption");
  engine.store!.query=query;
  const committed=(await engine.repository.getPage(page.path))!;
  expect(committed.source?.provenance?.metadata).toMatchObject({labelingStatus:"complete",labelingSourceHash:sourceHash});
  expect(await engine.operations.execute(owner,"brain.apply-label-batch",input)).toMatchObject({completed:[],skipped:[page.id]});
  const jobs=await query<{id:string;type:string;payload:Record<string,unknown>;dependency_ids:string[]}>("SELECT id,type,payload,dependency_ids FROM brain_jobs ORDER BY type");
  expect(jobs.map(job=>job.type)).toEqual(["embedding","projection"]);
  const embedding=jobs.find(job=>job.type==="embedding")!, projection=jobs.find(job=>job.type==="projection")!;
  const modelIdentity=engine.providers.embedding!.model.fingerprint??engine.providers.embedding!.model.id;
  expect(embedding.payload).toMatchObject({documentId:page.id,contentHash:committed.contentHash,modelIdentity});
  expect(embedding.dependency_ids).toEqual([projection.id]);
  expect(await query("SELECT content_hash,model_identity,status FROM brain_document_processing WHERE document_id=$1 AND kind='embedding'",[page.id])).toEqual([{content_hash:committed.contentHash,model_identity:modelIdentity,status:"pending"}]);
  expect(await engine.operations.execute(owner,"brain.apply-label-batch",input)).toMatchObject({completed:[],skipped:[page.id]});
  expect(await query("SELECT id FROM brain_jobs ORDER BY id")).toEqual(jobs.map(job=>({id:job.id})).sort((a,b)=>a.id.localeCompare(b.id)));
  expect((await engine.repository.getPage(page.path))!.revision).toBe(committed.revision);
 } finally {await engine.close();await rm(root,{recursive:true,force:true});}
});
