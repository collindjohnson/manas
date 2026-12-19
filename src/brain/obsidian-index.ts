import { contentDigest, sourceText } from "./topic-labeling";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import type { BrainRepository, BrainSnapshot } from "./repository";
import type { BrainStore } from "./store";
const INDEX = "Brain Index.md", START = "<!-- manas:index:start -->", END = "<!-- manas:index:end -->";
type Row = { id: string; path: string; source_type: string | null; content_hash: string; source_metadata: Record<string, unknown> };
const obj = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
function details(row: Row) { const source = obj(obj(row.source_metadata).source); return obj(source.provenance); }
function topics(row: Row): string[] { try { const items = JSON.parse(String(obj(details(row).metadata).topics ?? "[]")); return Array.isArray(items) ? items.filter((item): item is string => typeof item === "string") : []; } catch { return []; } }
function businessLabels(row: Row): string[] { try { const items = JSON.parse(String(obj(details(row).metadata).businessLabels ?? "[]")); return Array.isArray(items) ? items.filter((item): item is string => typeof item === "string") : []; } catch { return []; } }
function link(path: string, root: string) {
 const target=path.replaceAll("\\", "/"), display=target.replace(/\.md$/i, "");
 if(!/[\[\]#|^:%<>?\r\n]/.test(target)) return "[["+display+"]]";
 // Search reserved canonical paths: Obsidian treats # in open URIs as a heading.
 const encode=(value:string)=>encodeURIComponent(value).replace(/[!()*]/g,char=>"%"+char.charCodeAt(0).toString(16).toUpperCase());
 const query='path:"'+target.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"';
 const destination="obsidian://search?vault="+encode(basename(root))+"&query="+encode(query);
 return "["+display.replace(/([\\\[\]])/g,"\\$1")+"](<"+destination+">)";
}
function section(root: string, title: string, groups: Map<string, Array<{ path: string; title: string }>>) { const lines = ["## " + title, ""]; for (const [key, rows] of [...groups].sort(([a], [b]) => a.localeCompare(b))) lines.push("### " + key, "", ...rows.sort((a,b) => a.path.localeCompare(b.path)).map(row => "- " + link(row.path, root) + " — " + row.title), ""); if (!groups.size) lines.push("_No notes yet._", ""); return lines.join("\n"); }
export async function currentSourceHash(repository: BrainRepository, snapshot: BrainSnapshot, id: string): Promise<string> {
 const entry=snapshot.pages.find(page=>page.id===id);
 if(!entry)throw new Error("index document missing from canonical snapshot");
 let content:string|undefined;
 try { const local=await readFile(join(repository.root,entry.path),"utf8"); if(contentDigest(local)===entry.contentHash)content=local; } catch { }
 const page=content===undefined?await repository.readPage(snapshot,id):{...entry,content,deleted:Boolean(entry.deleted)};
 return contentDigest(sourceText(page));
}
export async function refreshObsidianBrainIndex(repository: BrainRepository, store: BrainStore, models: { embedding?: string; embeddingIdentity?: string; labeling?: string; labelingIdentity?: string } = {}) {
 const snapshot = await repository.snapshot();
 await store.query("UPDATE brain_document_processing p SET status='pending',started_at=NULL,updated_at=now() WHERE p.tenant_id='local' AND p.brain_id=$1 AND p.status='processing' AND NOT EXISTS (SELECT 1 FROM brain_jobs j WHERE j.tenant_id=p.tenant_id AND j.type=CASE WHEN p.kind='labeling' THEN 'topic-labeling' ELSE 'embedding' END AND j.status='running' AND j.lease_expires_at>now() AND (j.payload->>'documentId'=p.document_id OR (p.kind='embedding' AND NOT (j.payload ? 'documentId'))) AND (j.payload->>'modelIdentity'=p.model_identity OR NOT (j.payload ? 'modelIdentity')) AND (j.payload->>'contentHash'=p.content_hash OR NOT (j.payload ? 'contentHash')))",[snapshot.brainId]);
 // A manual or backfill retry can requeue a job before its handler runs.
 // Reflect only exact document/hash/model matches in this canonical brain.
 await store.query("UPDATE brain_document_processing p SET status=CASE WHEN EXISTS (SELECT 1 FROM brain_jobs j WHERE j.tenant_id=p.tenant_id AND j.type=CASE WHEN p.kind='labeling' THEN 'topic-labeling' ELSE 'embedding' END AND j.status='running' AND j.lease_expires_at>now() AND j.payload->>'repositoryRoot'=$2 AND j.payload->>'documentId'=p.document_id AND j.payload->>'contentHash'=p.content_hash AND j.payload->>'modelIdentity'=p.model_identity) THEN 'processing' ELSE 'pending' END,last_error=NULL,updated_at=now() WHERE p.tenant_id='local' AND p.brain_id=$1 AND p.status='failed' AND EXISTS (SELECT 1 FROM brain_jobs j WHERE j.tenant_id=p.tenant_id AND j.type=CASE WHEN p.kind='labeling' THEN 'topic-labeling' ELSE 'embedding' END AND (j.status='pending' OR (j.status='running' AND j.lease_expires_at>now())) AND j.payload->>'repositoryRoot'=$2 AND j.payload->>'documentId'=p.document_id AND j.payload->>'contentHash'=p.content_hash AND j.payload->>'modelIdentity'=p.model_identity)",[snapshot.brainId,repository.root]);
 const rows = await store.query<Row>("SELECT id,path,source_type,content_hash,source_metadata FROM brain_documents WHERE tenant_id='local' AND brain_id=$1 AND deleted_at IS NULL AND path<>$2 ORDER BY path", [snapshot.brainId, INDEX]);
 const identities=[snapshot.brainId,"local",models.embeddingIdentity??models.embedding??"",models.labelingIdentity??models.labeling??""];
 const labels = await store.query<{ document_id: string; kind: string; status: string; content_hash: string; completed_at: string | null }>("SELECT p.document_id,p.kind,p.status,p.content_hash,p.completed_at FROM brain_document_processing p JOIN brain_documents d ON d.id=p.document_id AND d.tenant_id=p.tenant_id AND d.brain_id=p.brain_id WHERE p.tenant_id=$2 AND p.brain_id=$1 AND d.deleted_at IS NULL AND ((p.kind='embedding' AND p.model_identity=$3 AND p.content_hash=d.content_hash) OR (p.kind='labeling' AND p.model_identity=$4))", identities);
 const successes=await store.query<{document_id:string;kind:string;model_identity:string;completed_at:string}>("SELECT document_id,kind,model_identity,max(completed_at) AS completed_at FROM brain_document_processing WHERE tenant_id=$2 AND brain_id=$1 AND status='complete' AND ((kind='embedding' AND model_identity=$3) OR kind='labeling') GROUP BY document_id,kind,model_identity",identities.slice(0,3));
 const labelMap = new Map(labels.map(row => [row.document_id + ":" + row.kind + ":" + row.content_hash, row]));
 // Current processing records already establish status. Count vectors only for
 // legacy documents without a record, rather than scanning every vault chunk.
 const fallbackIds=models.embedding?rows.filter(row=>!labelMap.has(row.id+":embedding:"+row.content_hash)).map(row=>row.id):[];
 const embedded = fallbackIds.length ? await store.query<{ document_id: string; total: number; done: number }>("SELECT c.document_id,count(*)::int total,count(e.chunk_id)::int done FROM brain_chunks c JOIN brain_documents d ON d.id=c.document_id LEFT JOIN brain_chunk_embeddings e ON e.chunk_id=c.id AND e.tenant_id=d.tenant_id AND e.brain_id=d.brain_id AND e.model_fingerprint=$2 WHERE d.tenant_id='local' AND d.brain_id=$1 AND d.deleted_at IS NULL AND d.id IN (SELECT jsonb_array_elements_text($3::jsonb)) GROUP BY c.document_id", [snapshot.brainId, models.embeddingIdentity ?? models.embedding ?? "",JSON.stringify(fallbackIds)]) : [];
 const embedMap = new Map(embedded.map(row => [row.document_id, row]));
 const successMap=new Map(successes.map(row=>[row.document_id+":"+row.kind+":"+row.model_identity,row.completed_at]));
 const sources = new Map<string, Array<{path:string;title:string}>>(), projects = new Map<string, Array<{path:string;title:string}>>(), topicsMap = new Map<string, Array<{path:string;title:string}>>(), businessMap = new Map<string, Array<{path:string;title:string}>>(), statuses: string[] = [];
 for (const row of rows) {
  const title = row.path.split("/").at(-1)?.replace(/\.md$/i, "") ?? row.path;
  const add = (map: Map<string, Array<{path:string;title:string}>>, key: string) => { const items = map.get(key) ?? []; items.push({path:row.path,title}); map.set(key,items); };
  const provenance = details(row), sourceMeta = obj(provenance.metadata); add(sources, str(sourceMeta.provider) ?? str(obj(row.source_metadata).provider) ?? str(provenance.sourceType) ?? row.source_type ?? "manual"); const project = str(sourceMeta.project); if (project) add(projects, project); for (const topic of topics(row)) add(topicsMap, topic); for (const label of businessLabels(row)) add(businessMap, label);
  const source=obj(obj(row.source_metadata).source), sourceHash=str(source.contentHash) ?? await currentSourceHash(repository,snapshot,row.id);
  const label = labelMap.get(row.id + ":labeling:" + sourceHash), embeddingWork = labelMap.get(row.id + ":embedding:" + row.content_hash), embedding = embedMap.get(row.id), embState = !models.embedding ? "not configured" : embeddingWork?.status ?? (embedding && embedding.total > 0 && embedding.done === embedding.total ? "complete" : "pending");
  const labelModel=str(sourceMeta.labelingModel), labelCurrent=sourceMeta.labelingStatus==="complete"&&sourceMeta.labelingSourceHash===sourceHash;
  const effectiveLabelStatus=labelCurrent?"complete":!models.labeling?"not configured":label?.status??"not queued", effectiveLabelModel=labelCurrent?labelModel:models.labeling;
  const embeddedAt=successMap.get(row.id+":embedding:"+(models.embeddingIdentity??models.embedding??"")),labeledAt=successMap.get(row.id+":labeling:"+(labelCurrent?(str(sourceMeta.labelingIdentity)??models.labelingIdentity??models.labeling??""):(models.labelingIdentity??models.labeling??"")));
  statuses.push("- " + link(row.path, repository.root) + " — embedding **" + embState + "** (" + (models.embedding ?? "unconfigured") + ")" + (embeddedAt ? "; last embedded " + new Date(embeddedAt).toISOString() : "") + "; labels **" + effectiveLabelStatus + "** (" + (effectiveLabelModel ?? "unconfigured") + ")" + (labeledAt ? "; last labeled " + new Date(labeledAt).toISOString() : ""));
 }
 const body = ["# Brain Index", "", "Updated " + new Date().toISOString(), "", "Generated navigation and processing status. Keep personal notes outside Manas-managed transcript markers.", "", section(repository.root, "By source", sources), section(repository.root, "By project", projects), section(repository.root, "By topic", topicsMap), section(repository.root, "By business label", businessMap), "## Processing status", "", "Embedding model: " + (models.embedding ?? "not configured"), "Labeling model: " + (models.labeling ?? "not configured"), "", ...(statuses.length ? statuses : ["_No documents yet._"]), ""].join("\n");
 const target = join(repository.root, INDEX); let old = ""; try { old = await readFile(target, "utf8"); } catch { }
 const personal = old.replace(new RegExp(START + "[\\s\\S]*?" + END), "").trim(), next = (personal ? personal + "\n\n" : "") + START + "\n" + body + "\n" + END + "\n";
 if (old !== next) await writeFile(target, next, { mode: 0o600 });
 const exclude = join(repository.root, ".git", "info", "exclude"); let ignored = ""; try { ignored = await readFile(exclude, "utf8"); } catch { }
 const gitPath = relative(repository.root, target).split(sep).join("/");
 for (const item of ["/" + gitPath, "/.obsidian/"]) if (!ignored.split(/\r?\n/).includes(item)) { await appendFile(exclude, (ignored && !ignored.endsWith("\n") ? "\n" : "") + item + "\n", { mode: 0o600 }); ignored += item + "\n"; }
 return { path: target, documents: rows.length };
}
