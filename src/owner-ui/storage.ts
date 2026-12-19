import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { logCleanupHistory, sampleStorage } from "../brain/storage-maintenance";
import type { BrainStore } from "../brain/store";
import { walStatus } from "../brain/wal-maintenance";

const execute = promisify(execFile);
type Roots = { storePath?: string; repositoryRoot: string; stateRoot: string; brainId: string; repositoryId: string };
type Category = "database" | "library" | "backups" | "migrations" | "archive" | "connectors";
type Location = { path: string; category: Category };

function contains(parent: string, child: string) {
	const path = relative(parent, child);
	return path !== ".." && !path.startsWith(".." + sep);
}

// Measure only directories selected by the local runtime. Use allocated blocks
// and do not follow symlinks into a different store, backup or user folder.
async function allocated(path: string) {
	const { stdout } = await execute("/usr/bin/du", ["-sk", path], { timeout: 10000, maxBuffer: 65536 });
	const kib = Number(stdout.match(/^(\d+)\s/)?.[1]);
	if (!Number.isSafeInteger(kib)) throw Error("Storage measurement unavailable");
	return kib * 1024;
}

async function temporaryBytes(storePath: string) {
	const base = join(storePath, "base");
	let bytes = 0;
	for (const db of await readdir(base, { withFileTypes: true })) {
		if (!db.isDirectory() || !/^\d+$/.test(db.name)) continue;
		const path = join(base, db.name);
		for (const name of await readdir(path)) {
			if (!/^(?:\.manas-pending-)?t\d+_\d+(?:_(?:vm|fsm|init))?(?:\.\d+)?$/.test(name)) continue;
			const file = await lstat(join(path, name)).catch((e: NodeJS.ErrnoException) => {
				if (e.code !== "ENOENT") throw e;
			});
			if (file?.isFile()) bytes += file.blocks * 512;
		}
	}
	return bytes;
}

async function matchingBackup(path: string, roots: Roots) {
	const manifest = join(path, "manifest.json");
	const info = await lstat(manifest).catch(() => undefined);
	if (!info?.isFile() || info.size > 8 * 1024 * 1024) return false;
	try {
		const data = JSON.parse(await readFile(manifest, "utf8"));
		return (
			data.version === 1 &&
			data.brainId === roots.brainId &&
			data.repositoryId === roots.repositoryId &&
			Array.isArray(data.entries) &&
			typeof data.commit === "string"
		);
	} catch {
		return false;
	}
}

async function inventory(roots: Roots) {
	const locations: Location[] = [];
	let partial = false;
	const add = (path: string, category: Category) => {
		if (locations.some((x) => contains(path, x.path) || contains(x.path, path))) return;
		locations.push({ path, category });
	};
	const repo = await realpath(roots.repositoryRoot);
	const runtime = roots.storePath && (await realpath(roots.storePath));
	if (runtime) add(runtime, "database");
	else partial = true;
	add(repo, "library");
	const state = await realpath(roots.stateRoot).catch(() => undefined);
	if (state) {
		for (const item of await readdir(state, { withFileTypes: true }).catch(() => {
			partial = true;
			return [];
		})) {
			const path = join(state, item.name);
			if (item.isDirectory() && ["archive-migrations", "identifier-migrations"].includes(item.name))
				add(path, "migrations");
			if (item.isDirectory() && item.name === "chat-connectors") add(path, "connectors");
			if (
				(item.isFile() && /^brain\.sqlite(?:$|-wal$|-shm$|\.backup-|\.before-)/.test(item.name)) ||
				(item.isDirectory() && item.name === "brain-pglite")
			)
				add(path, "archive");
		}
	}
	const parent = dirname(repo);
	const siblings = await readdir(parent, { withFileTypes: true }).catch(() => {
		partial = true;
		return [];
	});
	for (const entry of siblings) {
		if (!entry.isDirectory() || !entry.name.startsWith("backup-")) continue;
		const path = join(parent, entry.name);
		if (await matchingBackup(path, roots)) add(path, "backups");
	}

	const sizes: Partial<Record<Category, number>> = {};
	// Keep the number of concurrent disk walks bounded.
	for (let i = 0; i < locations.length; i += 3) {
		await Promise.all(
			locations.slice(i, i + 3).map(async ({ path, category }) => {
				try {
					const bytes = await allocated(path);
					sizes[category] = (sizes[category] ?? 0) + bytes;
				} catch {
					partial = true;
				}
			}),
		);
	}
	const temp = runtime ? await temporaryBytes(runtime).catch(() => null) : null;
	return { sizes, partial, temporaryBytes: temp };
}

export async function storageDashboard(store: BrainStore, roots: Roots) {
	const [disk, db, logs, history, maintenance, cleanup] = await Promise.all([
		inventory(roots),
		sampleStorage(store),
		store.query<{ bytes: number }>(
			"SELECT coalesce(sum(size),0)::float8 AS bytes FROM pg_ls_waldir() WHERE name ~ '^[0-9A-F]{24}$'",
		),
		logCleanupHistory(store),
		store.query<{ at: string }>(
			"SELECT value->>'at' AS at FROM brain_operational_state WHERE key='local_storage_maintenance'",
		),
		store.query<{ value: { at: number; removed: number; reclaimedBytes: number } }>(
			"SELECT value FROM brain_operational_state WHERE key='local_temp_cleanup'",
		),
	]);
	const receipt = cleanup[0]?.value;
	const temporaryCleanup =
		receipt &&
		Number.isSafeInteger(receipt.at) && receipt.at > 0 && receipt.at <= 8640000000000000 &&
		Number.isSafeInteger(receipt.removed) && receipt.removed > 0 &&
		Number.isSafeInteger(receipt.reclaimedBytes) && receipt.reclaimedBytes >= 0
			? { at: receipt.at, removed: receipt.removed, reclaimedBytes: receipt.reclaimedBytes }
			: null;
	const checked = walStatus(store);
	const groups = { vectors: 0, content: 0, projection: 0, jobs: 0, other: 0 };
	for (const [name, bytes] of Object.entries(db.tables)) {
		if (name === "brain_chunk_embeddings") groups.vectors += bytes;
		else if (["brain_chunks", "brain_documents"].includes(name)) groups.content += bytes;
		else if (name.startsWith("brain_projection_") || name.startsWith("brain_graph_")) groups.projection += bytes;
		else if (name.startsWith("brain_job")) groups.jobs += bytes;
		else groups.other += bytes;
	}
	const vacuum = Number(maintenance[0]?.at);
	return {
		...disk,
		temporaryCleanup,
		measuredAt: Date.now(),
		totalBytes: Object.values(disk.sizes).reduce((n, size) => n + size, 0),
		tables: groups,
		vacuumAt: Number.isFinite(vacuum) && vacuum > 0 ? vacuum : null,
		wal: {
			...checked,
			bytes: Number(logs[0]!.bytes),
			history: history.map((run) => ({ ...run, reclaimedBytes: Math.max(0, run.beforeBytes - run.afterBytes) })),
		},
	};
}

// A browser refresh should not trigger overlapping directory walks.
export function createStorageReader(store: BrainStore, roots: Roots) {
	let reading: Promise<Awaited<ReturnType<typeof storageDashboard>>> | undefined;
	return () =>
		(reading ??= storageDashboard(store, roots).finally(() => {
			reading = undefined;
		}));
}
