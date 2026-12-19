import { describe, expect, test } from "bun:test";

const storeModule = ["..", "src", "brain", "store"].join(String.fromCharCode(47));
const embeddingsModule = ["..", "src", "brain", "local-embeddings"].join(String.fromCharCode(47));
const { openPgliteBrainStore } = await import(storeModule);
const { indexLocalEmbeddings, semanticSearch } = await import(embeddingsModule);

const provider = {
	model: { id: "local-test", dimensions: 2 },
	embed: async (texts: string[]) => texts.map((text) => text.includes("apple") ? [1, 0] : [0, 1]),
};

describe("local embeddings", () => {
	test("stores local vectors and retrieves semantic neighbors", async () => {
		const store = await openPgliteBrainStore();
		try {
			await store.exec("INSERT INTO brain_documents (id, path, content_hash, revision) VALUES ('doc-a', 'notes/a.md', 'a', 'a'), ('doc-b', 'notes/b.md', 'b', 'b')");
			await store.exec("INSERT INTO brain_chunks (id, document_id, ordinal, text, search_vector) VALUES ('chunk-a', 'doc-a', 0, 'apple orchard', to_tsvector('simple', 'apple orchard')), ('chunk-b', 'doc-b', 0, 'ocean water', to_tsvector('simple', 'ocean water'))");
			expect(await indexLocalEmbeddings(store, provider)).toMatchObject({ embedded: 2, model: "local-test", dimensions: 2 });
			expect((await semanticSearch(store, provider, "apple"))[0]).toMatchObject({ id: "chunk-a" });
		} finally { await store.close(); }
	});
	test("reports embedding item counts after each durable work batch", async () => {
		const store = await openPgliteBrainStore();
		try {
			await store.exec("INSERT INTO brain_documents (id, path, content_hash, revision) VALUES ('progress-a', 'notes/progress-a.md', 'a', 'a'), ('progress-b', 'notes/progress-b.md', 'b', 'b')");
			await store.exec("INSERT INTO brain_chunks (id, document_id, ordinal, text, search_vector) VALUES ('progress-chunk-a', 'progress-a', 0, 'first text', to_tsvector('simple', 'first text')), ('progress-chunk-b', 'progress-b', 0, 'second text', to_tsvector('simple', 'second text'))");
			const updates: Array<{ embedded: number; total: number }> = [];
			await indexLocalEmbeddings(store, provider, 1, { tenantId: "local", brainId: "local" }, undefined, undefined, (progress: { embedded: number; total: number }) => { updates.push(progress); });
			expect(updates).toEqual([{ embedded: 0, total: 2 }, { embedded: 1, total: 2 }, { embedded: 2, total: 2 }]);
		} finally { await store.close(); }
	});

	test("uses a model fingerprint to separate vector compatibility domains", async () => {
		const store = await openPgliteBrainStore();
		try {
			await store.exec("INSERT INTO brain_documents (id, path, content_hash, revision) VALUES ('fingerprint-doc', 'notes/fingerprint.md', 'h', 'r')");
			await store.exec("INSERT INTO brain_chunks (id, document_id, ordinal, text, search_vector) VALUES ('fingerprint-chunk', 'fingerprint-doc', 0, 'fingerprint text', to_tsvector('simple', 'fingerprint text'))");
			const provider = { model: { id: "same-name", dimensions: 2, fingerprint: "fingerprint-a" }, embed: async () => [[1, 0]] };
			await indexLocalEmbeddings(store, provider);
			expect(await store.query("SELECT model_fingerprint AS embedding_model FROM brain_chunk_embeddings WHERE chunk_id = 'fingerprint-chunk'")).toEqual([{ embedding_model: "fingerprint-a" }]);
		} finally { await store.close(); }
	});
});

test("MLX staging resumes without replacing active vectors and supports rollback", async () => {
	const { stageBatch } = await import("../src/brain/mlx-migration");
	const store = await openPgliteBrainStore();
	try {
		await store.exec("INSERT INTO brain_documents (id,path,content_hash,revision) VALUES ('d','a.md','h','r')");
		await store.exec("INSERT INTO brain_chunks (id,document_id,ordinal,text,search_vector) VALUES ('c','d',0,'apple',to_tsvector('simple','apple'))");
		await indexLocalEmbeddings(store,provider);
		const replacement = {
			model: {id:"Qwen3-Embedding-8B",dimensions:1536,fingerprint:"test-qwen"},
			embed: async () => [[1,...Array(1535).fill(0)]],
		};
		await expect(stageBatch(store,"local","",{...replacement,embed:async()=>[Array(1536).fill(0)]})).rejects.toThrow("Invalid MLX vector");
		expect(await stageBatch(store,"local","",replacement)).toBe("c");
		expect(await stageBatch(store,"local","",replacement)).toBeUndefined();
		expect(await store.query("SELECT embedding FROM brain_chunks")).toEqual([{embedding:null}]);
		for (const model of [replacement,provider]) expect((await semanticSearch(store,model,"apple"))[0]?.id).toBe("c");
	} finally { await store.close(); }
});
