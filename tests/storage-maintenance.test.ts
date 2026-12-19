import { expect, test } from "bun:test";
import { openPgliteBrainStore } from "../src/brain/store";
import { maintainStorage } from "../src/brain/storage-maintenance";

test("ordinary maintenance reports relation sizes, survives restarts and retries interrupted runs", async () => {
	const store = await openPgliteBrainStore();
	try {
		const now = Date.now();
		const first = await maintainStorage(store, now);
		expect(first!.databaseBytes).toBeGreaterThan(0);
		expect(first!.tables.brain_chunks).toBeGreaterThan(0);
		expect(await maintainStorage(store, now+86_399_999)).toBeUndefined();
		expect(await maintainStorage(store, now+86_400_000, () => true)).toBeUndefined();
		expect((await maintainStorage(store, now+86_400_000))!.at).toBe(now+86_400_000);
	} finally { await store.close(); }
}, 15000);
