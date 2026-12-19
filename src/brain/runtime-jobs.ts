import {runIntegrationJob} from "./integration-worker";
import {nativeProviders} from "../integrations/native";
import { labelingAvailableAt } from "./labeling-schedule";
import { parseFrontmatter } from "../archive";
import { reminderDeliveryHandler, listReminders, enqueueReminder } from "./reminders";
import { prepareMeeting } from "./meeting-preparation";
import { updateJobProgress, enqueueJob, YieldJobError } from "./jobs";
import { recordDocumentProcessingFailure, setDocumentProcessingStatus, syncDocumentProcessingWithJob } from "./document-processing";
import { maintenanceScanHandler } from "./maintenance-scan";
import { catalogExecutionHandler, type CatalogExecute } from "./catalog-execution";
import { realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { googleSyncHandler } from "./google-jobs";
import { pinnedAnswerHandler } from "./maintained-answers";
import { claudeTranscriptHandler } from "./claude-transcript-capture";
import type { BrainProviderBundle } from "../engine";
import type { BrainRepository } from "./repository";
import type { BrainStore } from "./store";
import type { Config } from "../config";
import { createParityJobHandlers } from "./job-handlers";
import { memoryCaptureHandler } from "./memory-capture";
import { chatSourceSyncHandler } from "./chat-source-jobs";
import { importOfficialExport } from "../imports/exports";
import { ingestConversationBatch, conversationBatches } from "./conversation-ingestion";
import { FathomClient } from "../sources/fathom";
import { MacFathomCredentialStore } from "../sources/fathom-keychain";
import { queueFathomPostIngestion } from "./fathom-ingestion";
import { syncFathom, readFathomCheckpoint } from "./fathom-sync";
import { readFathomSettings } from "./fathom-settings";
import { downloadFathomRecording, hasFathomRecording, linkFathomRecordings } from "./fathom-downloads";
import { fathomRecordingId, FathomApiError } from "../sources/fathom";
import { applyGeneratedTags, contentDigest, currentPage, inferTopicTags, normalizeBusinessLabel, normalizeTopicTag, sourceText, topicWindowCount } from "./topic-labeling";
import { queueTopicLabeling, queueProcessingJob } from "./post-ingestion";
import { refreshObsidianBrainIndex } from "./obsidian-index";
// Migrated archives carry their original project in Markdown properties.
// Managed sync sources use canonical metadata so removed projects stay removed.
function labelingProject(page: import("./repository").BrainPage): string | undefined {
 const metadataProject=page.source?.provenance?.metadata?.project;
 if(metadataProject)return metadataProject;
 if(page.source?.type!=="legacy-archive")return undefined;
 const project=parseFrontmatter(page.content)?.values.project;
 return typeof project==="string"&&project.trim()?project:undefined;
}
export function createRuntimeJobHandlers(options: { store: BrainStore; repository: BrainRepository; config: Config; providers: BrainProviderBundle; workerId: string; tenantId?: string; executeCatalog?: CatalogExecute; localChatRoots?: import("./local-chat-management").LocalChatRoots; integrations?: {read:import("../integrations/types").Reader;now?:()=>Date}; fathom?: {credentials?:{get():Promise<string>};fetcher?:(input:string,init?:RequestInit)=>Promise<Response>;maxPages?:number} }) {
 let labelsSinceIndexRefresh = 0, lastLabelIndexRefresh = 0;
 const refreshAfterLabelBatch = async (force = false) => {
  labelsSinceIndexRefresh++;
  if (!force && labelsSinceIndexRefresh < 50 && Date.now() - lastLabelIndexRefresh < 60_000) return;
  await refreshObsidianBrainIndex(options.repository,options.store,{embedding:options.providers.embedding?.model.id,embeddingIdentity:options.providers.embedding?.model.fingerprint??options.providers.embedding?.model.id,labeling:options.providers.generation?.id,labelingIdentity:options.providers.generation?.fingerprint??options.providers.generation?.id});
  labelsSinceIndexRefresh = 0; lastLabelIndexRefresh = Date.now();
 };
 const handlers = createParityJobHandlers({ store: options.store, repository: options.repository, workerId: options.workerId, tenantId: options.tenantId, authority: "admin", privacy: "local", embeddingProvider: options.providers.embedding, transcriptionProvider: options.providers.transcription, structuredExtractionProvider: options.providers.extraction });
 handlers.index = handlers.indexing;
 handlers.projection = async (job) => { await handlers["projection-repair"]!(job); await refreshObsidianBrainIndex(options.repository,options.store,{embedding:options.providers.embedding?.model.id,embeddingIdentity:options.providers.embedding?.model.fingerprint??options.providers.embedding?.model.id,labeling:options.providers.generation?.id,labelingIdentity:options.providers.generation?.fingerprint??options.providers.generation?.id}); };
 const embed=handlers.embedding!;
 handlers.embedding=async(job)=>{
  const target=job.payload as {documentId?:unknown;contentHash?:unknown;modelIdentity?:unknown};
  if(options.providers.embedding&&typeof target.documentId==="string") {
   const snapshot=await options.repository.snapshot(),current=snapshot.pages.find(page=>page.id===target.documentId&&!page.deleted);
   const modelIdentity=options.providers.embedding.model.fingerprint??options.providers.embedding.model.id;
   if(current&&(target.contentHash!==current.contentHash||target.modelIdentity!==modelIdentity)) {
    const lease=await options.store.query("SELECT id FROM brain_jobs WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4",[job.id,job.tenantId,options.workerId,job.attempts]);
    if(!lease.length)throw new Error("embedding job lease lost");
    const projection=await queueProcessingJob(options.store,{type:"projection",tenantId:job.tenantId,priority:100,maxAttempts:8,payload:{repositoryRoot:options.repository.root},idempotencyKey:`post-ingestion-projection:${snapshot.brainId}:${snapshot.commit}`});
    const replacement=await queueProcessingJob(options.store,{type:"embedding",tenantId:job.tenantId,priority:50,maxAttempts:8,payload:{repositoryRoot:options.repository.root,documentId:current.id,contentHash:current.contentHash,modelIdentity,batchSize:16},dependencyIds:[projection.id],idempotencyKey:`embedding:${snapshot.brainId}:${current.id}:${current.contentHash}:${modelIdentity}`});
    await syncDocumentProcessingWithJob(options.store,{tenantId:job.tenantId,brainId:snapshot.brainId,documentId:current.id,contentHash:current.contentHash,modelIdentity,kind:"embedding",jobId:replacement.id});
    return;
   }
  }
  try {await embed(job);}catch(error){
   const payload=job.payload as {documentId?:unknown;contentHash?:unknown;modelIdentity?:unknown};
   if(typeof payload.documentId==="string"&&typeof payload.contentHash==="string"&&typeof payload.modelIdentity==="string")await recordDocumentProcessingFailure(options.store,{job,workerId:options.workerId,brainId:(await options.repository.getIdentity()).brainId,documentId:payload.documentId,contentHash:payload.contentHash,modelIdentity:payload.modelIdentity,kind:"embedding",error});
   await refreshAfterLabelBatch().catch(()=>{});throw error;
  }
  const pendingEmbeddings=await options.store.query("SELECT id FROM brain_jobs WHERE tenant_id=$1 AND type='embedding' AND status IN ('pending','running') AND id<>$2 AND payload->>'repositoryRoot'=$3 LIMIT 1",[job.tenantId,job.id,options.repository.root]);
  await refreshAfterLabelBatch(!pendingEmbeddings.length);
 };
 handlers["memory-capture"] = memoryCaptureHandler({ store: options.store, repository: options.repository, stateRoot: options.config.stateRoot, workerId: options.workerId, provider: options.providers.generation });
 handlers["claude-transcript-capture"] = claudeTranscriptHandler({ store: options.store, repository: options.repository, stateRoot: options.config.stateRoot, workerId: options.workerId });
 handlers["local-chat-sync"] = async (job) => {
  if (job.tenantId !== "local") throw new Error("local coding-session sync requires the local tenant");
  const payload = job.payload as { brainId?: unknown; provider?: unknown };
  if (typeof payload.brainId !== "string" || !["codex", "claude_code", "cursor", "pi"].includes(String(payload.provider)) || payload.brainId !== (await options.repository.getIdentity()).brainId) throw new Error("invalid local coding-session sync payload");
  const signal = new AbortController(); let checking = false;
  const heartbeat = setInterval(async () => {
   if (checking) return; checking = true;
   try { const lease = await options.store.query("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]); if (!lease.length) signal.abort(); }
   catch { signal.abort(); } finally { checking = false; }
  }, 20_000);
  try {
   await updateJobProgress(options.store, job.id, options.workerId, { phase: "Scanning local sessions", imported: 0 }, job.tenantId, job.attempts);
   const localChat = await import("./local-chat-management");
   const discovered = await localChat.readLocalCodingChatSessions(payload.provider as import("./local-chat-management").LocalChatProvider, options.localChatRoots);
   signal.signal.throwIfAborted();
   const failures = [...discovered.failures.map((failure) => failure.message)];
   let imported = 0;
   await updateJobProgress(options.store, job.id, options.workerId, { phase: "Importing local sessions", imported, scanned: discovered.conversations.length, warnings: discovered.warnings.length, failures: failures.length }, job.tenantId, job.attempts);
   for (const group of conversationBatches(discovered.conversations)) {
    let offset = 0;
    while (offset < group.length) {
     const items = await ingestConversationBatch({repository:options.repository,store:options.store,embeddingProvider:options.providers.embedding,generationProvider:options.providers.generation},
      {scope:"admin",tenantId:"local",brainId:payload.brainId,principal:options.workerId,signal:signal.signal},group.slice(offset));
     offset += items.length;
     for (const item of items) {
      if ("error" in item) failures.push(item.error.slice(0,500));
      else imported++;
     }
    }
    await updateJobProgress(options.store, job.id, options.workerId, { phase: "Importing local sessions", imported, scanned: discovered.conversations.length, warnings: discovered.warnings.length, failures: failures.length }, job.tenantId, job.attempts);
   }
   await updateJobProgress(options.store, job.id, options.workerId, { phase: "Local session import complete", imported, scanned: discovered.conversations.length, warnings: discovered.warnings.length, failures: failures.slice(0, 25) }, job.tenantId, job.attempts);
  } finally { clearInterval(heartbeat); }
 };
 handlers["local-source-sync"] = async (job) => {
  if (!options.executeCatalog || job.tenantId !== "local") throw new Error("local source sync requires the canonical catalog worker");
  const payload = job.payload as { kind?: unknown; path?: unknown; sourceId?: unknown; format?: unknown; provider?: unknown; stagedUpload?: unknown };
  if (!["folder", "file", "export"].includes(String(payload.kind)) || typeof payload.path !== "string" || !payload.path.startsWith("/")) throw new Error("invalid local source sync payload");
  if (payload.kind === "export") {
   if (payload.provider !== "chatgpt" && payload.provider !== "claude") throw new Error("invalid consumer export provider");
   const signal = new AbortController(); let checking = false;
   const heartbeat = setInterval(async () => {
    if (checking) return; checking = true;
    try { const lease = await options.store.query("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]); if (!lease.length) signal.abort(); }
    catch { signal.abort(); } finally { checking = false; }
   }, 20_000);
   try {
    await updateJobProgress(options.store, job.id, options.workerId, { phase: "Reading conversation export", imported: 0 }, job.tenantId, job.attempts);
    const imported = await importOfficialExport(payload.provider, payload.path);
    let completed = 0;
    await updateJobProgress(options.store, job.id, options.workerId, { phase: "Importing conversations", imported: 0, scanned: imported.conversations.length }, job.tenantId, job.attempts);
    for (const group of conversationBatches(imported.conversations)) {
     signal.signal.throwIfAborted();
     await ingestConversationBatch({ repository: options.repository, store: options.store, embeddingProvider: options.providers.embedding, generationProvider: options.providers.generation }, { scope: "admin", tenantId: "local", brainId: (await options.repository.getIdentity()).brainId, principal: options.workerId, signal: signal.signal }, group, true);
     completed += group.length;
     await updateJobProgress(options.store, job.id, options.workerId, { phase: "Importing conversations", imported: completed, scanned: imported.conversations.length }, job.tenantId, job.attempts);
    }
    await updateJobProgress(options.store, job.id, options.workerId, { phase: "Import complete", imported: completed, scanned: imported.conversations.length, warnings: imported.warnings }, job.tenantId, job.attempts);
    if (payload.stagedUpload === true && dirname(payload.path) === join(options.config.stateRoot, "owner-imports") && /^[a-f0-9]{32}\.(?:zip|json)$/u.test(basename(payload.path))) await rm(payload.path, { force: true });
   } finally {
    clearInterval(heartbeat);
    if (payload.stagedUpload === true && dirname(payload.path) === join(options.config.stateRoot, "owner-imports") && /^[a-f0-9]{32}\.(?:zip|json)$/u.test(basename(payload.path))) {
     const rows = await options.store.query<{ status: string }>("SELECT status FROM brain_jobs WHERE id=$1 AND tenant_id=$2", [job.id, job.tenantId]);
     if (rows[0]?.status === "cancelled") await rm(payload.path, { force: true });
    }
   }
   return;
  }
  const operation = payload.kind === "folder" ? "sources.filesystem.sync" : "sources.local.import";
  const input = { path: payload.path, ...(typeof payload.sourceId === "string" ? { sourceId: payload.sourceId } : {}), ...(typeof payload.format === "string" ? { format: payload.format } : {}) };
  const signal = new AbortController(); let checking = false;
  const heartbeat = setInterval(async () => {
   if (checking) return; checking = true;
   try {
    const lease = await options.store.query("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]);
    if (!lease.length) signal.abort();
   } catch { signal.abort(); } finally { checking = false; }
  }, 20_000);
  try {
   await updateJobProgress(options.store, job.id, options.workerId, { phase: payload.kind === "folder" ? "Scanning selected folder" : "Importing selected file", imported: 0 }, job.tenantId, job.attempts);
   const result = await options.executeCatalog({ scope: "admin", principal: options.workerId, tenantId: job.tenantId, brainId: (await options.repository.getIdentity()).brainId, signal: signal.signal }, operation, input) as Record<string, unknown>;
   const imported = [result.imported, result.created, result.documents, result.processed].find((value) => typeof value === "number") ?? 0;
   await updateJobProgress(options.store, job.id, options.workerId, { phase: "Import complete", imported, scanned: typeof result.scanned === "number" ? result.scanned : imported, sourceId: typeof result.sourceId === "string" ? result.sourceId : undefined }, job.tenantId, job.attempts);
  } finally { clearInterval(heartbeat); }
 };
 const refresh = pinnedAnswerHandler({ store: options.store, repository: options.repository, workerId: options.workerId, provider: options.providers.generation, searchOptions: { embeddingProvider: options.providers.embedding, rerankerProvider: options.providers.reranking } });
 handlers["pinned-answer-refresh"] = async (job) => { await refresh(job); };
 handlers["google-source-sync"] = googleSyncHandler({ store: options.store, repository: options.repository, workerId: options.workerId });
 handlers["chat-source-sync"] = chatSourceSyncHandler({ store: options.store, repository: options.repository, stateRoot: options.config.stateRoot, workerId: options.workerId });
 handlers["brain-backfill"] = async (job) => {
  const payload=job.payload as {cursor?:unknown;batchSize?:unknown;modelIdentity?:unknown;runId?:string};
  if(job.tenantId!=="local"||typeof payload.cursor!=="string"||typeof payload.batchSize!=="number"||!Number.isInteger(payload.batchSize)||payload.batchSize<1||payload.batchSize>100||typeof payload.modelIdentity!=="string"||(payload.runId!==undefined&&(typeof payload.runId!=="string"||payload.runId.length>128))) throw new Error("invalid brain backfill job");
  const provider=options.providers.generation, model=provider?((provider as typeof provider & {fingerprint?:string}).fingerprint??provider.id):undefined;
  if(!provider||model!==payload.modelIdentity) throw new Error("brain backfill labeling model is unavailable or changed");
  const snapshot=await options.repository.snapshot(), brainId=snapshot.brainId;
  const providerDirs=new Set(["chatgpt","claude","claude_code","codex","cursor","grok","pi"]);
  const eligible=snapshot.pages.filter(entry=>!entry.deleted&&(entry.source?.type==="manas-conversation"||entry.source?.type?.startsWith("fathom:")||entry.source?.type==="legacy-archive"&&(providerDirs.has(entry.path.split("/")[0]??"")||entry.source.provenance?.sourceType?.startsWith("conversation:")||["chatgpt","claude","codex","pi","cursor","grok"].includes(entry.source.provenance?.metadata?.provider??"")))).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const remaining=eligible.filter(entry=>entry.id>payload.cursor!), batch=remaining.slice(0,payload.batchSize);
  const embeddingTargets:Array<{documentId:string;contentHash:string}>=[];
  for(const entry of batch){
   const lease=await options.store.query("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id",[job.id,job.tenantId,options.workerId,job.attempts]);
   if(!lease.length)throw new Error("brain backfill lease lost");
   const source=entry.source!, page=await options.repository.readPage(snapshot,entry.id), hash=source.contentHash??contentDigest(sourceText(page)), metadata=source.provenance?.metadata??{};
   const fathom=source.type.startsWith("fathom:"), providerName=metadata.provider??(fathom?"fathom":entry.path.split("/")[0]??"chat"), sourceUrl=metadata.sourceUrl??page.content.match(/^- \*\*Source:\*\* (https?:\/\/\S+)/m)?.[1];
   const localRecordingLinks=[...page.content.matchAll(/^- \*\*Recording:\*\* \[([^\]]+)\]\(([^)]+)\)/gm)].map(match=>match[2]!);
   const recordingLinks=[...new Set([...(sourceUrl?[sourceUrl]:[]),...localRecordingLinks])];
   const project=labelingProject(page);
   const properties={source:providerName,contentType:"transcript",...(project?{project}:{}),...(sourceUrl?{sourceUrl}:{}),...(fathom?{recordingAvailable:Boolean(sourceUrl||localRecordingLinks.length),recordingLinks}:{})};
   // Base properties and embeddings do not depend on a successful topic model call.
   const savedBusinessLabels = (() => { try { const value=JSON.parse(metadata.businessLabels??"null"); return Array.isArray(value)?value.filter((tag):tag is string=>typeof tag==="string"):undefined; } catch { return undefined; } })();
   const labeled=applyGeneratedTags(page.content,properties,undefined,savedBusinessLabels);
   const nextMetadata={...metadata,provider:providerName,contentType:"transcript",...(project?{project}:{}),...(sourceUrl?{sourceUrl}:{}),...(fathom?{recordingAvailable:String(properties.recordingAvailable),recordingLinks:JSON.stringify(recordingLinks)}:{})};
   if(labeled!==page.content || Object.entries(nextMetadata).some(([key,value])=>metadata[key]!==value)) {
    await options.repository.putPage(entry.path,labeled,page.revision,{...source,provenance:{...source.provenance,sourceType:source.provenance?.sourceType??source.type,retrievedAt:new Date().toISOString(),metadata:nextMetadata}},await options.repository.head());
   }
   const canonical=await options.repository.getPage(entry.path);
   if(canonical)embeddingTargets.push({documentId:entry.id,contentHash:canonical.contentHash});
   // Topic-only completions predate business classification. An explicit empty
   // business array is complete; an absent array still needs the upgraded pass.
   const completed=await options.store.query("SELECT document_id FROM brain_document_processing WHERE tenant_id='local' AND brain_id=$1 AND document_id=$2 AND content_hash=$3 AND model_identity=$4 AND kind='labeling' AND status='complete' LIMIT 1",[brainId,entry.id,hash,model]); if(completed.length && savedBusinessLabels!==undefined)continue;
   await options.store.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status) VALUES ('local',$1,$2,$3,$4,'labeling','pending') ON CONFLICT DO NOTHING",[brainId,entry.id,hash,model]);
   await options.store.query("UPDATE brain_jobs SET status='pending',attempts=0,dead_lettered=false,available_at=now(),worker_id=NULL,lease_expires_at=NULL,last_error=NULL,updated_at=now() WHERE tenant_id='local' AND type='topic-labeling' AND status='failed' AND payload->>'documentId'=$1 AND payload->>'contentHash'=$2 AND payload->>'modelIdentity'=$3",[entry.id,hash,model]);
   await queueTopicLabeling(options.store,{tenantId:job.tenantId,brainId,priority:fathom?30:0,maxAttempts:8,payload:{repositoryRoot:options.repository.root,documentId:entry.id,contentHash:hash,modelIdentity:model,properties,labelSchemaVersion:2,runId:payload.runId??job.id},idempotencyKey:`label:${brainId}:${entry.id}:${hash}:${model}`});
  }
  if(batch.length) {
   const projection=await queueProcessingJob(options.store,{type:"projection",tenantId:job.tenantId,priority:100,payload:{repositoryRoot:options.repository.root},idempotencyKey:`backfill-projection:${brainId}:${await options.repository.head()}`});
   if(options.providers.embedding)for(const target of embeddingTargets) {
    const embeddingModel=options.providers.embedding.model.fingerprint??options.providers.embedding.model.id;
    const embedding=await queueProcessingJob(options.store,{type:"embedding",tenantId:job.tenantId,priority:50,maxAttempts:8,payload:{repositoryRoot:options.repository.root,...target,modelIdentity:embeddingModel,batchSize:16},dependencyIds:[projection.id],idempotencyKey:`embedding:${brainId}:${target.documentId}:${target.contentHash}:${embeddingModel}`});
    await syncDocumentProcessingWithJob(options.store,{tenantId:job.tenantId,brainId,...target,modelIdentity:embeddingModel,kind:"embedding",jobId:embedding.id});
   }
  }
  const hasMore=remaining.length>batch.length, last=batch.at(-1)?.id??payload.cursor;
  if(hasMore) {
   const next=await enqueueJob(options.store,{type:"brain-backfill",tenantId:job.tenantId,priority:75,maxAttempts:8,payload:{repositoryRoot:options.repository.root,cursor:last,batchSize:payload.batchSize,modelIdentity:model,runId:payload.runId??job.id},idempotencyKey:`brain-backfill:${brainId}:${payload.modelIdentity}:${payload.runId??job.id}:${last}`});
   await options.store.query("UPDATE brain_jobs SET priority=GREATEST(priority,75),updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='pending'",[next.id,job.tenantId]);
  }
  await refreshAfterLabelBatch(true);
  await updateJobProgress(options.store,job.id,options.workerId,{examined:batch.length,queuedLabels:batch.length,hasMore,nextCursor:hasMore?last:null,model},job.tenantId, job.attempts);
 };
 handlers["topic-labeling"] = async (job) => {
  const availableAt = await labelingAvailableAt(options.config.stateRoot);
  if (availableAt) throw new YieldJobError("topic labeling deferred until its daily window", availableAt);
  const payload = job.payload as { documentId?: unknown; contentHash?: unknown; modelIdentity?: unknown; properties?: unknown };
  const invalid = () => Object.assign(new Error("invalid topic-labeling job payload"), { retryable: false });
  if (job.tenantId !== "local" || typeof payload.documentId !== "string" || typeof payload.contentHash !== "string" || typeof payload.modelIdentity !== "string" || !payload.properties || typeof payload.properties !== "object" || Array.isArray(payload.properties)) throw invalid();
  const provider = options.providers.generation;
  if (!provider) throw new Error("topic labeling requires the configured local generation provider");
  const identity = (provider as typeof provider & { fingerprint?: string }).fingerprint ?? provider.id;
  if (identity !== payload.modelIdentity) throw Object.assign(new Error("topic-labeling job model identity is stale"), { retryable: false });
  const brain = await options.repository.getIdentity();
  const initialSnapshot = await options.repository.snapshot();
  const initialEntry = initialSnapshot.pages.find(entry=>entry.id===payload.documentId&&!entry.deleted&&!entry.stale);
  const page = initialEntry ? await options.repository.readPage(initialSnapshot,initialEntry.id) : undefined;
  if (!page) return;
  const currentHash = page.source?.contentHash ?? contentDigest(sourceText(page));
  const canonicalMetadata=page.source?.provenance?.metadata;
  if(canonicalMetadata?.labelingStatus==="complete"&&canonicalMetadata.labelingModel==="gpt-6-luna-high"&&canonicalMetadata.labelingReasoningEffort==="high"&&canonicalMetadata.labelingSourceHash===currentHash){
   await options.store.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,last_error='superseded by initial GPT-6 Luna High labels',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4",[job.id,job.tenantId,options.workerId,job.attempts]);
   return;
  }
  const propertiesFor=(current:typeof page)=>{
   const metadata=current.source?.provenance?.metadata, project=labelingProject(current);
   return {...payload.properties as Record<string,unknown>,...(metadata?.provider?{source:metadata.provider}:{}),...(metadata?.contentType?{contentType:metadata.contentType}:{}),...((current.source?.type==="manas-conversation"||current.source?.type.startsWith("fathom:")||current.source?.type.startsWith("integration:"))?{project:metadata?.project,sourceUrl:metadata?.sourceUrl}:project?{project}:{})};
  };
  const currentProperties=propertiesFor(page);
  const queueRevision=async(current:typeof page,hash:string)=>{
   const queued=await queueTopicLabeling(options.store,{tenantId:job.tenantId,brainId:brain.brainId,maxAttempts:8,payload:{repositoryRoot:options.repository.root,documentId:current.id,contentHash:hash,modelIdentity:identity,properties:propertiesFor(current)},idempotencyKey:`label:${brain.brainId}:${current.id}:${hash}:${identity}`});
   await syncDocumentProcessingWithJob(options.store,{tenantId:job.tenantId,brainId:brain.brainId,documentId:current.id,contentHash:hash,modelIdentity:identity,kind:"labeling",jobId:queued.id});
  };
  if (currentHash !== payload.contentHash) {
   await queueRevision(page,currentHash);
   return;
  }
  await options.store.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status,started_at,last_error) VALUES ('local',$1,$2,$3,$4,'labeling','processing',now(),NULL) ON CONFLICT (tenant_id,brain_id,document_id,content_hash,model_identity,kind) DO UPDATE SET status='processing',started_at=now(),last_error=NULL,updated_at=now()", [brain.brainId,page.id,currentHash,identity]);
  const leaseCheck = async () => {
   const live = await options.store.query("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id",[job.id,job.tenantId,options.workerId,job.attempts]);
   if (!live.length) throw new Error("topic-labeling job lease lost");
  };
  const timer=setInterval(()=>{void leaseCheck().catch(()=>{});},20_000);
  try {
   const rawProperties=currentProperties as {source?:unknown;contentType?:unknown;project?:unknown;sourceUrl?:unknown;recordingAvailable?:unknown;recordingLinks?:unknown};
   if (typeof rawProperties.source!=="string" || typeof rawProperties.contentType!=="string") throw invalid();
   const isFathom=page.source?.type.startsWith("fathom:")===true||rawProperties.source==="fathom";
   const pageSourceUrl=page.content.match(/^- \*\*Source:\*\* (https?:\/\/\S+)/m)?.[1]??(typeof rawProperties.sourceUrl==="string"?rawProperties.sourceUrl:undefined);
   const localRecordingLinks=[...page.content.matchAll(/^- \*\*Recording:\*\* \[([^\]]+)\]\(([^)]+)\)/gm)].map(match=>match[2]!);
   const properties=isFathom?{...rawProperties,source:"fathom",contentType:"transcript",...(pageSourceUrl?{sourceUrl:pageSourceUrl}:{}),recordingAvailable:Boolean(pageSourceUrl||localRecordingLinks.length),recordingLinks:[...new Set([...(pageSourceUrl?[pageSourceUrl]:[]),...localRecordingLinks])]}:rawProperties;
   const labelProperties={source:properties.source as string,contentType:properties.contentType as string,...(typeof properties.project==="string"?{project:properties.project}:{}),...(typeof properties.sourceUrl==="string"?{sourceUrl:properties.sourceUrl}:{}),...(typeof properties.recordingAvailable==="boolean"?{recordingAvailable:properties.recordingAvailable}:{}),...(Array.isArray(properties.recordingLinks)&&properties.recordingLinks.every(item=>typeof item==="string")?{recordingLinks:properties.recordingLinks as string[]}:{})};
   let labelingPage=page, base=applyGeneratedTags(page.content,labelProperties,[]);
   const sourceMetadata=page.source?.provenance?.metadata??{};
   const sourceNeedsProcessing=Boolean(page.source&&(sourceMetadata.labelingStatus!=="processing"||sourceMetadata.labelingModel!==provider.id||sourceMetadata.provider!==String(properties.source)||sourceMetadata.contentType!==String(properties.contentType)||sourceMetadata.project!==(typeof properties.project==="string"?properties.project:undefined)||sourceMetadata.sourceUrl!==(typeof properties.sourceUrl==="string"?properties.sourceUrl:undefined)||sourceMetadata.recordingAvailable!==(typeof properties.recordingAvailable==="boolean"?String(properties.recordingAvailable):undefined)||sourceMetadata.recordingLinks!==(Array.isArray(properties.recordingLinks)?JSON.stringify(properties.recordingLinks):undefined)));
   if(base!==page.content || sourceNeedsProcessing){
    const baseSource=page.source?{...page.source,provenance:{...page.source.provenance,sourceType:page.source.provenance?.sourceType??page.source.type,retrievedAt:new Date().toISOString(),metadata:{...(page.source.provenance?.metadata??{}),topics:"[]",labelingModel:provider.id,labelingStatus:"processing",provider:String(properties.source),contentType:String(properties.contentType),...(typeof properties.project==="string"?{project:properties.project}:{}),...(typeof properties.sourceUrl==="string"?{sourceUrl:properties.sourceUrl}:{}),...(typeof properties.recordingAvailable==="boolean"?{recordingAvailable:String(properties.recordingAvailable)}:{}),...(Array.isArray(properties.recordingLinks)?{recordingLinks:JSON.stringify(properties.recordingLinks)}:{})}}}:undefined;
    labelingPage=await options.repository.putPage(page.path,base,page.revision,baseSource,initialSnapshot.commit);
   }
   let projectionJobId: string | undefined;
   const queueProjection = async (contentHash: string) => {
    const projection=await queueProcessingJob(options.store,{type:"projection",tenantId:job.tenantId,priority:100,payload:{repositoryRoot:options.repository.root},idempotencyKey:`label-projection:${brain.brainId}:${page.id}:${contentHash}`});
    projectionJobId=projection.id;
    return projection.id;
   };
   if(labelingPage.contentHash!==page.contentHash || labelingPage.source) await queueProjection(labelingPage.contentHash);
   if(options.providers.embedding){
    const baseHash=labelingPage.contentHash, embeddingModel=options.providers.embedding.model.fingerprint??options.providers.embedding.model.id;
    await options.store.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status) VALUES ('local',$1,$2,$3,$4,'embedding','pending') ON CONFLICT DO NOTHING",[brain.brainId,page.id,baseHash,embeddingModel]);
    await queueProcessingJob(options.store,{type:"embedding",tenantId:job.tenantId,maxAttempts:8,priority:50,payload:{repositoryRoot:options.repository.root,documentId:page.id,contentHash:baseHash,modelIdentity:embeddingModel,batchSize:16},...(projectionJobId?{dependencyIds:[projectionJobId]}:{}),idempotencyKey:`embedding:${brain.brainId}:${page.id}:${baseHash}:${embeddingModel}`});
   }
   let topics:string[], businessLabels:string[]=[];
   const cached=await options.store.query<{tags:unknown;business_labels:unknown}>("SELECT tags,business_labels FROM brain_topic_label_cache WHERE tenant_id='local' AND brain_id=$1 AND content_hash=$2 AND model_identity=$3 LIMIT 1",[brain.brainId,currentHash,identity]);
   const cachedTags=cached[0]?.tags;
   if(Array.isArray(cachedTags)&&cachedTags.every((tag):tag is string=>typeof tag==="string")&&Array.isArray(cached[0]?.business_labels)&&(cached[0]!.business_labels as unknown[]).every(tag=>typeof tag==="string")) {
    topics=[...new Set(cachedTags.map(normalizeTopicTag).filter((tag):tag is string=>Boolean(tag)))].slice(0,8);
    businessLabels=[...new Set((cached[0]!.business_labels as string[]).map(normalizeBusinessLabel).filter((tag):tag is string=>Boolean(tag)))].slice(0,12);
   }
   else {
    const saved=job.progress?.topicLabeling;
    const savedState=saved&&typeof saved==="object"&&!Array.isArray(saved)?saved as Record<string,unknown>:undefined;
    const resume=savedState?.version===2&&savedState.contentHash===currentHash&&savedState.modelIdentity===identity;
    const startWindow=resume&&Number.isInteger(savedState.nextWindow)?savedState.nextWindow as number:0;
    const initialTags=resume&&Array.isArray(savedState.tags)?savedState.tags.filter((tag):tag is string=>typeof tag==="string"):[];
    const initialTagCounts=resume&&savedState.tagCounts&&typeof savedState.tagCounts==="object"&&!Array.isArray(savedState.tagCounts)?Object.fromEntries(Object.entries(savedState.tagCounts as Record<string,unknown>).filter((entry):entry is [string,number]=>Number.isInteger(entry[1])&&Number(entry[1])>0)):undefined;
    const initialBusinessLabels=resume&&Array.isArray(savedState.businessLabels)?savedState.businessLabels.filter((tag):tag is string=>typeof tag==="string"):[];
    const initialBusinessCounts=resume&&savedState.businessCounts&&typeof savedState.businessCounts==="object"&&!Array.isArray(savedState.businessCounts)?Object.fromEntries(Object.entries(savedState.businessCounts as Record<string,unknown>).filter((entry):entry is [string,number]=>Number.isInteger(entry[1])&&Number(entry[1])>0)):undefined;
    const labelText=sourceText(labelingPage), totalWindows=topicWindowCount(labelText);
    let nextWindow=startWindow;
    try { topics=await inferTopicTags(provider,labelText,{startWindow,initialTags,initialTagCounts,initialBusinessLabels,initialBusinessCounts,onBusinessLabels:labels=>{businessLabels=labels;},maxWindows:1,onWindow:async progress=>{nextWindow=progress.nextWindow;await updateJobProgress(options.store,job.id,options.workerId,{topicLabeling:{version:2,contentHash:currentHash,modelIdentity:identity,...progress}},job.tenantId, job.attempts);}}); } catch(error) { const failure=error instanceof Error?error:new Error("topic labeling failed"); if(!(failure as Error&{retryAfterMs?:number}).retryAfterMs) (failure as Error&{retryAfterMs:number}).retryAfterMs=30_000; throw failure; }
    if(nextWindow<totalWindows) { await setDocumentProcessingStatus(options.store,{tenantId:job.tenantId,brainId:brain.brainId,documentId:page.id,contentHash:currentHash,modelIdentity:identity,kind:"labeling",status:"pending"}); await refreshAfterLabelBatch(); throw new YieldJobError(); }
    await options.store.query("INSERT INTO brain_topic_label_cache (tenant_id,brain_id,content_hash,model_identity,tags,business_labels) VALUES ('local',$1,$2,$3,$4::jsonb,$5::jsonb) ON CONFLICT (tenant_id,brain_id,content_hash,model_identity) DO UPDATE SET tags=excluded.tags,business_labels=excluded.business_labels",[brain.brainId,currentHash,identity,JSON.stringify(topics),JSON.stringify(businessLabels)]);
   }
   await leaseCheck();
   const writeSnapshot=await options.repository.snapshot(), latestEntry=writeSnapshot.pages.find(entry=>entry.id===page.id&&!entry.deleted&&!entry.stale);
   const latestBeforeWrite=latestEntry?await options.repository.readPage(writeSnapshot,latestEntry.id):undefined, latestMetadata=latestBeforeWrite?.source?.provenance?.metadata;
   if(latestBeforeWrite&&latestMetadata?.labelingStatus==="complete"&&latestMetadata.labelingModel==="gpt-6-luna-high"&&latestMetadata.labelingReasoningEffort==="high"&&latestMetadata.labelingSourceHash===currentHash){
    await options.store.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,last_error='superseded by initial GPT-6 Luna High labels',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4",[job.id,job.tenantId,options.workerId,job.attempts]);
    return;
   }
   if(!latestBeforeWrite)return;
   const latestHash=latestBeforeWrite.source?.contentHash??contentDigest(sourceText(latestBeforeWrite));
   if(latestHash!==currentHash){
    await queueRevision(latestBeforeWrite,latestHash);
    await setDocumentProcessingStatus(options.store,{tenantId:job.tenantId,brainId:brain.brainId,documentId:page.id,contentHash:currentHash,modelIdentity:identity,kind:"labeling",status:"pending"});
    return;
   }
   if(latestBeforeWrite.revision!==labelingPage.revision||JSON.stringify(latestBeforeWrite.source)!==JSON.stringify(labelingPage.source)){
    await setDocumentProcessingStatus(options.store,{tenantId:job.tenantId,brainId:brain.brainId,documentId:page.id,contentHash:currentHash,modelIdentity:identity,kind:"labeling",status:"pending"});
    throw new YieldJobError("canonical note changed while labeling");
   }
   const updated=applyGeneratedTags(labelingPage.content,labelProperties,topics,businessLabels);
   if (updated!==labelingPage.content || page.source) {
    const source=labelingPage.source ? {...labelingPage.source,provenance:{...labelingPage.source.provenance,sourceType:labelingPage.source.provenance?.sourceType??labelingPage.source.type,retrievedAt:new Date().toISOString(),metadata:{...(labelingPage.source.provenance?.metadata??{}),topics:JSON.stringify(topics),businessLabels:JSON.stringify(businessLabels),labelingModel:provider.id,labelingIdentity:identity,labelingSourceHash:currentHash,labelingStatus:"complete",provider:String(properties.source),contentType:String(properties.contentType),...(typeof properties.project==="string"?{project:properties.project}:{}),...(typeof properties.sourceUrl==="string"?{sourceUrl:properties.sourceUrl}:{}),...(typeof properties.recordingAvailable==="boolean"?{recordingAvailable:String(properties.recordingAvailable)}:{}),...(Array.isArray(properties.recordingLinks)?{recordingLinks:JSON.stringify(properties.recordingLinks)}:{})}}} : undefined;
    await options.repository.putPage(labelingPage.path,updated,labelingPage.revision,source,writeSnapshot.commit);
    projectionJobId=await queueProjection((await currentPage(options.repository,page.id))?.contentHash??labelingPage.contentHash);
   }
   await options.store.query("UPDATE brain_document_processing SET status='complete',completed_at=now(),last_error=NULL,updated_at=now() WHERE tenant_id='local' AND brain_id=$1 AND document_id=$2 AND content_hash=$3 AND model_identity=$4 AND kind='labeling'",[brain.brainId,page.id,currentHash,identity]);
   if (options.providers.embedding) {
    const latest=await options.repository.getPage(labelingPage.path), embeddingHash=latest?.contentHash??labelingPage.contentHash, embeddingModel=options.providers.embedding.model.fingerprint??options.providers.embedding.model.id;
    await options.store.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status) VALUES ('local',$1,$2,$3,$4,'embedding','pending') ON CONFLICT DO NOTHING",[brain.brainId,page.id,embeddingHash,embeddingModel]);
    await queueProcessingJob(options.store,{type:"embedding",tenantId:job.tenantId,maxAttempts:8,priority:50,payload:{repositoryRoot:options.repository.root,documentId:page.id,contentHash:embeddingHash,modelIdentity:embeddingModel,batchSize:16},...(projectionJobId?{dependencyIds:[projectionJobId]}:{}),idempotencyKey:`embedding:${brain.brainId}:${page.id}:${embeddingHash}:${embeddingModel}`});
   }
   await refreshAfterLabelBatch(true);
  } catch(error) {
   if (!(error instanceof YieldJobError)) {
    await recordDocumentProcessingFailure(options.store,{job,workerId:options.workerId,brainId:brain.brainId,documentId:page.id,contentHash:currentHash,modelIdentity:identity,kind:"labeling",error}).catch(()=>{});
    await refreshAfterLabelBatch().catch(()=>{});
   }
   throw error;
  } finally {clearInterval(timer);}
 };
 handlers["integration-sync"] = job => runIntegrationJob({
  store:options.store,repository:options.repository,workerId:options.workerId,
  embeddingProvider:options.providers.embedding,generationProvider:options.providers.generation,
  ...(options.integrations??nativeProviders())
 },job);
 handlers["fathom-source-sync"] = async (job) => {
  const activityRunId = typeof (job.payload as Record<string, unknown> | undefined)?.activityRunId === "string" ? (job.payload as Record<string, unknown>).activityRunId as string : undefined;
  if (job.tenantId !== "local") throw new Error("Fathom sync is local-only");
  const credentials = options.fathom?.credentials??new MacFathomCredentialStore();
  const check = async () => {
   const lease = await options.store.query<{ id: string }>("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]);
   if (!lease.length) throw new Error("Fathom sync lease lost or cancelled");
  };
  let result:Awaited<ReturnType<typeof syncFathom>>|undefined;
  let queued:Awaited<ReturnType<typeof queueFathomPostIngestion>>|undefined;
  const heartbeat=setInterval(()=>{void check().catch(()=>{});},20_000);
  try {
   try {
    const key=await credentials.get();
    result=await syncFathom({client:new FathomClient(key,options.fathom?.fetcher),repository:options.repository,archiveRoot:options.config.archiveRoot,cursor:await readFathomCheckpoint(options.config.archiveRoot),...(options.fathom?.maxPages!==undefined?{maxPages:options.fathom.maxPages}:{}),onProgress:async progress=>{await check();await updateJobProgress(options.store,job.id,options.workerId,{...progress,phase:"listing meetings and writing transcripts"},job.tenantId,job.attempts);}});
   } finally {
    await check();
    queued=await queueFathomPostIngestion({repository:options.repository,store:options.store,embeddingProvider:options.providers.embedding,generationProvider:options.providers.generation,checkLease:check});
   }
  } catch(error) {
   if(error&&typeof error==="object"&&!("retryable" in error&&error.retryable===false)&&!("retryAfterMs" in error&&typeof error.retryAfterMs==="number"&&error.retryAfterMs>0))Object.assign(error,{retryAfterMs:30_000});
   throw error;
  } finally {clearInterval(heartbeat);}
  if(!result)throw new Error("Fathom scan did not finish");
  const projection=queued?.projectionJobId??"unchanged";
  const settings = await readFathomSettings(options.config.stateRoot);
  let pendingDownloads = 0;
  if (settings.downloadRecordings) for (const recordingId of result.recordingIds) if (!(await hasFathomRecording(options.config.archiveRoot, recordingId))) {
   const active = await options.store.query<{ id: string }>("SELECT id FROM brain_jobs WHERE tenant_id=$1 AND type='fathom-recording-download' AND status IN ('pending','running') AND payload->>'recordingId'=$2 LIMIT 1", [job.tenantId, recordingId]);
   if (!active.length) { await enqueueJob(options.store, { type: "fathom-recording-download", tenantId: job.tenantId, priority: 10, maxAttempts: 5, payload: { recordingId, ...(activityRunId ? { activityRunId } : {}) }, idempotencyKey: `fathom-download:${recordingId}:${job.id}` }); pendingDownloads++; }
  }
  if (result.hasMore) await enqueueJob(options.store, { type: "fathom-source-sync", tenantId: job.tenantId, priority: 80, maxAttempts: 8, payload: activityRunId ? { activityRunId } : {}, idempotencyKey: `fathom-continue:${job.id}` });
  await updateJobProgress(options.store, job.id, options.workerId, { scanned: result.scanned, imported: result.imported, unchanged: result.unchanged, failed: result.failed, permissionFailures: result.permissionFailures, hasMore: result.hasMore, pendingDownloads, projection, embeddings: options.providers.embedding ? (queued?.embeddingJobIds.length ? "queued" : "unchanged") : "unconfigured; lexical search available" }, job.tenantId, job.attempts);
 };
 handlers["fathom-recording-download"] = async (job) => {
  const payload = job.payload as { recordingId?: unknown };
  if (job.tenantId !== "local" || typeof payload?.recordingId !== "string") throw new Error("invalid Fathom recording job");
  const recordingId = fathomRecordingId(payload.recordingId), key = await new MacFathomCredentialStore().get();
  const check = async () => {
   const lease = await options.store.query<{ id: string }>("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]);
   if (!lease.length) throw new Error("Fathom download lease lost or cancelled");
  };
  try {
   const downloaded = await downloadFathomRecording({ client: new FathomClient(key), archiveRoot: options.config.archiveRoot, recordingId, check });
   await check(); await linkFathomRecordings({ repository: options.repository, archiveRoot: options.config.archiveRoot, recordingId });
   await queueFathomPostIngestion({ store: options.store, repository: options.repository, embeddingProvider: options.providers.embedding, generationProvider: options.providers.generation, checkLease: check });
   await updateJobProgress(options.store, job.id, options.workerId, { recordingId, completed: downloaded.files.length, unchanged: downloaded.unchanged }, job.tenantId, job.attempts);
  } catch (error) {
   if (error instanceof FathomApiError && error.status === 403) {
    await options.store.query("UPDATE brain_jobs SET progress=jsonb_build_object('recordingId',$4::text,'permissionFailure',true) WHERE id=$1 AND tenant_id=$2 AND worker_id=$3 AND status='running'", [job.id, job.tenantId, options.workerId, recordingId]);
    await options.store.query("UPDATE brain_jobs SET max_attempts=attempts WHERE id=$1 AND tenant_id=$2 AND worker_id=$3 AND status='running'", [job.id, job.tenantId, options.workerId]);
   }
   throw error;
  }
 };
 if (options.executeCatalog) handlers["catalog-execution"] = catalogExecutionHandler({ store: options.store, repository: options.repository, workerId: options.workerId, execute: options.executeCatalog, managedWrites: () => options.config.automation?.managedWrites === true });
 const maintenance = maintenanceScanHandler({ store: options.store, repository: options.repository, workerId: options.workerId, provider: options.providers.generation, managedWrites: () => options.config.automation?.managedWrites === true });
 for (const type of ["maintenance-scan", "fact-extraction", "entity-enrichment", "contradiction-analysis", "deduplication", "staleness-analysis", "dream-maintenance"]) handlers[type] = maintenance;
 handlers["reminder-delivery"] = reminderDeliveryHandler(options);
 handlers.reminders = async (job) => {
  const payload = job.payload as { brainId: string; notify?: boolean };
  if (payload.notify !== undefined && typeof payload.notify !== "boolean") throw new Error("Reminder notify must be an explicit boolean.");
  const context = { scope: "admin" as const, tenantId: job.tenantId, brainId: payload.brainId, principal: "reminder-worker" };
  const check = async () => {
   const live = await options.store.query("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]);
   if (!live.length) throw new Error("Reminder scan cancelled or lease lost.");
  };
  let after: string | undefined, due = 0, requested = 0;
  for (let page = 0; page < 20; page++) {
   await check();
   const result = await listReminders(options.repository, options.store, context, { limit: 100, after });
   due += result.items.length;
   if (payload.notify === true) for (const loop of result.items) { await check(); await enqueueReminder(options.repository, options.store, context, { id: loop.id, expectedRevision: loop.revision }); requested++; }
   if (!result.next) break;
   after = result.next;
  }
  await check();
  await updateJobProgress(options.store, job.id, options.workerId, { due, notificationsRequested: requested, notificationsEnabled: payload.notify === true }, job.tenantId, job.attempts);
 };
 handlers["meeting-preparation"] = async (job) => {
  const controller = new AbortController();
  let checking: Promise<void> | undefined;
  const check = () => checking ??= (async () => {
   const rows = await options.store.query<{ id: string }>("UPDATE brain_jobs SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='running' AND worker_id=$3 AND attempts=$4 RETURNING id", [job.id, job.tenantId, options.workerId, job.attempts]);
   if (!rows.length) { controller.abort(); throw new Error("Meeting preparation cancelled or lease lost."); }
  })().finally(() => { checking = undefined; });
  await check();
  const timer = setInterval(() => { void check().catch(() => {}); }, 1000);
  try {
   const payload = job.payload as Record<string, unknown>;
   const result = await prepareMeeting(options.repository, options.store, { scope: "admin", tenantId: job.tenantId, brainId: String(payload.brainId), principal: "meeting-worker", signal: controller.signal }, { idempotencyKey: "meeting-job:" + job.id, meetingId: payload.meetingId as string | undefined, title: payload.title as string | undefined, participants: payload.participants as string[] | undefined, since: payload.since as string | undefined, maximumEvidence: payload.maximumEvidence as number | undefined }, { embeddingProvider: options.providers.embedding, rerankerProvider: options.providers.reranking }, check);
   await check();
   await updateJobProgress(options.store, job.id, options.workerId, { preparationId: result.id, freshness: result.freshness }, job.tenantId, job.attempts);
  } finally { clearInterval(timer); }
 };
 const bound: typeof handlers = {};
 for (const [type, handler] of Object.entries(handlers)) bound[type] = async (job) => {
  const invalid = (code: string, message: string) => Object.assign(new Error(message), { code, retryable: false, suggestedFix: "Queue this work through the configured brain and its authorized operation catalog." });
  const identity = await options.repository.getIdentity();
  if (job.tenantId !== (options.tenantId ?? "local")) throw invalid("job_scope_mismatch", "The job tenant is outside the configured runtime.");
  if (!job.payload || typeof job.payload !== "object" || Array.isArray(job.payload)) throw invalid("invalid_job_payload", "The job payload must be an object.");
  const payload = job.payload as Record<string, unknown>;
  if (payload.brainId !== undefined && payload.brainId !== identity.brainId) throw invalid("job_scope_mismatch", "The job brain is outside the configured runtime.");
  if (payload.repositoryRoot !== undefined) {
   if (typeof payload.repositoryRoot !== "string" || !payload.repositoryRoot.trim()) throw invalid("job_repository_mismatch", "The job repository is invalid.");
   const requested = await realpath(payload.repositoryRoot).catch(() => undefined);
   if (requested !== await realpath(options.repository.root)) throw invalid("job_repository_mismatch", "The job repository is outside the configured runtime.");
  }
  if (type === "source-synchronization" && (typeof payload.sourceId !== "string" || /^(manas-|google:|integration:)/.test(payload.sourceId) || payload.sourceId === "legacy-archive")) throw invalid("reserved_source", "Generic synchronization cannot impersonate a managed source.");
  await handler({ ...job, payload: { ...payload, brainId: identity.brainId, ...(["index", "indexing", "projection", "projection-repair", "source-synchronization"].includes(type) ? { repositoryRoot: options.repository.root } : {}) } });
 };
 return bound;
}
