// Only disposable synthetic data. Run with bun scripts/benchmark-optimization.ts [page count].
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { BrainRepository } from "../src/brain/repository";
import { openPgliteBrainStore } from "../src/brain/store";
import { createFullOperationRegistry } from "../src/brain/operation-catalog";
import { indexBrainRepository, indexBrainRepositoryIncremental } from "../src/brain/pglite-indexer";
import { runSync } from "../src/sync";
import { defaultConfig } from "../src/config";
import { uuidv5 } from "../src/utils";
import { renderNewDocument } from "../src/archive";
import { sampleStorage } from "../src/brain/storage-maintenance";
import { ingestConversation } from "../src/brain/conversation-ingestion";
import { runOneJob } from "../src/brain/jobs";

const n = Number(process.argv[2] || 1000);
if (!Number.isSafeInteger(n) || n < 1 || n > 100000) throw Error("invalid size");
const root = await mkdtemp(join(tmpdir(), "manas-timing-"));
const archive = join(root, "archive"),
	repository = new BrainRepository(join(root, "brain"));
const store = await openPgliteBrainStore();
const owner = { scope: "admin" as const, tenantId: "local" };
let sql = 0,
	reads = 0,
	snapshots = 0;
const query = store.query.bind(store),
	read = repository.readPage.bind(repository),
	snapshot = repository.snapshot.bind(repository);
store.query = (...args) => {
	sql++;
	return query(...args);
};
repository.snapshot = (...args) => {
	snapshots++;
	return snapshot(...args);
};
repository.readPage = (...args) => {
	reads++;
	return read(...args);
};
async function measure(label: string, fn: () => Promise<unknown>) {
	sql = reads = snapshots = 0;
	const start = performance.now(),
		before = process.resourceUsage();
	await fn();
	const usage = process.resourceUsage();
	console.log(
		JSON.stringify({
			n,
			label,
			ms: +(performance.now() - start).toFixed(2),
			sql,
			reads,
			snapshots,
			maxRSS: usage.maxRSS,
			fsRead: usage.fsRead - before.fsRead,
			fsWrite: usage.fsWrite - before.fsWrite,
		}),
	);
}
const chat = (i: number) => ({
	provider: "codex" as const,
	sourceId: "item-" + i,
	sourcePath: "fixture",
	title: "Example " + i,
	fingerprint: String(i),
	redactions: 0,
	messages: [{ role: "user" as const, text: "Juniper decision " + i + " example context. ".repeat(20) }],
});
try {
	await repository.initialize();
	const git = (...args: string[]) => execFileSync("git", ["-C", repository.root, ...args]);
	git("config", "user.name", "Benchmark");
	git("config", "user.email", "bench@example.invalid");
	await mkdir(join(archive, "codex"), { recursive: true, mode: 0o700 });
	await repository.putPage("notes/start.md", "Juniper decision");
	const seed = (await repository.snapshot()).pages[0]!;
	const manifest = [];
	for (let i = 0; i < n; i++) {
		const id = uuidv5("benchmark:" + i),
			path = "notes/" + id + ".md";
		manifest.push(JSON.stringify({ ...seed, id, path }));
		await writeFile(join(repository.root, path), "Juniper decision");
		const rendered = renderNewDocument(chat(i));
		await writeFile(join(archive, "codex", rendered.id + ".md"), rendered.content, { mode: 0o600 });
	}
	await writeFile(join(repository.root, ".brain/manifest.jsonl"), manifest.join("\n") + "\n");
	git("add", "-A");
	git("commit", "-qm", "fixture");
	const config = defaultConfig({ MANAS_ARCHIVE: archive, MANAS_STATE: join(root, "state") });
	for (let i = 0; i < 4; i++)
		await measure(i ? "archive-warm" : "archive-cold", async () => {
			const result = await runSync(config, { conversations: [] });
			if (result.report.failures.length) throw Error(JSON.stringify(result.report.failures.slice(0, 1)));
		});
	await measure("full", () => indexBrainRepository(store, repository));
	for (let i = 0; i < 3; i++) await measure("unchanged", () => indexBrainRepositoryIncremental(store, repository));
	await repository.putPage("notes/changed.md", "Juniper decision new");
	await measure("incremental", () => indexBrainRepositoryIncremental(store, repository));
	const registry = createFullOperationRegistry({ store, repository });
	for (const limit of [1, 20, 100])
		for (let i = 0; i < 11; i++)
			await measure("search-" + limit, async () => {
				const out = (await registry.execute(owner, "retrieval.search", {
					query: "Juniper",
					options: { mode: "keyword", limit },
				})) as { results: unknown[] };
				if (out.results.length !== Math.min(limit, n + 1)) throw Error("unexpected result count " + out.results.length);
			});
	await measure("idle-100", async () => {
		for (let i = 0; i < 100; i++) await runOneJob(store, "benchmark", {});
	});
	console.log(JSON.stringify({ databaseBytes: (await sampleStorage(store)).databaseBytes }));
	if (n <= 1000) {
		const chats = Array.from({ length: 23 }, (_, i) => chat(n + i));
		await measure("bulk-23", async () => {
			const mod = await import("../src/brain/conversation-ingestion");
			if ("ingestConversationBatch" in mod) {
				for (let i = 0; i < 23; i += 10) {
					const results = await mod.ingestConversationBatch({ store, repository }, owner, chats.slice(i, i + 10));
					if (results.some((item: any) => item.error)) throw Error("batch failed");
				}
			} else for (const conversation of chats) await ingestConversation({ store, repository }, owner, { conversation });
		});
	}
} finally {
	await store.close();
	await rm(root, { recursive: true, force: true });
}
