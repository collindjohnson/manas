// Offline operator tool. Never opens an active service store. The live apply
// path requires a tested copy of the same source and a matching Git revision.
import { join, resolve, relative } from "node:path";
import { lstat, realpath, readFile, statfs } from "node:fs/promises";
import { createHash } from "node:crypto";
import { BrainRepository } from "../src/brain/repository";
import { openPgliteBrainStore, type BrainStore } from "../src/brain/store";
import { clearDuplicateVectors, vectorInventory, type VectorScope } from "../src/brain/vector-maintenance";
import { verifyRuntimeBackup } from "../src/runtime-backup";
import { sampleStorage } from "../src/brain/storage-maintenance";

async function evidence(store: BrainStore, scope: VectorScope) {
	const params = [scope.tenantId, scope.brainId];
	const models = await store.query<{ model_fingerprint: string; dimensions: number; n: number }>(
		"SELECT model_fingerprint,dimensions,count(*)::int n FROM brain_chunk_embeddings WHERE tenant_id=$1 AND brain_id=$2 GROUP BY 1,2 ORDER BY 1,2",
		params,
	);
	const hash = createHash("sha256");
	const examples = [];
	for (const model of models) {
		const values = [...params, model.model_fingerprint, model.dimensions];
		let cursor = "";
		for (;;) {
			const rows: { id: string; digest: string }[] = await store.query(
				"SELECT chunk_id id,md5(vector_send(embedding)) digest FROM brain_chunk_embeddings WHERE tenant_id=$1 AND brain_id=$2 AND model_fingerprint=$3 AND dimensions=$4 AND chunk_id > $5 ORDER BY chunk_id LIMIT 4096",
				[...values, cursor],
			);
			for (const row of rows) hash.update(JSON.stringify([model.model_fingerprint, row.id, row.digest]));
			if (rows.length < 4096) break;
			cursor = rows[rows.length - 1]!.id;
		}
		// Exercise exact cosine search with a vector already held locally.
		examples.push(
			await store.query(
				`WITH query AS MATERIALIZED (
   SELECT embedding FROM brain_chunk_embeddings WHERE tenant_id=$1 AND brain_id=$2 AND model_fingerprint=$3 AND dimensions=$4 ORDER BY chunk_id LIMIT 1
  ) SELECT e.chunk_id FROM brain_chunk_embeddings e CROSS JOIN query q WHERE tenant_id=$1 AND brain_id=$2 AND model_fingerprint=$3 AND dimensions=$4 ORDER BY e.embedding <=> q.embedding,e.chunk_id LIMIT 10`,
				values,
			),
		);
	}
	const state = await store.query(
		"SELECT key,value FROM brain_operational_state WHERE key IN ('active_embedding_model','embedding_replacement') ORDER BY key",
	);
	hash.update(JSON.stringify([state, examples, models]));
	return { counts: models.map((m) => [m.dimensions, m.n]), digest: hash.digest("hex") };
}

async function operate(path: string, scope: VectorScope, apply: boolean, expected?: string) {
	const store = await openPgliteBrainStore(path);
	try {
		const before = await vectorInventory(store, scope);
		if (apply && before.matches) {
			const disk = await statfs(path);
			const available = disk.bavail * disk.bsize;
			if (available < Math.max(2 ** 30, 3 * (await sampleStorage(store)).databaseBytes))
				throw Error("Insufficient room for compaction.");
		}
		const identity = await evidence(store, scope);
		const bytes = (await sampleStorage(store)).tables.brain_chunks;
		console.log(JSON.stringify({ before, identity, bytes }));
		if (expected && identity.digest !== expected)
			throw Error("Per-model vectors, search results or model state differ from the tested backup.");
		if (!apply) return identity;
		if (before.conflicts || before.missing) throw Error("Review missing or conflicting vectors before maintenance.");
		if (!before.matches) return identity;
		const cleared = await clearDuplicateVectors(store, scope, {
			batchSize: 2048,
			afterBatch: async (n) => {
				if (n % 16384 === 0) console.log("Cleared", n);
			},
		});
		const after = await vectorInventory(store, scope);
		if (after.matches || cleared !== before.matches || (await clearDuplicateVectors(store, scope)))
			throw Error("Duplicate count did not reconcile.");
		// Compaction is offline. Ordinary vacuum leaves the newly freed pages allocated.
		await store.exec("VACUUM (FULL, ANALYZE) brain_chunks");
		await store.exec("CHECKPOINT");
		if ((await evidence(store, scope)).digest !== identity.digest) throw Error("Vector verification failed.");
		console.log(JSON.stringify({ cleared, after, bytes: (await sampleStorage(store)).tables.brain_chunks }));
		return identity;
	} finally {
		await store.close();
	}
}

const [mode, backupArg, copyArg, receiptArg, targetArg] = process.argv.slice(2);
if (!backupArg || !copyArg || !["trial", "compare", "apply"].includes(mode!))
	throw Error("Use trial|compare|apply BACKUP COPY_STORE [RESTORED_INSTALLATION] [ORIGINAL_STORE]");
const backup = await realpath(backupArg),
	copy = await realpath(copyArg);
if (!(await lstat(join(copy, "PG_VERSION"))).isFile()) throw Error("Expected an existing offline store.");
const manifest = await verifyRuntimeBackup(backup);
const original = await realpath(manifest.sourceStore);
if ([backup, original, manifest.sourceRepository].some((root) => !relative(root, copy).startsWith("..")))
	throw Error("Use a separate copy outside the sources and backup.");
const scope = { tenantId: "local", brainId: manifest.brainId };
const trial = await operate(copy, scope, mode === "trial");
if (mode !== "trial") {
	if (!receiptArg) throw Error("Provide a verified restored installation.");
	const restored = await realpath(receiptArg);
	const receipt = JSON.parse(await readFile(join(restored, "restore-receipt.json"), "utf8"));
	if (
		receipt.brainId !== scope.brainId ||
		receipt.repositoryId !== manifest.repositoryId ||
		receipt.commit !== manifest.commit ||
		receipt.backupId !== manifest.id ||
		resolve(receipt.storePath) !== join(restored, "operational") ||
		restored === backup
	)
		throw Error("Invalid restore receipt");
	if ((await realpath(receipt.storePath)) === original || (await realpath(receipt.storePath)) === copy)
		throw Error("Separate restore required.");
	await operate(receipt.storePath, scope, false, trial.digest);
	if (mode === "apply") {
		if (!targetArg || (await realpath(targetArg)) !== original) throw Error("Explicit original store required.");

		// An operator can finish the expensive copy checks while the service
		// remains available, then stop it before releasing this interlock.
		if (process.env.MANAS_MAINTENANCE_INTERLOCK === "stdin") {
			console.log("READY_TO_PAUSE");
			if ((await Bun.stdin.text()).trim() !== "offline") throw Error("Offline operation cancelled.");
		}
		const repo = new BrainRepository(manifest.sourceRepository);
		await repo.withConsistentSnapshot(async (snapshot) => {
			if (
				snapshot.commit !== manifest.commit ||
				snapshot.brainId !== scope.brainId ||
				snapshot.repositoryId !== manifest.repositoryId
			)
				throw Error("Source changed, make a fresh backup.");
			const checked = await openPgliteBrainStore(copy);
			try {
				if ((await vectorInventory(checked, scope)).legacy) throw Error("Complete the trial before applying.");
			} finally {
				await checked.close();
			}
			await operate(original, scope, true, trial.digest);
		});
	}
}
