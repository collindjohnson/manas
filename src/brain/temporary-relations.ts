import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrainStore } from "./store";

// PostgreSQL 18 normally removes abandoned temporary relations in postmaster
// startup (src/backend/storage/file/fd.c). Embedded PGlite can retain them.
// Only handle its backend 0, the current database and the default tablespace.
const prefix = ".manas-pending-";
const pattern = /^t0_([1-9][0-9]{0,9})(?:_(?:fsm|vm))?(?:\.[1-9][0-9]{0,8})?$/;
type File = { name: string; original: string; staged: string; identity: string; bytes: number; pending: boolean };
type Catalog = { db: number; system: string; safe: boolean; nodes: string[] };

async function catalog(store: BrainStore) {
	const [row] = await store.query<Catalog>(`
  SELECT d.oid::int AS db, (SELECT system_identifier::text FROM pg_control_system()) AS system,
    current_setting('server_version_num')::int BETWEEN 180000 AND 189999
    AND current_setting('block_size')='8192' AND d.dattablespace=1663
    AND NOT pg_is_in_recovery() AND NOT EXISTS (SELECT 1 FROM pg_prepared_xacts)
    AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND backend_type='client backend')
    AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relpersistence='t') AS safe,
    ARRAY(SELECT relfilenode::text FROM pg_class UNION SELECT pg_relation_filenode(oid)::text FROM pg_class) AS nodes
  FROM pg_database d WHERE d.datname=current_database()`);
	return row;
}

async function exists(path: string) {
	try {
		await lstat(path);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
}

async function fingerprint(path: string) {
	const info = await lstat(path, { bigint: true });
	if (!info.isFile() || info.nlink !== 1n || info.size < 8192n || info.size % 8192n !== 0n) return;
	if (process.getuid && info.uid !== BigInt(process.getuid())) return;
	return { identity: [info.dev, info.ino, info.size, info.mtimeNs].join("/"), bytes: Number(info.blocks) * 512 };
}

async function postgresPage(path: string) {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const header = Buffer.alloc(24);
		const { bytesRead } = await handle.read(header, 0, 24, 0);
		// Check the standard page size/layout tag and the lower, upper and
		// special-space boundaries. The header alone never establishes ownership.
		return (
			bytesRead === 24 &&
			header.readUInt16LE(18) === 0x2004 &&
			header.readUInt16LE(12) >= 24 &&
			header.readUInt16LE(12) <= header.readUInt16LE(14) &&
			header.readUInt16LE(14) <= header.readUInt16LE(16) &&
			header.readUInt16LE(16) <= 8192
		);
	} finally {
		await handle.close();
	}
}

async function inventory(root: string, state: Catalog) {
	const dir = join(root, "base", String(state.db));
	if ((await realpath(dir)) !== dir) return [];
	const protectedNodes = new Set(state.nodes);
	const files: File[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const pending = entry.name.startsWith(prefix);
		const name = pending ? entry.name.slice(prefix.length) : entry.name;
		const match = pattern.exec(name);
		if (!match || Number(match[1]) > 0xffffffff || protectedNodes.has(match[1]!)) continue;
		const original = join(dir, name),
			staged = join(dir, prefix + name);
		if (await exists(pending ? original : staged)) continue;
		const path = pending ? staged : original;
		const info = await fingerprint(path);
		if (info && (await postgresPage(path))) files.push({ name, original, staged, pending, ...info });
	}
	return files;
}

async function same(path: string, file: File) {
	return (
		(await realpath(dirname(path))) === dirname(path) &&
		(await fingerprint(path))?.identity === file.identity &&
		(await postgresPage(path))
	);
}

// Called inside the permanent Manas store ownership lock before any clients,
// workers or projection operations can use the connection. Never run on a timer.
export async function recoverTemporaryRelations(
	directory: string,
	store: BrainStore,
	reconnect: () => Promise<BrainStore>,
) {
	const root = await realpath(directory);
	let before: Catalog | undefined, files: File[];
	try {
		before = await catalog(store);
		if (!before?.safe) return store;
		files = await inventory(root, before);
	} catch {
		console.warn("Manas skipped temporary file cleanup because the inventory could not be verified.");
		return store;
	}
	if (!files.length) return store;
	await store.close();
	const staged: File[] = [];
	let reopened: BrainStore | undefined;
	try {
		if (!(await exists(join(root, "postmaster.pid")))) {
			for (const file of files) {
				if (await exists(file.pending ? file.original : file.staged)) continue;
				if (!(await same(file.pending ? file.staged : file.original, file))) continue;
				if (!file.pending) await rename(file.original, file.staged);
				staged.push(file);
			}
		}
		reopened = await reconnect();
		const after = await catalog(reopened);
		if (
			!after?.safe ||
			before.system !== after.system ||
			before.db !== after.db ||
			staged.some((f) => after.nodes.includes(pattern.exec(f.name)![1]!))
		)
			throw Error("Temporary file verification failed");
	} catch {
		await reopened?.close();
		if (!(await exists(join(root, "postmaster.pid")))) {
			for (const file of staged) {
				if (!(await exists(file.original)) && (await same(file.staged, file))) await rename(file.staged, file.original);
			}
		}
		console.warn("Manas deferred temporary file cleanup after a failed startup check.");
		return reconnect();
	}

	let removed = 0,
		reclaimedBytes = 0;
	for (const file of staged) {
		try {
			if ((await exists(file.original)) || !(await same(file.staged, file))) continue;
			await unlink(file.staged);
			removed++;
			reclaimedBytes += file.bytes;
		} catch {
			console.warn("Manas retained a staged temporary file for the next startup.");
		}
	}
	if (removed) {
		const receipt = { at: Date.now(), removed, reclaimedBytes };
		console.info("Manas temporary file cleanup", JSON.stringify(receipt));
		await reopened
			.query(
				`INSERT INTO brain_operational_state (key,value) VALUES ('local_temp_cleanup',$1::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=now()`,
				[JSON.stringify(receipt)],
			)
			.catch(() => console.warn("Manas could not record the temporary file cleanup."));
	}
	return reopened;
}
