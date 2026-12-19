import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPgliteBrainStore } from "../src/brain/store";
import { logCleanupHistory, recordLogCleanup } from "../src/brain/storage-maintenance";
import { WalMaintenance } from "../src/brain/wal-maintenance";
import { createStorageReader } from "../src/owner-ui/storage";

test("storage groups distinct locations, ignores foreign backups and links, and retains cleanup across restarts", async () => {
	const root = await mkdtemp(join(tmpdir(), "manas-storage-dashboard-"));
	const roots = {
		repositoryRoot: join(root, "brain"),
		storePath: join(root, "state", "runtime"),
		stateRoot: join(root, "state"),
		brainId: "demo",
		repositoryId: "example",
	};
	let store = await openPgliteBrainStore(roots.storePath);
	try {
		const read = createStorageReader(store, roots);
		await mkdir(roots.repositoryRoot);
		await writeFile(join(roots.repositoryRoot, "note.md"), "test");
		await writeFile(join(roots.stateRoot, "brain.sqlite"), "sqlite");
		for (const [folder, brainId] of [
			["backup-matching", "demo"],
			["backup-unrelated", "foreign"],
		] as const) {
			await mkdir(join(root, folder));
			await writeFile(
				join(root, folder, "manifest.json"),
				JSON.stringify({ brainId, repositoryId: "example", version: 1, commit: "a".repeat(40), entries: [] }),
			);
		}
		await symlink(join(root, "backup-matching"), join(root, "backup-link"));
		await symlink(join(root, "backup-unrelated"), join(roots.stateRoot, "chat-connectors"));
		const initial = read();
		expect(read()).toBe(initial);
		const first = await initial;
		// du -sk includes directory allocation (nonzero on ext4) and rounds to KiB.
		const matching = join(root, "backup-matching");
		const blocks = (await stat(matching)).blocks + (await stat(join(matching, "manifest.json"))).blocks;
		expect(first.sizes.backups).toBe(Math.ceil(blocks / 2) * 1024);
		expect(first.sizes.connectors).toBeUndefined();
		expect(first.sizes.archive).toBeGreaterThan(0);
		expect(first.sizes.database).toBeGreaterThanOrEqual(first.wal.bytes);
		expect(first.totalBytes).toBe(Object.values(first.sizes).reduce((a, b) => a + b, 0));
		expect(first.temporaryBytes).toBe(0);
		expect(first.temporaryCleanup).toBeNull();
		const receipt = { at: 1700000000000, removed: 18, reclaimedBytes: 2668290048 };
		await store.query("INSERT INTO brain_operational_state (key,value) VALUES ('local_temp_cleanup',$1::jsonb)", [
			JSON.stringify({ ...receipt, path: root }),
		]);
		expect(first.wal.history).toEqual([]);
		expect(first.wal.checkedAt).toBeUndefined();
		expect(first.vacuumAt).toBeNull();
		expect(JSON.stringify(first)).not.toContain(root);
		const run = {
			kind: "manual" as const,
			at: 1700000000000,
			beforeBytes: 1024 * 1024 ** 2,
			afterBytes: 80 * 1024 ** 2,
			switches: 59,
		};
		await recordLogCleanup(store, run);
		await recordLogCleanup(store, run);
		await store.close();
		store = await openPgliteBrainStore(roots.storePath);
		const again = createStorageReader(store, roots);
		const worker = new WalMaintenance(0);
		await worker.check(store, () => false, 60000);
		const next = await again();
		expect(next.temporaryCleanup).toEqual(receipt);
		expect(next.wal.checkedAt).toBe(60000);
		expect(next.wal.history).toEqual([{ ...run, reclaimedBytes: 944 * 1024 ** 2 }]);
		await recordLogCleanup(store, { ...run, kind: "automatic", at: run.at + 1, afterBytes: run.beforeBytes + 1 });
		expect((await again()).wal.history[0]).toMatchObject({ kind: "automatic", reclaimedBytes: 0 });
		for (let i = 2; i <= 15; i++) await recordLogCleanup(store, { ...run, at: run.at + i });
		const history = await logCleanupHistory(store);
		expect(history).toHaveLength(12);
		expect(history[0]?.at).toBe(run.at + 15);
		await expect(recordLogCleanup(store, { ...run, afterBytes: -1 })).rejects.toThrow();
	} finally {
		await store.close();
		await rm(root, { recursive: true, force: true });
	}
}, 20000);
