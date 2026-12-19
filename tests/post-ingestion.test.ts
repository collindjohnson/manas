import { test, expect } from "bun:test";
import { openPgliteBrainStore } from "../src/brain/store";
import { enqueueJob, claimJob, failJob, cancelJob } from "../src/brain/jobs";
import { queueProcessingJob, queuePostIngestionWork } from "../src/brain/post-ingestion";

test("processing reconciliation resumes failed dependencies without duplicating jobs or undoing owner cancellation",async()=>{
 const store=await openPgliteBrainStore();
 try {
  const projectionInput={type:"projection",payload:{},idempotencyKey:"projection",maxAttempts:1,priority:100};
  const projection=await queueProcessingJob(store,projectionInput);
  const embeddingInput={type:"embedding",payload:{documentId:"doc"},idempotencyKey:"embedding",dependencyIds:[projection.id]};
  const embedding=await queueProcessingJob(store,embeddingInput);
  const running=await claimJob(store,"worker");expect(running?.id).toBe(projection.id);
  await failJob(store,projection.id,"worker","temporary failure",undefined,"local",running!.attempts);
  expect(await claimJob(store,"worker")).toBeUndefined();
  expect(await store.query("SELECT status,last_error FROM brain_jobs WHERE id=$1",[embedding.id])).toMatchObject([{status:"cancelled",last_error:"dependency failed or was cancelled"}]);
  expect((await queueProcessingJob(store,projectionInput)).status).toBe("pending");
  const replacement=await enqueueJob(store,{type:"projection",payload:{},idempotencyKey:"new-projection"});
  const resumed=await queueProcessingJob(store,{...embeddingInput,dependencyIds:[replacement.id]});
  expect(resumed.id).toBe(embedding.id);expect(resumed.status).toBe("pending");expect(resumed.dependencyIds).toEqual([replacement.id]);
  await cancelJob(store,embedding.id);
  expect((await queueProcessingJob(store,embeddingInput)).status).toBe("cancelled");
  expect(await store.query("SELECT count(*)::int AS count FROM brain_jobs")).toMatchObject([{count:3}]);
 } finally {await store.close();}
});

test("generated properties do not duplicate label jobs for legacy notes without an explicit source hash",async()=>{
 const {mkdtemp,rm}=await import("node:fs/promises");
 const {join}=await import("node:path");
 const {tmpdir}=await import("node:os");
 const {execFileSync}=await import("node:child_process");
 const {createBrainEngine}=await import("../src/engine");
 const {defaultConfig}=await import("../src/config");
 const topicModule=["..","src","brain","topic-labeling"].join(String.fromCharCode(47));
 const {applyGeneratedTags,contentDigest,sourceText}=await import(topicModule);
 const root=await mkdtemp(join(tmpdir(),"manas-post-ingestion-hash-"));
 const engine=await createBrainEngine({config:defaultConfig({MANAS_STATE:join(root,"state")}),repositoryRoot:join(root,"brain"),storePath:join(root,"store")});
 try{
  execFileSync("git",["-C",engine.repository.root,"config","user.name","Test"]);
  execFileSync("git",["-C",engine.repository.root,"config","user.email","test@example.invalid"]);
  const page=await engine.repository.putPage("legacy.md","---\ntags: [personal]\n---\n\nWordPress work.\n\n## Notes\nKeep this note.",undefined,{type:"legacy-archive",externalId:"legacy"});
  const properties={source:"codex",contentType:"transcript"};
  const input={store:engine.store!,repository:engine.repository,documents:[{documentId:page.id,properties}],generationProvider:{id:"gemma4:31b",fingerprint:"model-fingerprint"}};
  await queuePostIngestionWork(input);
  await engine.repository.putPage(page.path,applyGeneratedTags(page.content,properties,["wordpress"],["platform/wordpress"]),page.revision,page.source);
  await queuePostIngestionWork(input);
  const jobs=await engine.store!.query<{payload:{contentHash:string}}>("SELECT payload FROM brain_jobs WHERE type=$1",["topic-labeling"]);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.payload.contentHash).toBe(contentDigest(sourceText(page)));
  expect((await engine.repository.getPage(page.path))!.content).toContain("Keep this note.");
 }finally{await engine.close();await rm(root,{recursive:true,force:true});}
});
