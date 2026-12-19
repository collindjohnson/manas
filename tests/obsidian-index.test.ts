import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const indexerModule = ["..", "src", "brain", "obsidian-index"].join(String.fromCharCode(47));
const { refreshObsidianBrainIndex } = await import(indexerModule);

test("Brain Index shows model names while matching embedding state by model identity", async () => {
	const root = await mkdtemp(join(tmpdir(), "manas-obsidian-index-"));
	try {
		await mkdir(join(root, ".git", "info"), { recursive: true });
		await writeFile(join(root, "Brain Index.md"), "# Personal notes\n\nKeep this note.\n\n<!-- manas:index:start -->\nold generated content\n<!-- manas:index:end -->\n");
		const queries: Array<{ sql: string; parameters: unknown[] }> = [];
		const store = {
			async query(sql: string, parameters: unknown[] = []) {
				queries.push({ sql, parameters });
				if (sql.startsWith("SELECT id,path,source_type")) return [{ id: "doc-1", path: "codex/Search notes.md", source_type: "legacy-archive", content_hash: "page-hash", source_metadata: { source: { contentHash: "source-hash", provenance: { sourceType: "legacy-archive", metadata: { provider: "codex", topics: '["search"]', project: "manas" } } } } }];
				if (sql.startsWith("SELECT p.document_id,p.kind,p.status")) return [
					{ document_id: "doc-1", kind: "embedding", content_hash: "page-hash", status: "complete", updated_at: "2026-10-22T00:00:00.000Z", completed_at: "2026-10-22T00:00:00.000Z" },
					{ document_id: "doc-1", kind: "labeling", content_hash: "source-hash", status: "complete", updated_at: "2026-10-22T00:00:00.000Z", completed_at: "2026-10-22T00:00:00.000Z" },
				];
				if (sql.startsWith("SELECT c.document_id,count(*)::int total")) return [{ document_id: "doc-1", total: 1, done: 1 }];
				return [];
			},
		} as unknown as Parameters<typeof refreshObsidianBrainIndex>[1];
		const repository = { root, async snapshot() { return { brainId: "brain-1" }; } } as unknown as Parameters<typeof refreshObsidianBrainIndex>[0];
		const identity = "sha256:embedding-model-identity";
		await refreshObsidianBrainIndex(repository, store, { embedding: "embeddinggemma-2:latest", embeddingIdentity: identity, labeling: "gemma4:31b" });
		const note = await readFile(join(root, "Brain Index.md"), "utf8");
		expect(note).toContain("Keep this note.");
		expect(note).toContain("Embedding model: embeddinggemma-2:latest");
		expect(note).toContain("Labeling model: gemma4:31b");
		expect(note).toContain("embedding **complete** (embeddinggemma-2:latest)");
		expect(note).toContain("labels **complete** (gemma4:31b)");
		expect(note).toContain("[[codex/Search notes]]");
		expect(note).toContain("### codex");
		expect(note).not.toContain("### legacy-archive");
		expect(note).toContain("### manas");
		expect(note).toContain("### search");
		expect(queries.some(query=>query.sql.startsWith("SELECT c.document_id,count(*)::int total"))).toBe(false);
		expect(queries.find(query=>query.sql.startsWith("SELECT p.document_id,p.kind,p.status"))?.parameters[2]).toBe(identity);
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("Brain Index uses current content and model while retaining prior successful processing times", async () => {
 const {createBrainEngine}=await import("../src/engine");
 const {defaultConfig}=await import("../src/config");
 const {indexBrainRepository}=await import("../src/brain/pglite-indexer");
 const {execFileSync}=await import("node:child_process");
 const root=await mkdtemp(join(tmpdir(),"manas-index-current-"));
 const engine=await createBrainEngine({config:defaultConfig({MANAS_STATE:join(root,"state")}),repositoryRoot:join(root,"brain"),storePath:join(root,"store")});
 try {
  execFileSync("git",["-C",engine.repository.root,"config","user.name","Test"]);
  execFileSync("git",["-C",engine.repository.root,"config","user.email","test@example.invalid"]);
  const page=await engine.repository.putPage("codex/current.md","Current searchable content.",undefined,{type:"manas-conversation",externalId:"current",contentHash:"current-source"});
  await indexBrainRepository(engine.store!,engine.repository);
  const brainId=(await engine.repository.getIdentity()).brainId;
  for(const [kind,hash,model,status,date] of [
   ["embedding","old-page","embed-current","complete","2026-01-01T00:00:00Z"],
   ["embedding",page.contentHash,"embed-old","complete","2027-01-01T00:00:00Z"],
   ["embedding",page.contentHash,"embed-current","pending",null],
   ["labeling","old-source","label-current","complete","2026-01-02T00:00:00Z"],
   ["labeling","current-source","label-old","complete","2027-01-02T00:00:00Z"],
   ["labeling","current-source","label-current","processing",null],
  ])await engine.store!.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,kind,content_hash,model_identity,status,completed_at) VALUES ('local',$1,$2,$3,$4,$5,$6,$7)",[brainId,page.id,kind,hash,model,status,date]);
  const models={embedding:"Embedding display name",embeddingIdentity:"embed-current",labeling:"Label display name",labelingIdentity:"label-current"};
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  let note=await readFile(join(engine.repository.root,"Brain Index.md"),"utf8");
  expect(note).toContain("embedding **pending** (Embedding display name); last embedded 2026-01-01T00:00:00.000Z");
  expect(note).toContain("labels **pending** (Label display name); last labeled 2026-01-02T00:00:00.000Z");
  expect(note).not.toContain("2027-01");
  expect(await engine.store!.query("SELECT status FROM brain_document_processing WHERE document_id=$1 AND kind='labeling' AND model_identity='label-current' AND content_hash='current-source'",[page.id])).toEqual([{status:"pending"}]);
  const {enqueueJob,claimJob}=await import("../src/brain/jobs");
  await engine.store!.query("UPDATE brain_document_processing SET status='failed',last_error='model unavailable' WHERE document_id=$1 AND kind='labeling' AND model_identity='label-current' AND content_hash='current-source'",[page.id]);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **failed**");
  const foreign=await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:join(root,"foreign"),documentId:page.id,contentHash:"current-source",modelIdentity:"label-current"}});
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **failed**");
  await engine.store!.query("UPDATE brain_jobs SET status='cancelled' WHERE id=$1",[foreign.id]);
  const job=await enqueueJob(engine.store!,{type:"topic-labeling",payload:{repositoryRoot:engine.repository.root,documentId:page.id,contentHash:"current-source",modelIdentity:"label-current"}});
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **pending**");
  expect(await engine.store!.query("SELECT status,last_error FROM brain_document_processing WHERE document_id=$1 AND kind='labeling' AND model_identity='label-current' AND content_hash='current-source'",[page.id])).toEqual([{status:"pending",last_error:null}]);
  await claimJob(engine.store!,"index-lease-test");
  await engine.store!.query("UPDATE brain_document_processing SET status='processing' WHERE document_id=$1 AND kind='labeling' AND model_identity='label-current' AND content_hash='current-source'",[page.id]);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **processing**");
  await engine.store!.query("UPDATE brain_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",[job.id]);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **pending**");
  await engine.store!.query("UPDATE brain_document_processing SET status='complete',completed_at='2026-02-01T00:00:00Z' WHERE brain_id=$1 AND document_id=$2 AND ((kind='embedding' AND content_hash=$3 AND model_identity='embed-current') OR (kind='labeling' AND content_hash='current-source' AND model_identity='label-current'))",[brainId,page.id,page.contentHash]);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  note=await readFile(join(engine.repository.root,"Brain Index.md"),"utf8");
  expect(note).toContain("embedding **complete** (Embedding display name); last embedded 2026-02-01T00:00:00.000Z");
  expect(note).toContain("labels **complete** (Label display name); last labeled 2026-02-01T00:00:00.000Z");
  const current=await engine.repository.getPage(page.path);
  await engine.repository.putPage(page.path,current!.content,current!.revision,{...current!.source!,provenance:{sourceType:"conversation:codex",retrievedAt:"2026-03-01T00:00:00Z",metadata:{labelingStatus:"complete",labelingModel:"gpt-6-luna-high",labelingIdentity:"gpt-6-luna-high:reasoning=high",labelingSourceHash:"current-source"}}});
  await indexBrainRepository(engine.store!,engine.repository);
  await engine.store!.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,kind,content_hash,model_identity,status,completed_at) VALUES ('local',$1,$2,'labeling','current-source','gpt-6-luna-high:reasoning=high','complete','2026-03-01T00:00:00Z')",[brainId,page.id]);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  note=await readFile(join(engine.repository.root,"Brain Index.md"),"utf8");
  expect(note).toContain("labels **complete** (gpt-6-luna-high); last labeled 2026-03-01T00:00:00.000Z");
  expect(note).not.toContain("last labeled 2026-02-01");
 } finally {await engine.close();await rm(root,{recursive:true,force:true});}
});

test("legacy note labeling status follows source text instead of managed Markdown properties",async()=>{
 const {createBrainEngine}=await import("../src/engine");
 const {defaultConfig}=await import("../src/config");
 const {indexBrainRepository}=await import("../src/brain/pglite-indexer");
 const {contentDigest,sourceText}=await import(indexerModule.replace("obsidian-index","topic-labeling"));
 const {execFileSync}=await import("node:child_process");
 const root=await mkdtemp(join(tmpdir(),"manas-index-legacy-"));
 const engine=await createBrainEngine({config:defaultConfig({MANAS_STATE:join(root,"state")}),repositoryRoot:join(root,"brain"),storePath:join(root,"store")});
 try{
  execFileSync("git",["-C",engine.repository.root,"config","user.name","Test"]);
  execFileSync("git",["-C",engine.repository.root,"config","user.email","test@example.invalid"]);
  let page=await engine.repository.putPage("legacy.md",'---\ntags: ["personal"]\n---\n\nWordPress task for Example Studio.',undefined,{type:"legacy-archive",externalId:"legacy"});
  await indexBrainRepository(engine.store!,engine.repository);
  const brainId=(await engine.repository.getIdentity()).brainId, hash=contentDigest(sourceText(page));
  await engine.store!.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,kind,content_hash,model_identity,status) VALUES ('local',$1,$2,'labeling',$3,'label-current','failed')",[brainId,page.id,hash]);
  const models={labeling:"Gemma",labelingIdentity:"label-current"};
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **failed** (Gemma)");
  page=await engine.repository.putPage(page.path,page.content.replace('["personal"]','["personal","source/codex"]'),page.revision,page.source);
  await indexBrainRepository(engine.store!,engine.repository);
  await engine.store!.query("UPDATE brain_document_processing SET status='complete',completed_at=now() WHERE document_id=$1",[page.id]);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **complete** (Gemma)");
  page=await engine.repository.putPage(page.path,page.content+"\nNew source discussion.",page.revision,page.source);
  await indexBrainRepository(engine.store!,engine.repository);
  await refreshObsidianBrainIndex(engine.repository,engine.store!,models);
  expect(await readFile(join(engine.repository.root,"Brain Index.md"),"utf8")).toContain("labels **not queued** (Gemma)");
 }finally{await engine.close();await rm(root,{recursive:true,force:true});}
});

test("Brain Index counts fallback vectors only for documents without current processing state",async()=>{
 const root=await mkdtemp(join(tmpdir(),"manas-index-fallback-"));
 try {
  await mkdir(join(root,".git","info"),{recursive:true});
  const rows=["tracked","legacy","changed"].map(id=>({id,path:id+".md",content_hash:"current-"+id,source_type:"legacy-archive",source_metadata:{source:{contentHash:"source-"+id}}}));
  const queries:Array<{sql:string;parameters:unknown[]}>=[];
  const store={async query(sql:string,parameters:unknown[]=[]){
   queries.push({sql,parameters});
   if(sql.startsWith("SELECT id,path,source_type"))return rows;
   if(sql.startsWith("SELECT p.document_id,p.kind,p.status"))return [{document_id:"tracked",kind:"embedding",content_hash:"current-tracked",status:"pending"}];
   if(sql.startsWith("SELECT c.document_id,count(*)::int total"))return [{document_id:"legacy",total:2,done:2},{document_id:"changed",total:2,done:1}];
   return [];
  }} as unknown as Parameters<typeof refreshObsidianBrainIndex>[1];
  const repository={root,async snapshot(){return {brainId:"brain-test"};}} as unknown as Parameters<typeof refreshObsidianBrainIndex>[0];
  await refreshObsidianBrainIndex(repository,store,{embedding:"Display model",embeddingIdentity:"model-id"});
  const countQuery=queries.find(q=>q.sql.startsWith("SELECT c.document_id,count(*)::int total"))!;
  expect(countQuery.parameters).toEqual(["brain-test","model-id",JSON.stringify(["legacy","changed"])]);
  expect(countQuery.sql).toContain("d.id IN (SELECT jsonb_array_elements_text($3::jsonb))");
  const note=await readFile(join(root,"Brain Index.md"),"utf8");
  expect(note).toContain("[[tracked]] — embedding **pending**");
  expect(note).toContain("[[legacy]] — embedding **complete**");
  expect(note).toContain("[[changed]] — embedding **pending**");
 }finally{await rm(root,{recursive:true,force:true});}
});

test("Brain Index uses exact-path Obsidian searches for reserved filenames without renaming canonical notes",async()=>{
 const root=await mkdtemp(join(tmpdir(),"manas-index-reserved-links-"));
 try {
  await mkdir(join(root,".git","info"),{recursive:true});
  const paths=["codex/# Release [draft] 100% | phase^1: plan.md","pi/Why [prompts] (v2).md","codex/Ordinary note.md"];
  const rows=paths.map((path,id)=>({id:String(id),path,source_type:"legacy-archive",content_hash:"page-"+id,source_metadata:{source:{contentHash:"source-"+id}}}));
  const store={async query(sql:string){return sql.startsWith("SELECT id,path,source_type")?rows:[];}} as unknown as Parameters<typeof refreshObsidianBrainIndex>[1];
  const repository={root,async snapshot(){return {brainId:"brain-links"};}} as unknown as Parameters<typeof refreshObsidianBrainIndex>[0];
  await refreshObsidianBrainIndex(repository,store);
  const note=await readFile(join(root,"Brain Index.md"),"utf8");
  const destinations=[...note.matchAll(/\]\(<([^>]+)>\)/g)].map(match=>new URL(match[1]!));
  expect(destinations.every(url=>url.protocol==="obsidian:"&&url.hostname==="search"&&url.hash==="")).toBe(true);
  expect(destinations.every(url=>url.searchParams.get("vault")===root.split("/").at(-1))).toBe(true);
  expect(new Set(destinations.map(url=>url.searchParams.get("query")))).toEqual(new Set(paths.slice(0,2).map(path=>'path:"'+path+'"')));
  expect(note).not.toContain("[[codex/# Release");
  expect(note).not.toContain("[[pi/Why [prompts]");
  expect(note).toContain("%23%20Release%20%5Bdraft%5D%20100%25%20%7C%20phase%5E1%3A%20plan");
  expect(note).toContain("[[codex/Ordinary note]]");
 }finally{await rm(root,{recursive:true,force:true});}
});
