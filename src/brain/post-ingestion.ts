import type { BrainStore } from "./store";
import type { BrainRepository } from "./repository";
import { contentDigest, sourceText, type LabelProperties } from "./topic-labeling";
import { enqueueJob } from "./jobs";
import { syncDocumentProcessingWithJob } from "./document-processing";

/** Reconcile failed processing work while retaining explicit owner cancellations. */
export async function queueProcessingJob(store: BrainStore, input: Parameters<typeof enqueueJob>[1]) {
 if (!["projection","embedding"].includes(input.type)) throw new Error("invalid recoverable processing type");
 const job=await enqueueJob(store,input);
 await store.query("UPDATE brain_jobs SET status='pending',attempts=0,dead_lettered=false,worker_id=NULL,lease_expires_at=NULL,last_error=NULL,available_at=now(),dependency_ids=$3::jsonb,max_attempts=$4,priority=GREATEST(priority,$5),updated_at=now() WHERE id=$1 AND tenant_id=$2 AND (status='failed' OR (status='cancelled' AND last_error='dependency failed or was cancelled'))",[job.id,input.tenantId??"local",JSON.stringify(input.dependencyIds??[]),input.maxAttempts??8,input.priority??0]);
 await store.query("UPDATE brain_jobs SET dependency_ids=$3::jsonb WHERE id=$1 AND tenant_id=$2 AND status='pending' AND dependency_ids IS DISTINCT FROM $3::jsonb",[job.id,input.tenantId??"local",JSON.stringify(input.dependencyIds??[])]);
 return enqueueJob(store,input);
}

export async function queueTopicLabeling(store:BrainStore,input:{tenantId:string;brainId:string;payload:Record<string,unknown>;idempotencyKey:string;priority?:number;maxAttempts?:number}) {
 const {brainId,...jobInput}=input;
 const job=await enqueueJob(store,{type:"topic-labeling",...jobInput});
 const payload=JSON.stringify(input.payload),priority=input.priority??0;
 await store.query("UPDATE brain_jobs SET payload=$2::jsonb,priority=GREATEST(priority,$3),status=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN 'pending' ELSE status END,attempts=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN 0 ELSE attempts END,dead_lettered=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN false ELSE dead_lettered END,worker_id=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN NULL ELSE worker_id END,lease_expires_at=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN NULL ELSE lease_expires_at END,available_at=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN now() ELSE available_at END,last_error=CASE WHEN payload IS DISTINCT FROM $2::jsonb THEN NULL ELSE last_error END,updated_at=now() WHERE id=$1 AND tenant_id=$4 AND status IN ('pending','complete','failed') AND (payload IS DISTINCT FROM $2::jsonb OR priority<$3)",[job.id,payload,priority,input.tenantId]);
 const target=input.payload as {documentId?:unknown;contentHash?:unknown;modelIdentity?:unknown};
 if(typeof target.documentId==="string"&&typeof target.contentHash==="string"&&typeof target.modelIdentity==="string") await syncDocumentProcessingWithJob(store,{tenantId:input.tenantId,brainId,documentId:target.documentId,contentHash:target.contentHash,modelIdentity:target.modelIdentity,kind:"labeling",jobId:job.id});
 return job;
}

/** Durably schedule all work for the current canonical revisions before ingestion completes. */
export async function queuePostIngestionWork(input:{store:BrainStore;repository:BrainRepository;tenantId?:string;documents:Array<{documentId:string;properties:LabelProperties}>;embeddingProvider?:{model:{id:string;fingerprint?:string}};generationProvider?:{id?:string;fingerprint?:string};labelPriority?:number}) {
 const {store,repository}=input,tenantId=input.tenantId??"local",snapshot=await repository.snapshot();
 const selected=new Map(input.documents.map(document=>[document.documentId,document.properties]));
 const documents=snapshot.pages.filter(entry=>!entry.deleted&&selected.has(entry.id));
 if(!documents.length)return {projectionJobId:null,embeddingJobIds:[],labelingJobIds:[]};
 const projection=await queueProcessingJob(store,{type:"projection",tenantId,priority:100,maxAttempts:8,payload:{repositoryRoot:repository.root},idempotencyKey:`post-ingestion-projection:${snapshot.brainId}:${snapshot.commit}`});
 const embeddingJobIds:string[]=[],labelingJobIds:string[]=[];
 for(const entry of documents) {
  if(input.embeddingProvider) {
   const modelIdentity=input.embeddingProvider.model.fingerprint??input.embeddingProvider.model.id;
   const job=await queueProcessingJob(store,{type:"embedding",tenantId,priority:50,maxAttempts:8,payload:{repositoryRoot:repository.root,documentId:entry.id,contentHash:entry.contentHash,modelIdentity,batchSize:16},dependencyIds:[projection.id],idempotencyKey:`embedding:${snapshot.brainId}:${entry.id}:${entry.contentHash}:${modelIdentity}`});
   await syncDocumentProcessingWithJob(store,{tenantId,brainId:snapshot.brainId,documentId:entry.id,contentHash:entry.contentHash,modelIdentity,kind:"embedding",jobId:job.id});
   embeddingJobIds.push(job.id);
  }
  if(input.generationProvider) {
   const modelIdentity=input.generationProvider.fingerprint??input.generationProvider.id??"generation",contentHash=entry.source?.contentHash??contentDigest(sourceText(await repository.readPage(snapshot,entry.id)));
   const job=await queueTopicLabeling(store,{tenantId,brainId:snapshot.brainId,priority:input.labelPriority??0,maxAttempts:8,payload:{repositoryRoot:repository.root,documentId:entry.id,contentHash,modelIdentity,properties:selected.get(entry.id)!},idempotencyKey:`label:${snapshot.brainId}:${entry.id}:${contentHash}:${modelIdentity}`});
   labelingJobIds.push(job.id);
  }
 }
 return {projectionJobId:projection.id,embeddingJobIds,labelingJobIds};
}
