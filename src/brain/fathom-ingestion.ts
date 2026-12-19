import type { BrainRepository } from "./repository";
import type { BrainStore } from "./store";
import { applyGeneratedTags, type LabelProperties } from "./topic-labeling";
import { queuePostIngestionWork } from "./post-ingestion";

/** Reconcile canonical notes even when the source scan failed after a partial commit. */
export async function queueFathomPostIngestion(input:{repository:BrainRepository;store:BrainStore;embeddingProvider?:{model:{id:string;fingerprint?:string}};generationProvider?:{id?:string;fingerprint?:string};checkLease?:()=>Promise<void>}) {
 const snapshot=await input.repository.snapshot();
 const documents:Array<{documentId:string;properties:LabelProperties}>=[];
 for(const entry of snapshot.pages.filter(page=>!page.deleted&&page.path.startsWith("meetings/fathom/")&&page.source?.type.startsWith("fathom:"))) {
  await input.checkLease?.();
  const page=await input.repository.readPage(snapshot,entry.id),source=entry.source!,metadata=source.provenance?.metadata??{};
  const sourceUrl=page.content.match(/^- \*\*Source:\*\* (https?:\/\/\S+)/m)?.[1];
  const localLinks=[...page.content.matchAll(/^- \*\*Recording:\*\* \[([^\]]+)\]\(([^)]+)\)/gm)].map(match=>match[2]!);
  const recordingLinks=[...new Set([...(sourceUrl?[sourceUrl]:[]),...localLinks])];
  const properties:LabelProperties={source:"fathom",contentType:"transcript",...(metadata.project?{project:metadata.project}:{}),...(sourceUrl?{sourceUrl}:{}),recordingAvailable:recordingLinks.length>0,recordingLinks};
  const {sourceUrl:_sourceUrl,recordingAvailable:_recordingAvailable,recordingLinks:_recordingLinks,...retained}=metadata;
  const nextMetadata={...retained,provider:"fathom",contentType:"transcript",...(sourceUrl?{sourceUrl}:{}),recordingAvailable:String(properties.recordingAvailable),recordingLinks:JSON.stringify(recordingLinks)};
  const content=applyGeneratedTags(page.content,properties);
  if(content!==page.content||JSON.stringify(Object.entries(metadata).sort())!==JSON.stringify(Object.entries(nextMetadata).sort())) {
   await input.repository.putPage(page.path,content,page.revision,{...source,provenance:{...source.provenance,sourceType:source.provenance?.sourceType??source.type,retrievedAt:new Date().toISOString(),metadata:nextMetadata}},await input.repository.head());
  }
  documents.push({documentId:entry.id,properties});
 }
 await input.checkLease?.();
 return {...await queuePostIngestionWork({...input,documents,labelPriority:30}),documents:documents.length};
}
