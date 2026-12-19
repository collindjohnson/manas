// Compare in separate processes so the peak resident size belongs to this workload.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { searchArchiveEmbeddings } from "../src/brain/archive-embeddings";
import { serializeVector } from "../src/brain/vector";

const n = Number(process.argv[2] ?? 10000);
if (!Number.isSafeInteger(n) || n < 1 || n > 100000) throw Error("invalid size");
const db = new Database(":memory:");
const dimensions = 1536;
const vector = [1, ...Array(dimensions - 1).fill(0)];
try {
	db.exec(`
 CREATE TABLE documents(manas_id TEXT PRIMARY KEY,relative_path TEXT,title TEXT,provider TEXT,project TEXT,repository TEXT,workspace TEXT,created_at TEXT,updated_at TEXT);
 CREATE TABLE chunks(id TEXT PRIMARY KEY,document_id TEXT,role TEXT,text TEXT);
 CREATE TABLE local_chunk_embeddings(chunk_id TEXT PRIMARY KEY,model_fingerprint TEXT,dimensions INTEGER,embedding BLOB);
 INSERT INTO documents(manas_id,relative_path,title,provider) VALUES('sample','sample.md','Benchmark','codex');
 `);
	const chunk = db.prepare("INSERT INTO chunks VALUES(?,'sample','user',?)");
	const embed = db.prepare("INSERT INTO local_chunk_embeddings VALUES(?,'fixed:1536',1536,?)");
	const blob = serializeVector(Float32Array.from(vector));
	db.transaction(() => {
		for (let i = 0; i < n; i++) {
			chunk.run(String(i), "Juniper decision " + i + " normal context".repeat(90));
			embed.run(String(i), blob);
		}
	})();
	Bun.gc(true);
	const start = performance.now(),
		initial = process.memoryUsage().rss;
	const result = await searchArchiveEmbeddings(
		db,
		{ model: { id: "fixed", dimensions }, embed: async () => [vector] },
		"Juniper",
		128,
		{},
	);
	console.log(
		JSON.stringify({
			n,
			ms: performance.now() - start,
			initial,
			maxRSS: process.resourceUsage().maxRSS,
			hits: result.length,
			digest: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
		}),
	);
} finally {
	db.close();
}
