import { expect, test } from "bun:test";
import { openPgliteBrainStore } from "../src/brain/store";
import { clearDuplicateVectors, vectorInventory, reconstructLegacyVectors } from "../src/brain/vector-maintenance";
import { sourceHealth } from "../src/brain/source-health";

test("cleanup is scoped, exact, resumable and reversible", async () => {
	const store = await openPgliteBrainStore();
	const scope = { tenantId: "local", brainId: "local" };
	try {
		await store.exec(`
   INSERT INTO brain_documents (id,path,content_hash,revision) VALUES ('doc','note.md','a','a');
   INSERT INTO brain_chunks (id,document_id,ordinal,text,search_vector,embedding_model,embedding)
   SELECT i::text,'doc',i,'text',to_tsvector('simple','text'),'first','[1,0]'::vector FROM generate_series(1,5) i;
   INSERT INTO brain_chunk_embeddings (chunk_id,tenant_id,brain_id,model_fingerprint,dimensions,embedding)
   SELECT id,'local','local','first',2,CASE WHEN id='4' THEN '[0,1]'::vector ELSE embedding END FROM brain_chunks WHERE id<>'5';`);
		expect(await vectorInventory(store, scope)).toEqual({
			legacy: 5,
			matches: 3,
			missing: 1,
			conflicts: 1,
			payloadBytes: 24,
		});
		expect(await clearDuplicateVectors(store, { ...scope, tenantId: "other" })).toBe(0);
		await expect(
			clearDuplicateVectors(store, scope, {
				batchSize: 2,
				afterBatch: async () => {
					throw new Error("interrupted");
				},
			}),
		).rejects.toThrow("interrupted");
		expect(await clearDuplicateVectors(store, scope)).toBe(1);
		expect(await clearDuplicateVectors(store, scope)).toBe(0);
		expect(await vectorInventory(store, scope)).toMatchObject({ legacy: 2, missing: 1, conflicts: 1 });
		expect((await sourceHealth(store, "local"))[0]?.embeddedChunks).toBe(4);
		await reconstructLegacyVectors(store, scope);
		expect((await vectorInventory(store, scope)).matches).toBe(3);
	} finally {
		await store.close();
	}
});
