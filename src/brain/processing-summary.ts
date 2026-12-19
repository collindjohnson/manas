import type { BrainRepository, BrainSnapshot } from "./repository";
import type { BrainStore } from "./store";
import { currentSourceHash } from "./obsidian-index";

/** Count the current revision, including externally applied labels, as the vault index does. */
export async function currentProcessingSummary(repository: BrainRepository, snapshot: BrainSnapshot, store: BrainStore, models: { embedding: string | null; labeling: string | null }): Promise<Record<string, number>> {
 const rows = await store.query<{ document_id: string; kind: string; status: string; content_hash: string }>(
  "SELECT document_id,kind,status,content_hash FROM brain_document_processing WHERE tenant_id='local' AND brain_id=$1 AND ((kind='embedding' AND model_identity=$2) OR (kind='labeling' AND model_identity=$3))",
  [snapshot.brainId, models.embedding, models.labeling],
 );
 const states = new Map(rows.map(row => [JSON.stringify([row.document_id, row.kind, row.content_hash]), row.status]));
 const counts: Record<string, number> = {};
 const add = (kind: string, status: string | undefined) => { if (status) { const key = kind + "." + status; counts[key] = (counts[key] ?? 0) + 1; } };
 for (const page of snapshot.pages) {
  if (page.deleted) continue;
  add("embedding", states.get(JSON.stringify([page.id, "embedding", page.contentHash])));
  const sourceHash = page.source?.contentHash ?? await currentSourceHash(repository, snapshot, page.id);
  const metadata = page.source?.provenance?.metadata;
  const externallyComplete = metadata?.labelingStatus === "complete" && metadata.labelingSourceHash === sourceHash;
  add("labeling", externallyComplete ? "complete" : states.get(JSON.stringify([page.id, "labeling", sourceHash])));
 }
 return counts;
}
