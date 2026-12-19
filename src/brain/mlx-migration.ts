import { ensureEmbeddingIndex } from "./local-embeddings";
import { rename } from "node:fs/promises";
import { writeSetupConfiguration } from "../setup-persistence";
import { refreshEmbeddingCoverage } from "./analytics";
import type { BrainStore } from "./store";
import { OpenAiCompatibleEmbeddingProvider, OpenAiCompatibleRerankerProvider, type EmbeddingProvider } from "./providers";


const base = "http://127.0.0.1:8798/v1";
export const mlxSettings = {
	embedding: { model: "Qwen3-Embedding-8B", dimensions: 1536, endpoint: base + "/embeddings", privacy: "local", provider: "openai-compatible" },
	reranking: { model: "Qwen3-Reranker-8B", endpoint: base + "/rerank", privacy: "local", provider: "openai-compatible" },
} as const;

const timeout = { timeoutMs: 300_000 };
const embedding = new OpenAiCompatibleEmbeddingProvider({ id: mlxSettings.embedding.model, dimensions: 1536 }, mlxSettings.embedding.endpoint, undefined, "local", timeout);
const ranking = new OpenAiCompatibleRerankerProvider(mlxSettings.reranking.model, mlxSettings.reranking.endpoint, undefined, "local", {}, timeout);

const live = " FROM brain_chunks c JOIN brain_documents d ON d.id=c.document_id WHERE d.tenant_id='local' AND d.brain_id=$1 AND d.deleted_at IS NULL";
const missing = " AND NOT EXISTS (SELECT 1 FROM brain_chunk_embeddings e WHERE e.chunk_id=c.id AND e.tenant_id='local' AND e.brain_id=$1 AND e.model_fingerprint=$2 AND e.dimensions=1536)";

// Never hold a database transaction across inference. Reject stale chunks on write.
export async function stageBatch(store: BrainStore, brainId: string, cursor: string, provider: EmbeddingProvider = embedding) {
	const identity = provider.model.fingerprint!;
	const rows = await store.query<{id:string;text:string;text_hash:string}>(
		"SELECT c.id,c.text,c.text_hash" + live + missing + " AND c.id > $3 ORDER BY c.id LIMIT 16", [brainId, identity, cursor]);
	if (!rows.length) return;
	const vectors = await provider.embed(rows.map(row => row.text), "document");
	if (vectors.length !== rows.length) throw new Error("Incomplete MLX batch");
	await store.transaction(async tx => {
		for (const [i, row] of rows.entries()) {
			const vector = vectors[i]!;
			if (vector.length !== 1536 || !vector.every(Number.isFinite) || Math.abs(Math.hypot(...vector)-1)>0.001) throw new Error("Invalid MLX vector");
			await tx.query("INSERT INTO brain_chunk_embeddings (chunk_id,tenant_id,brain_id,model_fingerprint,dimensions,embedding) SELECT c.id,'local',$1,$2,1536,$3::vector" + live + " AND c.id=$4 AND c.text_hash=$5 ON CONFLICT DO NOTHING", [brainId,identity,JSON.stringify(vector),row.id,row.text_hash]);
		}
	});
	return rows.at(-1)!.id;
}

export async function stageMlx(store: BrainStore, brainId: string, current: EmbeddingProvider | undefined, stopped: () => boolean) {
	const sample = await ranking.rerank("What is the capital of France?", [{id:"noise",text:"Bread contains flour."},{id:"answer",text:"Paris is the capital of France."}]);
	const answer = sample.find(x=>x.id==="answer")!.score;
	const noise = sample.find(x=>x.id==="noise")!.score;
	if (!(answer > noise && answer <= 1 && noise >= 0)) throw new Error("MLX rank validation failed");
	console.info("MLX ranking", {answer,noise});
	let cursor = "";
	let batches = 0;
	while (!stopped()) {
		const next = await stageBatch(store,brainId,cursor);
		if (next) {
			cursor = next;
			if (++batches % 50 === 0) console.info("MLX staged batches", batches);
			continue;
		}
		const params = [brainId,embedding.model.fingerprint!];
		if ((await store.query("SELECT 1" + live + missing + " LIMIT 1",params)).length) {
			cursor = "";
			continue;
		}
		const [count] = await store.query("SELECT count(*)::int AS total"+live,[brainId]);
		if (!count?.total) throw new Error("Empty projection");
		console.info("MLX coverage",count.total);
		await ensureEmbeddingIndex(store,embedding.model.fingerprint!,1536);
		if ((await store.query("SELECT 1"+live+missing+" LIMIT 1",params)).length) { cursor=""; continue; }
		console.info("MLX staging complete",params[1]);
		return;
	}
}

// Only a Studio service with an explicit request for this brain may switch.
export async function migrateWhenReady(engine: import("../engine").BrainEngine, path: string, stopped: () => boolean) {
	const { store, repository, providers } = engine;
	const current = providers.embedding;
	const request = path + ".stage-mlx";
	if (!store || current?.model.id === embedding.model.id || !(await Bun.file(request).exists())) return false;
	const { brainId } = await repository.getIdentity();
	const authorized = async () => !stopped() && (await Bun.file(request).text().catch(()=>"")).trim() === brainId;
	while (await authorized()) {
		try {
			const status = await fetch("http://127.0.0.1:8798/health",{redirect:"error",signal:AbortSignal.timeout(5000)}).catch(()=>undefined);
			if (status?.ok) {
				await stageMlx(store,brainId,current,stopped);
				if (!(await authorized())) return false;
				const [projection] = await store.query("SELECT git_commit FROM brain_active_projection_runs WHERE tenant_id='local' AND brain_id=$1",[brainId]);
				if (!projection?.git_commit || projection.git_commit !== await repository.head()) throw new Error("Waiting for current projection");
				const coverage = await refreshEmbeddingCoverage(store,{tenantId:"local",brainId,modelFingerprint:embedding.model.fingerprint!});
				if (!coverage.totalChunks || coverage.totalChunks !== coverage.coveredChunks) throw new Error("Incomplete coverage");
				const config = await Bun.file(path).json();
				if (config.providers?.embedding?.model !== current?.model.id || config.providers?.reranking || !(await authorized())) return false;
				await writeSetupConfiguration(path+".before-mlx",config);
				await writeSetupConfiguration(path,{...config,providers:{...config.providers,...mlxSettings}});
				await rename(request,request+".completed");
				return true;
			}
		} catch (error) {
			console.error("MLX migration deferred",error instanceof Error ? error.message : "unknown error");
		}
		for (let second = 0; second < 60 && !stopped(); second++) await Bun.sleep(1000);
	}
	return false;
}
