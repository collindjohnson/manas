import { expect, test } from "bun:test";
import { link, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPgliteBrainStore, type BrainStore } from "../src/brain/store";
import { recoverTemporaryRelations } from "../src/brain/temporary-relations";

const page = Buffer.alloc(8192);
page.writeUInt16LE(24, 12);
page.writeUInt16LE(8192, 14);
page.writeUInt16LE(8192, 16);
page.writeUInt16LE(0x2004, 18);

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "manas-temp-relations-"));
	const store = await openPgliteBrainStore(root);
	const [row] = await store.query<{
		db: string;
		node: string;
	}>(`SELECT d.oid::text db, c.relfilenode::text node FROM pg_database d, pg_class c
		WHERE d.datname=current_database() AND c.oid='brain_chunks'::regclass`);
	const dir = join(root, "base", row!.db);
	return { root, dir, store, node: row!.node };
}
async function receipt(store: BrainStore) {
	return (
		await store.query<{ value: { at: number; removed: number; reclaimedBytes: number } }>(
			"SELECT value FROM brain_operational_state WHERE key='local_temp_cleanup'",
		)
	)[0]?.value;
}

test("startup removes only verified orphans and resumes interrupted staging under exclusive ownership", async () => {
	const data = await fixture();
	const { root, dir, node } = data;
	let store = data.store;
	try {
		await store.close();
		const candidates = ["t0_4000000001", "t0_4000000001_fsm.1", ".manas-pending-t0_4000000002"];
		const retained = [
			"t0_" + node,
			"t1_4000000003",
			"4000000004",
			"t0_4000000005.extra",
			"t0_4294967296",
			"t0_4000000006",
			".manas-pending-t0_4000000006",
		];
		for (const name of [...candidates, ...retained]) await writeFile(join(dir, name), page);
		const other = join(root, "base", "4000000008");
		await mkdir(other);
		await writeFile(join(other, candidates[0]!), page);
		await symlink(join(other, candidates[0]!), join(dir, "t0_4000000009"));
		await link(join(dir, "4000000004"), join(dir, "t0_4000000010"));
		await writeFile(join(dir, "t0_4000000011"), Buffer.alloc(8192));
		await writeFile(join(dir, "t0_4000000012"), page.subarray(0, 24));
		const allocated = await Promise.all(candidates.map(async (name) => (await stat(join(dir, name))).blocks * 512));
		store = await openPgliteBrainStore(root);
		expect(await receipt(store)).toBeUndefined();
		expect(await readdir(dir)).toEqual(expect.arrayContaining(candidates));
		await store.close();
		store = await openPgliteBrainStore(root, { cleanTemporaryRelations: true });
		const saved = await receipt(store);
		expect(saved).toMatchObject({ removed: 3, reclaimedBytes: allocated.reduce((a, b) => a + b, 0) });
		const names = await readdir(dir);
		for (const name of candidates) expect(names).not.toContain(name);
		expect(names).toEqual(
			expect.arrayContaining([...retained, "t0_4000000009", "t0_4000000010", "t0_4000000011", "t0_4000000012"]),
		);
		expect(await readFile(join(other, candidates[0]!))).toEqual(page);
		await expect(openPgliteBrainStore(root, { cleanTemporaryRelations: true })).rejects.toThrow("already owned");
		await store.close();
		store = await openPgliteBrainStore(root, { cleanTemporaryRelations: true });
		expect(await receipt(store)).toEqual(saved);
	} finally {
		await store.close();
		await rm(root, { recursive: true, force: true });
	}
}, 30000);

test("a live temporary table blocks cleanup, and a failed reopen restores staged bytes", async () => {
	const data = await fixture();
	let store = data.store;
	const { root, dir } = data;
	try {
		const path = join(dir, "t0_4000000001");
		await writeFile(path, page);
		await store.query("CREATE TEMP TABLE active_work (id int)");
		const unexpected = async () => {
			throw Error("Unexpected reopen");
		};
		expect(await recoverTemporaryRelations(root, store, unexpected)).toBe(store);
		expect(await readFile(path)).toEqual(page);
		await store.query("DROP TABLE active_work");
		let attempts = 0;
		store = await recoverTemporaryRelations(root, store, async () => {
			if (++attempts === 1) throw Error("Simulated startup failure");
			return openPgliteBrainStore(root);
		});
		expect(attempts).toBe(2);
		expect(await readFile(path)).toEqual(page);
		expect(await receipt(store)).toBeUndefined();
	} finally {
		await store.close();
		await rm(root, { recursive: true, force: true });
	}
}, 30000);
