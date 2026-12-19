import * as coverageModule from "./analytics";
import { createHash } from "node:crypto";
import type { EmbeddingProvider } from "@manas-brain-providers";

type Store = {
	query<T extends Record<string, unknown>>(sql: string, parameters?: Array<string | number | boolean | null | Uint8Array>): Promise<T[]>;
	exec(sql: string): Promise<void>;
};

type Provider = EmbeddingProvider;
type EmbeddingScope = { tenantId: string; brainId: string; allowedAccessLabels?: string[] };

function vectorLiteral(vector: number[]): string {
	if (!vector.length || vector.some((value) => !Number.isFinite(value))) throw new Error("invalid embedding vector");
	return `[${vector.join(",")}]`;
}

function indexName(modelIdentity: string, dimensions: number): string {
	const suffix = modelIdentity.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 24) || "default";
	const identityHash = createHash("sha256").update(`${modelIdentity}:${dimensions}`).digest("hex").slice(0, 16);
	return `brain_chunks_embedding_hnsw_${suffix}_${identityHash}`;
}

export async function indexLocalEmbeddings(store: Store, provider: Provider, batchSize = 32, scope: EmbeddingScope = { tenantId: "local", brainId: "local" }, documentId?: string, checkLease?: () => Promise<void>, onProgress?: (progress: { embedded: number; total: number }) => void | Promise<void>): Promise<{ embedded: number; model: string; dimensions: number }> {
	if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("invalid embedding batch size");
	if (!scope.tenantId.trim() || !scope.brainId.trim()) throw new Error("invalid embedding scope");
	const modelIdentity = provider.model.fingerprint ?? provider.model.id;
	const bind = [modelIdentity, scope.tenantId, scope.brainId, documentId ?? null];
	const missing = " FROM brain_chunks c JOIN brain_documents d ON d.id = c.document_id WHERE d.tenant_id = $2 AND d.brain_id = $3 AND d.deleted_at IS NULL AND NOT d.stale AND ($4::text IS NULL OR d.id = $4) AND NOT EXISTS (SELECT 1 FROM brain_chunk_embeddings e WHERE e.chunk_id = c.id AND e.tenant_id = $2 AND e.brain_id = $3 AND e.model_fingerprint = $1)";
	const summary = await store.query<{document_id:string;content_hash:string;count:number}>(
	 "SELECT d.id AS document_id,d.content_hash,count(*)::int AS count" + missing + " GROUP BY d.id,d.content_hash",bind);
	const total = summary.reduce((n,doc)=>n+doc.count,0);
	let embedded = 0;
	const documents = new Map(summary.map(row=>[row.document_id,row.content_hash]));
	if(documentId){const current=await store.query<{content_hash:string}>("SELECT content_hash FROM brain_documents WHERE id=$1 AND tenant_id=$2 AND brain_id=$3 AND deleted_at IS NULL",[documentId,scope.tenantId,scope.brainId]);if(current[0]) documents.set(documentId,current[0].content_hash);}
	await onProgress?.({ embedded, total });
	for(const [id,contentHash] of documents) await store.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,content_hash,model_identity,kind,status,started_at,last_error) VALUES ($1,$2,$3,$4,$5,'embedding','processing',now(),NULL) ON CONFLICT (tenant_id,brain_id,document_id,content_hash,model_identity,kind) DO UPDATE SET status='processing',started_at=now(),last_error=NULL,updated_at=now()",[scope.tenantId,scope.brainId,id,contentHash,modelIdentity]);
	try {
	 let cursor = "";
	 while (embedded < total) {
			await checkLease?.();
			const batch = await store.query<{id:string;text:string;document_id:string;content_hash:string}>(
    "SELECT c.id,c.text,d.id AS document_id,d.content_hash" + missing + " AND c.id > $5 ORDER BY c.id LIMIT $6", [...bind,cursor,batchSize]);
   if (!batch.length) break;
   cursor = batch[batch.length-1]!.id;
   if (batch.some(row=>documents.get(row.document_id)!==row.content_hash)) throw new Error("Embedding input changed during indexing");
			const vectors = await provider.embed(batch.map((item) => item.text), "document");
			await checkLease?.();
			if (vectors.length !== batch.length) throw new Error("embedding provider returned an invalid batch");
			for (const [index, row] of batch.entries()) {
				const vector = vectors[index]!;
				if (vector.length !== provider.model.dimensions) throw new Error("embedding provider returned an invalid vector");
				const inserted = await store.query(
     "INSERT INTO brain_chunk_embeddings (chunk_id, tenant_id, brain_id, model_fingerprint, dimensions, embedding) SELECT c.id,$2,$3,$4,$5,$6::vector FROM brain_chunks c JOIN brain_documents d ON d.id=c.document_id WHERE c.id=$1 AND d.tenant_id=$2 AND d.brain_id=$3 AND d.content_hash=$7 AND d.deleted_at IS NULL AND NOT d.stale AND c.text=$8 ON CONFLICT (tenant_id,brain_id,chunk_id,model_fingerprint) DO NOTHING RETURNING chunk_id",
     [row.id,scope.tenantId,scope.brainId,modelIdentity,provider.model.dimensions,vectorLiteral(vector),row.content_hash,row.text]);
    if (!inserted.length) throw new Error("Embedding input changed during generation");
				embedded += 1;
			}
			await onProgress?.({ embedded, total });
	 }
	 for(const [id,contentHash] of documents){
		await checkLease?.();
		const counts=await store.query<{total:number;done:number}>("SELECT count(c.id)::int total,count(e.chunk_id)::int done FROM brain_chunks c LEFT JOIN brain_chunk_embeddings e ON e.chunk_id=c.id AND e.tenant_id=$2 AND e.brain_id=$3 AND e.model_fingerprint=$4 JOIN brain_documents d ON d.id=c.document_id WHERE c.document_id=$1 AND d.tenant_id=$2 AND d.brain_id=$3 AND d.deleted_at IS NULL AND NOT d.stale GROUP BY d.content_hash",[id,scope.tenantId,scope.brainId,modelIdentity]);
		const complete=counts.length===0||counts[0]!.done===counts[0]!.total;
		await store.query("UPDATE brain_document_processing SET status=$6,completed_at=CASE WHEN $6='complete' THEN now() ELSE NULL END,last_error=NULL,updated_at=now() WHERE tenant_id=$1 AND brain_id=$2 AND document_id=$3 AND content_hash=$4 AND model_identity=$5 AND kind='embedding'",[scope.tenantId,scope.brainId,id,contentHash,modelIdentity,complete?"complete":"pending"]);
	 }
	} catch(error){
	 // A replacement attempt may already own this content and model. Do not
	 // overwrite its processing state after the original lease is lost.
	 try { await checkLease?.(); } catch { throw error; }
	 for(const [id,contentHash] of documents) await store.query("UPDATE brain_document_processing SET status='failed',last_error=$6,updated_at=now() WHERE tenant_id=$1 AND brain_id=$2 AND document_id=$3 AND content_hash=$4 AND model_identity=$5 AND kind='embedding'",[scope.tenantId,scope.brainId,id,contentHash,modelIdentity,(error instanceof Error?error.message:"embedding failed").slice(0,500)]).catch(()=>{});
	 throw error;
	}
	const dimension = provider.model.dimensions;
	await ensureEmbeddingIndex(store,modelIdentity,dimension);
	if (documentId && checkLease) {
  await scheduleCoverage(store,{...scope,modelFingerprint:modelIdentity});
 } else {
  await coverageModule.refreshEmbeddingCoverage(store,{...scope,modelFingerprint:modelIdentity});
 }
	return { embedded, model: modelIdentity, dimensions: dimension };
}

// Recount at most once per short burst. A final refresh runs on drain or shutdown.
type CoverageScope = EmbeddingScope & {modelFingerprint:string};
const pendingCoverage = new WeakMap<Store,Map<string,CoverageScope>>();
async function scheduleCoverage(store: Store, scope: CoverageScope) {
 const pending = pendingCoverage.get(store) ?? new Map<string,CoverageScope>();
 pendingCoverage.set(store,pending);
 pending.set(JSON.stringify([scope.tenantId,scope.brainId,scope.modelFingerprint]),scope);
 const more = await store.query("SELECT 1 FROM brain_jobs WHERE tenant_id=$1 AND type='embedding' AND status='pending' AND available_at <= now() AND payload->>'modelIdentity'=$2 LIMIT 1",[scope.tenantId,scope.modelFingerprint]);
 if (!more.length) await flushEmbeddingCoverage(store);
}

export async function flushEmbeddingCoverage(store:Store) {
 const pending=pendingCoverage.get(store);
 if (!pending) return;
 for (const [key,scope] of pending) {
  await coverageModule.refreshEmbeddingCoverage(store,scope);
  if (pending.get(key)===scope) pending.delete(key);
 }
}

const ensured = new WeakMap<Store,Set<string>>();
export async function ensureEmbeddingIndex(store: Store, modelIdentity: string, dimension: number) {
	if (!Number.isSafeInteger(dimension) || dimension < 1) throw new Error("invalid embedding dimension");
	const key = indexName(modelIdentity,dimension);
	if (ensured.get(store)?.has(key)) return;
	const model = modelIdentity.replaceAll("'", "''");
	await store.exec(`CREATE INDEX IF NOT EXISTS ${indexName(modelIdentity, dimension)} ON brain_chunk_embeddings USING hnsw ((embedding::vector(${dimension})) vector_cosine_ops) WHERE model_fingerprint = '${model}'`);
	const known = ensured.get(store) ?? new Set<string>();
 known.add(key);
 ensured.set(store,known);
}

export async function semanticSearch(store: Store, provider: Provider, query: string, limit = 20, scope: EmbeddingScope = { tenantId: "local", brainId: "local" }): Promise<Array<{ id: string; document_id: string; path: string; text: string; distance: number }>> {
	if (!scope.tenantId.trim() || !scope.brainId.trim()) throw new Error("invalid embedding scope");
	const [vector] = await provider.embed([query], "query");
	if (!vector || vector.length !== provider.model.dimensions) throw new Error("embedding provider returned an invalid vector");
	const parameters = [vectorLiteral(vector), provider.model.fingerprint ?? provider.model.id, limit, scope.tenantId, scope.brainId, scope.allowedAccessLabels === undefined ? null : JSON.stringify([...new Set(scope.allowedAccessLabels)].sort())];
	type Hit = { id: string; document_id: string; path: string; text: string; distance: number };
	// Match the expression index exactly. A secondary ORDER BY inside the nearest
	// neighbor scan prevents pgvector from using HNSW. Keep exact search for
	// restricted scopes, larger requests and underfilled approximate results.
	if (provider.model.id === "Qwen3-Embedding-8B" && provider.model.dimensions === 1536 && limit <= 40 && scope.allowedAccessLabels === undefined) {
		const hits = await store.query<Hit>(`WITH nearest AS MATERIALIZED (
			SELECT e.chunk_id, e.embedding::vector(1536) <=> $1::vector AS distance
			FROM brain_chunk_embeddings e
			WHERE e.model_fingerprint = $2 AND e.tenant_id = $4 AND e.brain_id = $5
			ORDER BY e.embedding::vector(1536) <=> $1::vector LIMIT $3
		)
		SELECT c.id, c.document_id, d.path, c.text, n.distance FROM nearest n
		JOIN brain_chunks c ON c.id = n.chunk_id JOIN brain_documents d ON d.id = c.document_id
		WHERE d.tenant_id = $4 AND d.brain_id = $5 AND d.deleted_at IS NULL AND NOT d.stale
		ORDER BY n.distance, d.path, c.id`, parameters.slice(0,5));
		if (hits.length === limit) return hits;
	}
	return store.query<Hit>(
		"SELECT c.id, c.document_id, d.path, c.text, e.embedding <=> $1::vector AS distance FROM brain_chunk_embeddings e JOIN brain_chunks c ON c.id = e.chunk_id JOIN brain_documents d ON d.id = c.document_id WHERE d.tenant_id = $4 AND d.brain_id = $5 AND e.tenant_id = $4 AND e.brain_id = $5 AND d.deleted_at IS NULL AND NOT d.stale AND ($6::jsonb IS NULL OR d.access_labels <@ $6::jsonb) AND e.model_fingerprint = $2 ORDER BY e.embedding <=> $1::vector, d.path LIMIT $3",
		parameters,
	);
}
