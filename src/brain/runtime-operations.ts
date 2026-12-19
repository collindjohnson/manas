import type { Config, ProviderEndpointConfig } from "../config";
import type { BrainRepository } from "./repository";
import type { BrainStore } from "./store";
import type { OperationContext } from "./operation-registry";
import type { EmbeddingProvider, TranscriptionProvider } from "./providers";
import { diagnoseBrain } from "./diagnostics";
import { detectSchemaPack } from "./schema";
import { indexLocalEmbeddings } from "./local-embeddings";
import { enqueueJob } from "./jobs";
import { ensureCurrentBrainProjection, relatedBrainPages, traverseBrainGraph } from "./pglite-indexer";
import { PlainTextExtractor, PdfExtractor, OfficeDocumentExtractor, ArchiveMetadataExtractor, BinaryMetadataExtractor, AudioTranscriptionExtractor, extractLocalFile, createAuditExtractionQuarantineSink } from "../sources/extractors";
import { applyGeneratedTags, contentDigest, currentPage, normalizeBusinessLabel, normalizeTopicTag, sourceText } from "./topic-labeling";
import { setDocumentProcessingStatus } from "./document-processing";
import { queuePostIngestionWork } from "./post-ingestion";
import { refreshObsidianBrainIndex } from "./obsidian-index";
import { parseFrontmatter } from "../archive";

const embeddingDescriptor = { type: "object", required: ["endpoint", "model", "dimensions"], properties: { endpoint: { type: "string" }, model: { type: "string" }, dimensions: { type: "integer", minimum: 1 } }, additionalProperties: false } as const;
const rerankingDescriptor = { type: "object", required: ["endpoint", "model"], properties: { endpoint: { type: "string" }, model: { type: "string" } }, additionalProperties: false } as const;
const empty = { type: "object", properties: {}, additionalProperties: false } as const;
export const externalTopicLabelModelIdentity = "gpt-6-luna-high:reasoning=high";
export const RUNTIME_OPERATION_CATALOG = [
 { name: "runtime.init", scope: "admin", boundary: "local-only", schema: empty },
 { name: "runtime.verify", scope: "admin", boundary: "local-only", schema: { type: "object", properties: { ref: { type: "string" } }, additionalProperties: false } },
 { name: "runtime.doctor", scope: "admin", boundary: "local-only", schema: empty },
 { name: "runtime.schema-candidates", scope: "admin", boundary: "local-only", schema: empty },
 { name: "runtime.source-inventory", scope: "admin", boundary: "local-only", schema: empty },
 { name: "runtime.assert-providers", scope: "admin", boundary: "local-only", schema: { type: "object", properties: { embedding: embeddingDescriptor, reranking: rerankingDescriptor }, additionalProperties: false } },
 { name: "runtime.extract", scope: "admin", boundary: "local-only", schema: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false } },
 { name: "projection.rebuild.enqueue", scope: "admin", boundary: "local-only", schema: { type: "object", required: ["idempotencyKey"], properties: { idempotencyKey: { type: "string", minLength: 1, maxLength: 256 } }, additionalProperties: false } },
 { name: "projection.embed.enqueue", scope: "admin", boundary: "local-only", schema: { type: "object", required: ["idempotencyKey"], properties: { idempotencyKey: { type: "string", minLength: 1, maxLength: 256 } }, additionalProperties: false } },
 { name: "projection.embed", scope: "admin", boundary: "local-only", schema: empty },
 { name: "brain.backfill", scope: "admin", boundary: "local-only", schema: { type: "object", properties: { batchSize: { type: "integer", minimum: 1, maximum: 100 }, runId: { type: "string", minLength: 1, maxLength: 128 } }, additionalProperties: false } },
 { name: "brain.apply-label-batch", scope: "admin", boundary: "local-only", schema: { type: "object", required: ["runId", "modelIdentity", "items"], properties: { includeCompletedFathom: { type: "boolean" }, runId: { type: "string", minLength: 1, maxLength: 128 }, modelIdentity: { type: "string", const: externalTopicLabelModelIdentity }, items: { type: "array", minItems: 1, maxItems: 32, items: { type: "object", required: ["documentId", "sourceHash", "topics"], properties: { documentId: { type: "string", minLength: 1, maxLength: 256 }, sourceHash: { type: "string", minLength: 64, maxLength: 64 }, topics: { type: "array", maxItems: 8, items: { type: "string", maxLength: 96 } }, businessLabels: { type: "array", maxItems: 12, items: { type: "string", maxLength: 128 } } }, additionalProperties: false } } }, additionalProperties: false } },
 { name: "retrieval.traverse", scope: "read", boundary: "remote-safe", schema: { type: "object", required: ["path"], properties: { path: { type: "string" }, depth: { type: "integer", minimum: 1, maximum: 5 } }, additionalProperties: false } },
] as const;
export type RuntimeDependencies = { repository: BrainRepository; store?: BrainStore; config?: Config; embeddingProvider?: EmbeddingProvider; generationProvider?: { id?: string; fingerprint?: string }; transcriptionProvider?: TranscriptionProvider };
const fail = (code: string, message: string, fix: string): never => { throw Object.assign(new Error(message), { code, retryable: false, suggestedFix: fix }); };
export async function executeRuntimeOperation(dependencies: RuntimeDependencies, context: OperationContext, name: string, input: Record<string, unknown>) {
 const { repository, store } = dependencies;
 if (name !== "retrieval.traverse" && (context.scope !== "admin" || context.allowedAccessLabels !== undefined)) fail("owner_access_required", "This runtime operation requires owner administration.", "Use the authenticated local owner service.");
 if (context.tenantId && context.tenantId !== "local") fail("unauthorized", "Brain scope is not authorized.", "Select an authorized brain.");
 if (name === "runtime.init" && !context.brainId) await repository.initialize();
 // Standalone extraction may be used without initializing a knowledge repository.
 const identity = name === "runtime.extract" && !context.brainId ? undefined : await repository.getIdentity();
 if (context.brainId && context.brainId !== identity?.brainId) fail("unauthorized", "Brain scope is not authorized.", "Select an authorized brain.");
 context.signal?.throwIfAborted();
 const requiredStore = () => store ?? fail("store_not_configured", "An operational store is required.", "Start the service or pass --store <directory> outside the Git brain.");
 if (name === "runtime.init") { await repository.ensureInitialCommit(); return { initialized: true, root: repository.root }; }
 if (name === "runtime.verify") return repository.verify(input.ref as string | undefined);
 if (name === "runtime.doctor") return diagnoseBrain(repository, store);
 if (name === "runtime.schema-candidates") return { candidates: detectSchemaPack((await repository.listPages()).map((page) => page.path)) };
 if (name === "runtime.source-inventory") {
  const sources = new Map<string, { id: string; documents: number; stale: number }>();
  for (const page of await repository.listPages(true)) if (page.source) {
   const value = sources.get(page.source.type) ?? { id: page.source.type, documents: 0, stale: 0 };
   value.documents++; if (page.stale) value.stale++; sources.set(value.id, value);
  }
  return { sources: [...sources.values()].sort((a, b) => a.id.localeCompare(b.id)) };
 }
 if (name === "runtime.assert-providers") {
  const config = dependencies.config ?? fail("provider_config_missing", "Runtime provider configuration is unavailable.", "Configure providers on the service.");
  const descriptor = (value?: ProviderEndpointConfig) => value && ({ endpoint: value.endpoint.replace(/\/$/, ""), model: value.model, ...(value.dimensions !== undefined ? { dimensions: value.dimensions } : {}) });
  const configured = { embedding: descriptor(config.providers?.embedding), reranking: descriptor(config.providers?.reranking ?? (config.brain?.rerankerEndpoint && config.brain.rerankerModel ? { endpoint: config.brain.rerankerEndpoint, model: config.brain.rerankerModel, privacy: "local" } : undefined)) };
  for (const kind of ["embedding", "reranking"] as const) if (input[kind] !== undefined) {
   const requested = input[kind] as Record<string, unknown>, actual = configured[kind];
   if (!actual || typeof requested.endpoint !== "string" || requested.endpoint.replace(/\/$/, "") !== actual.endpoint || requested.model !== actual.model || kind === "embedding" && requested.dimensions !== (actual as { dimensions?: number }).dimensions) fail("provider_config_mismatch", "CLI model flags differ from the running service configuration.", "Configure the service with the requested local provider and restart it, or omit the legacy flags.");
  }
  return { matched: true };
 }
 if (name === "brain.apply-label-batch") {
  const operational=requiredStore(), brainId=identity!.brainId;
  if(input.modelIdentity!==externalTopicLabelModelIdentity||typeof input.runId!=="string"||!Array.isArray(input.items)||input.items.length<1||input.items.length>32) fail("invalid_external_labels","Label batch identity or size is invalid.","Use the current GPT-6 Luna High identity and a batch of 1 to 32 documents.");
  const snapshot=await repository.snapshot(), seen=new Set<string>();
  const inputItems=input.items as unknown[];
  const batch=inputItems.map((value:unknown)=>{
   if(!value||typeof value!=="object"||Array.isArray(value)) fail("invalid_external_labels","A label entry is invalid.","Provide documentId, sourceHash, up to eight topics, and optional structured business labels.");
   const item=value as Record<string,unknown>;
   if(typeof item.documentId!=="string"||typeof item.sourceHash!=="string"||!Array.isArray(item.topics)||item.topics.length>8||item.topics.some(tag=>typeof tag!=="string"||tag.length>96)||item.businessLabels!==undefined&&(!Array.isArray(item.businessLabels)||item.businessLabels.length>12||item.businessLabels.some(tag=>typeof tag!=="string"||tag.length>128))||seen.has(item.documentId)) fail("invalid_external_labels","A label entry is invalid or duplicated.","Use unique document IDs, valid source hashes, and at most eight topic tags.");
   seen.add(item.documentId as string); return {documentId:item.documentId as string,sourceHash:item.sourceHash as string,topics:item.topics as string[],businessLabels:(item.businessLabels??[]) as string[]};
  });
  const prepared=[];
  for(const item of batch){
   const entry=snapshot.pages.find(page=>page.id===item.documentId&&!page.deleted);
   if(!entry) fail("stale_label_result","The labeled document no longer exists.","Read the current note and classify its current source revision.");
   const page=await repository.readPage(snapshot,entry!.id), sourceHash=entry!.source?.contentHash??contentDigest(sourceText(page));
   if(sourceHash!==item.sourceHash) fail("stale_label_result","The source changed after it was labeled.","Read the current note and classify its current source revision.");
   const source=entry!.source, metadata=source?.provenance?.metadata??{};
   if(source?.type?.startsWith("fathom:")&&metadata.labelingStatus==="complete"&&input.includeCompletedFathom!==true) fail("completed_source_skipped","Completed Fathom labels are protected from repeat backfill.","Omit completed Fathom notes or explicitly set includeCompletedFathom for a deliberate reclassification.");
   const topicInputs=item.topics as string[];
   const topics=[...new Set(topicInputs.map(normalizeTopicTag).filter((tag):tag is string=>Boolean(tag)))].sort();
   for(const topic of topicInputs) if(/^(source|type|project|client|company|platform|work|technology|access|visibility)\//i.test(topic.trim())) fail("invalid_external_labels","Structured or access labels must not be submitted as topics.","Use topics for descriptive subjects and businessLabels for client, company, platform, work, or technology labels.");
   const businessLabels=[...new Set(item.businessLabels.map((tag:string)=>normalizeBusinessLabel(tag)).filter((tag):tag is string=>Boolean(tag)))].sort();
   prepared.push({item,page,source,metadata,sourceHash,topics,businessLabels});
  }
  const completed:string[]=[],skipped:string[]=[],runCheckpointKey=`topic-label-backfill:${String(input.runId)}`;
  const savedCheckpoint=await operational.query<{value:unknown}>("SELECT value FROM brain_operational_state WHERE key=$1",[runCheckpointKey]);
  const savedValue=typeof savedCheckpoint[0]?.value==="string"?JSON.parse(savedCheckpoint[0].value):savedCheckpoint[0]?.value;
  const checkpointIds=new Set<string>(savedValue&&typeof savedValue==="object"&&!Array.isArray(savedValue)&&Array.isArray((savedValue as Record<string,unknown>).completedIds)?((savedValue as Record<string,unknown>).completedIds as unknown[]).filter((id):id is string=>typeof id==="string"):[]);
  const saveCheckpoint=async(documentId:string,sourceHash:string)=>{
   checkpointIds.add(documentId);
   await operational.query("INSERT INTO brain_operational_state (key,value,updated_at) VALUES ($1,$2::jsonb,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()",[runCheckpointKey,JSON.stringify({version:1,runId:input.runId,modelIdentity:externalTopicLabelModelIdentity,completedIds:[...checkpointIds].sort(),lastDocumentId:documentId,sourceHash,updatedAt:new Date().toISOString()})]);
  };
  for(const record of prepared){
   context.signal?.throwIfAborted();
   const {item,page,source,metadata,sourceHash,topics,businessLabels}=record;
   if(metadata.labelingStatus==="complete"&&metadata.labelingModel==="gpt-6-luna-high"&&metadata.labelingReasoningEffort==="high"&&metadata.labelingSourceHash===sourceHash){skipped.push(page.id);await saveCheckpoint(page.id,sourceHash);continue;}
   const providerName=metadata.provider??source?.type?.replace(/^.*:/,"")??page.path.split("/")[0]??"chat";
   const project=metadata.project??(source?.type==="legacy-archive"?parseFrontmatter(page.content)?.values.project:undefined);
   const sourceUrl=metadata.sourceUrl??page.content.match(/^- \*\*Source:\*\* (https?:\/\/\S+)/m)?.[1];
   const fathom=source?.type?.startsWith("fathom:")===true;
   const recordingLinks=fathom?[...new Set([...(sourceUrl?[sourceUrl]:[]),...([...page.content.matchAll(/^- \*\*Recording:\*\* \[([^\]]+)\]\(([^)]+)\)/gm)].map(match=>match[2]!))])]:undefined;
   const properties={source:providerName,contentType:metadata.contentType??"transcript",...(typeof project==="string"?{project}:{}),...(sourceUrl?{sourceUrl}:{}),...(fathom?{recordingAvailable:Boolean(recordingLinks?.length),recordingLinks}: {})};
   const updated=applyGeneratedTags(page.content,properties,topics,businessLabels);
   const nextMetadata={...metadata,topics:JSON.stringify(topics),businessLabels:JSON.stringify(businessLabels),labelingModel:"gpt-6-luna-high",labelingReasoningEffort:"high",labelingIdentity:externalTopicLabelModelIdentity,labelingSourceHash:sourceHash,labelingStatus:"complete",provider:String(providerName),contentType:String(properties.contentType),...(typeof project==="string"?{project}:{}),...(sourceUrl?{sourceUrl}:{}),...(fathom?{recordingAvailable:String(properties.recordingAvailable),recordingLinks:JSON.stringify(recordingLinks)}:{})};
   const updatedSource=source?{...source,provenance:{...source.provenance,sourceType:source.provenance?.sourceType??source.type,retrievedAt:new Date().toISOString(),metadata:nextMetadata}}:undefined;
   await repository.putPage(page.path,updated,page.revision,updatedSource,await repository.head());
   await operational.query("INSERT INTO brain_topic_label_cache (tenant_id,brain_id,content_hash,model_identity,tags,business_labels) VALUES ('local',$1,$2,$3,$4::jsonb,$5::jsonb) ON CONFLICT (tenant_id,brain_id,content_hash,model_identity) DO UPDATE SET tags=EXCLUDED.tags,business_labels=EXCLUDED.business_labels",[brainId,sourceHash,externalTopicLabelModelIdentity,JSON.stringify(topics),JSON.stringify(businessLabels)]);
   await setDocumentProcessingStatus(operational,{tenantId:"local",brainId,documentId:page.id,contentHash:sourceHash,modelIdentity:externalTopicLabelModelIdentity,kind:"labeling",status:"complete"});
   await operational.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,last_error='superseded by initial GPT-6 Luna High labels',updated_at=now() WHERE tenant_id='local' AND type='topic-labeling' AND status='pending' AND payload->>'documentId'=$1 AND payload->>'contentHash'=$2 AND payload->>'modelIdentity'<>$3",[page.id,sourceHash,externalTopicLabelModelIdentity]);
   completed.push(page.id);
   await saveCheckpoint(page.id,sourceHash);
  }
  // Reconcile skipped records too: a previous attempt may have committed labels
  // and checkpointed them before its durable processing jobs were queued.
  if(dependencies.embeddingProvider) await queuePostIngestionWork({store:operational,repository,embeddingProvider:dependencies.embeddingProvider,documents:prepared.map(record=>({documentId:record.page.id,properties:{source:String(record.metadata.provider??"manual"),contentType:String(record.metadata.contentType??"transcript")}}))});
  if(completed.length) {
   await ensureCurrentBrainProjection(operational,repository);
   await refreshObsidianBrainIndex(repository,operational,{embedding:dependencies.embeddingProvider?.model.id,embeddingIdentity:dependencies.embeddingProvider?.model.fingerprint??dependencies.embeddingProvider?.model.id,labeling:externalTopicLabelModelIdentity,labelingIdentity:externalTopicLabelModelIdentity});
  }
  const head=await repository.head();
  return {runId:input.runId,modelIdentity:externalTopicLabelModelIdentity,completed,skipped,totalCheckpointed:checkpointIds.size,sourceCommit:head};
 }
 if (name === "brain.backfill") {
  const operational=requiredStore(), brainId=identity!.brainId, snapshot=await repository.snapshot();
  const model=dependencies.generationProvider?.fingerprint??dependencies.generationProvider?.id;
  if(!model) fail("labeling_model_not_configured","A local topic-labeling model is required for brain backfill.","Configure providers.generation with gemma4:31b on the local Ollama endpoint, then restart Manas.");
  const batchSize=Number(input.batchSize??32); if(!Number.isInteger(batchSize)||batchSize<1||batchSize>100) fail("invalid_backfill_batch","Backfill batchSize must be between 1 and 100.","Choose a batch between 1 and 100.");
  await operational.query("UPDATE brain_jobs SET status='pending',attempts=0,dead_lettered=false,available_at=now(),worker_id=NULL,lease_expires_at=NULL,last_error=NULL,updated_at=now() WHERE tenant_id='local' AND type='topic-labeling' AND status='failed' AND payload->>'modelIdentity'=$1",[model ?? ""]);
  await operational.query("UPDATE brain_jobs SET status='pending',attempts=0,dead_lettered=false,available_at=now(),worker_id=NULL,lease_expires_at=NULL,last_error=NULL,priority=GREATEST(priority,75),updated_at=now() WHERE tenant_id='local' AND type='brain-backfill' AND status='failed' AND payload->>'modelIdentity'=$1 AND payload->>'repositoryRoot'=$2",[model??"",repository.root]);
  const active=await operational.query<{id:string;payload:Record<string,unknown>}>("SELECT id,payload FROM brain_jobs WHERE tenant_id='local' AND type='brain-backfill' AND status IN ('pending','running') AND payload->>'modelIdentity'=$1 AND payload->>'repositoryRoot'=$2 ORDER BY COALESCE(payload->>'cursor','') COLLATE \"C\" DESC,created_at ASC LIMIT 1",[model??"",repository.root]);
  if(active[0]) {
   await operational.query("UPDATE brain_jobs SET priority=GREATEST(priority,75),updated_at=now() WHERE id=$1 AND status='pending'",[active[0].id]);
   return {queued:true,resumed:true,jobId:active[0].id,brainId,sourceCommit:snapshot.commit,batchSize:Number(active[0].payload.batchSize??batchSize),model};
  }
  const runId=typeof input.runId==="string"?input.runId:undefined;
  const job=await enqueueJob(operational,{type:"brain-backfill",tenantId:"local",priority:75,maxAttempts:8,payload:{repositoryRoot:repository.root,cursor:"",batchSize,modelIdentity:model,...(runId?{runId}:{})},idempotencyKey:`brain-backfill:v2:${brainId}:${snapshot.commit}:${model}:${runId??"default"}`});
  await operational.query("UPDATE brain_jobs SET priority=GREATEST(priority,75),updated_at=now() WHERE id=$1 AND tenant_id='local' AND status='pending'",[job.id]);
  return {queued:true,jobId:job.id,brainId,sourceCommit:snapshot.commit,batchSize,model};
 }
 if (name === "projection.rebuild.enqueue") {
  const operational = requiredStore(), brainId = identity!.brainId, snapshot = await repository.snapshot();
  const active = await operational.query<{ id: string; status: string }>("SELECT id,status FROM brain_jobs WHERE tenant_id='local' AND type='indexing' AND status IN ('pending','running') AND payload->>'repositoryRoot'=$1 AND payload->>'targetCommit'=$2 ORDER BY created_at DESC LIMIT 1", [repository.root, snapshot.commit]);
  if (active[0]) return { queued: true, resumed: true, jobId: active[0].id, status: active[0].status, brainId, sourceCommit: snapshot.commit };
  const runId = String(input.idempotencyKey);
  const job = await enqueueJob(operational, { type: "indexing", tenantId: "local", priority: 85, maxAttempts: 5, payload: { repositoryRoot: repository.root, brainId, targetCommit: snapshot.commit, runId }, idempotencyKey: `owner-search-rebuild:${brainId}:${snapshot.commit}:${input.idempotencyKey}` });
  return { queued: job.status === "pending", jobId: job.id, status: job.status, brainId, sourceCommit: snapshot.commit };
 }
 if (name === "projection.embed.enqueue") {
  const operational = requiredStore(), provider = dependencies.embeddingProvider ?? fail("local_model_not_configured", "Local embeddings are not configured.", "Configure a local Search model in Settings, then restart Manas.");
  const brainId = identity!.brainId, snapshot = await repository.snapshot(), modelIdentity = provider.model.fingerprint ?? provider.model.id;
  const active = await operational.query<{ id: string; status: string; dependency_ids: string[] }>("SELECT id,status,dependency_ids FROM brain_jobs WHERE tenant_id='local' AND type='embedding' AND status IN ('pending','running') AND payload->>'targetCommit'=$1 AND payload->>'modelIdentity'=$2 ORDER BY created_at DESC LIMIT 1", [snapshot.commit, modelIdentity]);
  if (active[0]) return { queued: true, resumed: true, jobId: active[0].id, projectionJobId: active[0].dependency_ids[0] ?? null, status: active[0].status, brainId, sourceCommit: snapshot.commit, model: modelIdentity };
  const activeProjection = await operational.query<{ id: string; payload: Record<string, unknown> }>("SELECT id,payload FROM brain_jobs WHERE tenant_id='local' AND type='indexing' AND status IN ('pending','running') AND payload->>'repositoryRoot'=$1 AND payload->>'targetCommit'=$2 ORDER BY created_at DESC LIMIT 1", [repository.root, snapshot.commit]);
  const runId = typeof activeProjection[0]?.payload?.runId === "string" ? activeProjection[0].payload.runId : String(input.idempotencyKey);
  const projection = activeProjection[0] ?? await enqueueJob(operational, { type: "indexing", tenantId: "local", priority: 85, maxAttempts: 5, payload: { repositoryRoot: repository.root, brainId, targetCommit: snapshot.commit, runId }, idempotencyKey: `owner-search-embedding-projection:${brainId}:${snapshot.commit}:${input.idempotencyKey}` });
  const embedding = await enqueueJob(operational, { type: "embedding", tenantId: "local", priority: 50, maxAttempts: 8, payload: { repositoryRoot: repository.root, brainId, targetCommit: snapshot.commit, modelIdentity, batchSize: 32, runId }, dependencyIds: [projection.id], idempotencyKey: `owner-search-embeddings:${brainId}:${snapshot.commit}:${modelIdentity}:${input.idempotencyKey}` });
  return { queued: embedding.status === "pending", jobId: embedding.id, projectionJobId: projection.id, status: embedding.status, brainId, sourceCommit: snapshot.commit, model: modelIdentity };
 }
 if (name === "runtime.extract") {
  const result = await extractLocalFile(String(input.path), [new AudioTranscriptionExtractor(dependencies.transcriptionProvider), new PlainTextExtractor(), new PdfExtractor(), new OfficeDocumentExtractor(), new ArchiveMetadataExtractor(), new BinaryMetadataExtractor()], undefined, store ? createAuditExtractionQuarantineSink(store) : undefined);
  context.signal?.throwIfAborted();
  return result;
 }
 const operational = requiredStore();
 await ensureCurrentBrainProjection(operational, repository);
 context.signal?.throwIfAborted();
 if (name === "projection.embed") {
  const provider = dependencies.embeddingProvider ?? fail("local_model_not_configured", "Local embeddings are not configured.", "Configure providers.embedding with a local endpoint, model and dimensions.");
  const result = await indexLocalEmbeddings(operational, provider, 32, { tenantId: "local", brainId: identity!.brainId });
  context.signal?.throwIfAborted();
  return result;
 }
 const depth = Number(input.depth ?? 1);
 return { pages: depth === 1 ? await relatedBrainPages(operational, String(input.path), identity!.brainId, "local", context.allowedAccessLabels, repository) : await traverseBrainGraph(operational, String(input.path), identity!.brainId, depth, 100, "local", context.allowedAccessLabels, repository) };
}
