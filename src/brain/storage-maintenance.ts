import type { BrainStore } from "./store";

const dailyTables = [
	"brain_chunks", "brain_chunk_embeddings", "brain_documents",
	"brain_projection_chunks", "brain_projection_documents", "brain_projection_links",
	"brain_graph_nodes", "brain_graph_edges", "brain_jobs", "brain_job_events",
] as const;

type StorageSample = { at: number; databaseBytes: number; tables: Record<string, number> };

export async function sampleStorage(store: BrainStore, at = Date.now()): Promise<StorageSample> {
	const [database] = await store.query<{ bytes: number }>("SELECT pg_database_size(current_database()) AS bytes");
	const rows = await store.query<{ name: string; bytes: number }>(`
		SELECT relname AS name, pg_total_relation_size(oid) AS bytes FROM pg_class
		WHERE relnamespace='public'::regnamespace AND relkind='r' AND starts_with(relname,'brain_')
		ORDER BY bytes DESC`);
	return { at, databaseBytes: Number(database!.bytes), tables: Object.fromEntries(rows.map(row => [row.name, Number(row.bytes)])) };
}

// Only the local service worker calls this. VACUUM needs its own top-level
// command. Yield the serialized store between tables so requests can run.
export async function maintainStorage(store: BrainStore, now = Date.now(), stopping = () => false) {
	const key = "local_storage_maintenance";
	const [last] = await store.query<{value: StorageSample}>("SELECT value FROM brain_operational_state WHERE key=$1", [key]);
	if (last && now - last.value.at < 86_400_000) return;
	for (const table of dailyTables) {
		if (stopping()) return;
		await store.exec(`VACUUM (ANALYZE) ${table}`);
	}
	const sample = await sampleStorage(store, now);
	const growth = Object.entries(sample.tables).map(([name, bytes]) => ({
		name, bytes, delta: bytes - (last?.value.tables[name] ?? bytes),
	})).sort((a,b) => b.delta - a.delta);
	await store.query(`INSERT INTO brain_operational_state (key, value) VALUES ($1, $2::jsonb)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value, updated_at=now()`, [key, JSON.stringify(sample)]);
	console.info("Manas database storage", JSON.stringify({ databaseBytes: sample.databaseBytes, largest: Object.entries(sample.tables).slice(0, 8), growth: growth.filter(row => row.delta !== 0) }));
	for (const row of growth) {
		if (row.delta >= 512 * 1024 * 1024) console.warn("Manas rapid table growth", row);
	}
	return sample;
}

export type LogCleanup = {
	at: number;
	kind: "automatic" | "manual";
	beforeBytes: number;
	afterBytes: number;
	switches: number;
};

const logHistoryKey = "local_wal_cleanup_history";
function validRun(run: LogCleanup) {
	return run && (run.kind === "manual" || run.kind === "automatic") &&
		[run.at, run.beforeBytes, run.afterBytes, run.switches].every(n => Number.isSafeInteger(n) && n >= 0) &&
		run.at > 0 && run.at <= 8.64e15;
}

export async function logCleanupHistory(store: BrainStore): Promise<LogCleanup[]> {
	const [row] = await store.query<{value: LogCleanup[]}>("SELECT value FROM brain_operational_state WHERE key=$1", [logHistoryKey]);
	if (!Array.isArray(row?.value)) return [];
	return row.value.filter(validRun).slice(0, 12).map(({at,kind,beforeBytes,afterBytes,switches}) =>
		({at,kind,beforeBytes,afterBytes,switches}));
}

// A pass can finish without freeing a segment. Keep that outcome distinct
// from a routine inventory check and never report growth as negative savings.
export async function recordLogCleanup(store: BrainStore, run: LogCleanup) {
	if (!validRun(run)) throw new Error("Invalid log cleanup receipt");
	await store.transaction(async tx => {
		const history = await logCleanupHistory(tx);
		const runs = [run, ...history.filter(item => item.at !== run.at)].sort((a,b) => b.at - a.at).slice(0,12);
		await tx.query(`INSERT INTO brain_operational_state (key,value) VALUES ($1,$2::jsonb)
			ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=now()`, [logHistoryKey,JSON.stringify(runs)]);
	});
}
