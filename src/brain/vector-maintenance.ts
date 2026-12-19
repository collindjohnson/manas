import type { BrainStore } from "./store";

export type VectorScope = { tenantId: string; brainId: string };
type Inventory = { legacy: number; matches: number; missing: number; conflicts: number; payloadBytes: number };

const pairing = `
 FROM brain_chunks c JOIN brain_documents d ON d.id=c.document_id
 LEFT JOIN brain_chunk_embeddings e ON e.chunk_id=c.id AND e.model_fingerprint=c.embedding_model
 AND e.tenant_id=d.tenant_id AND e.brain_id=d.brain_id
 WHERE d.tenant_id=$1 AND d.brain_id=$2 AND c.embedding IS NOT NULL`;
// Compare serialized IEEE values as well as dimensions. No reliance on approximate similarity.
const identical = "e.dimensions=vector_dims(c.embedding) AND vector_send(e.embedding)=vector_send(c.embedding)";

export async function vectorInventory(store: BrainStore, scope: VectorScope): Promise<Inventory> {
	const [row] = await store.query<Inventory>(
		`
  SELECT count(*)::int legacy, count(*) FILTER (WHERE matched)::int matches,
   count(*) FILTER (WHERE missing)::int missing,
   count(*) FILTER (WHERE NOT missing AND NOT matched)::int conflicts,
   coalesce(sum(dimensions::bigint*4) FILTER (WHERE matched),0)::float8 AS "payloadBytes"
  FROM (SELECT e.chunk_id IS NULL AS missing, e.dimensions, (${identical}) AS matched ${pairing}) inventory`,
		[scope.tenantId, scope.brainId],
	);
	return row!;
}

// Offline only. A committed batch is its own checkpoint. Recheck the complete
// match in the same statement that clears the legacy column, even on resume.
export async function clearDuplicateVectors(
	store: BrainStore,
	scope: VectorScope,
	options: { batchSize?: number; afterBatch?: (count: number) => Promise<void> } = {},
) {
	const limit = options.batchSize ?? 512;
	if (!Number.isInteger(limit) || limit < 1 || limit > 2048) throw new Error("Invalid vector batch size");
	let cursor: string | null = null,
		cleared = 0;
	for (;;) {
		const rows: { id: string; removed: boolean }[] = await store.query<{ id: string; removed: boolean }>(
			`
   WITH page AS MATERIALIZED (
    SELECT c.id FROM brain_chunks c JOIN brain_documents d ON d.id=c.document_id
    WHERE d.tenant_id=$1 AND d.brain_id=$2 AND c.embedding IS NOT NULL
    AND ($3::text IS NULL OR c.id>$3) ORDER BY c.id LIMIT $4 FOR UPDATE OF c
   ), cleared AS (
    UPDATE brain_chunks c SET embedding=NULL
    FROM page p, brain_chunk_embeddings e
    WHERE c.id=p.id AND e.chunk_id=p.id AND e.model_fingerprint=c.embedding_model
    AND e.tenant_id=$1 AND e.brain_id=$2 AND ${identical} RETURNING c.id
   ) SELECT p.id,t.id IS NOT NULL AS removed FROM page p LEFT JOIN cleared t ON t.id=p.id ORDER BY p.id`,
			[scope.tenantId, scope.brainId, cursor, limit],
		);
		if (!rows.length) break;
		cursor = rows[rows.length - 1]!.id;
		cleared += rows.filter((row) => row.removed).length;
		await options.afterBatch?.(cleared);
		if (rows.length < limit) break;
	}
	return cleared;
}

// The small fingerprint on a cleaned chunk records which model held its legacy
// value. New embeddings never set this field. Only use on an offline copy.
export async function reconstructLegacyVectors(store: BrainStore, scope: VectorScope) {
	return store.query(
		`UPDATE brain_chunks c SET embedding=e.embedding
 FROM brain_chunk_embeddings e JOIN brain_documents d ON d.tenant_id=e.tenant_id AND d.brain_id=e.brain_id
 WHERE c.document_id=d.id AND e.chunk_id=c.id AND e.model_fingerprint=c.embedding_model
 AND c.embedding IS NULL AND d.tenant_id=$1 AND d.brain_id=$2`,
		[scope.tenantId, scope.brainId],
	);
}
