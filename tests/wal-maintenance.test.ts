import { expect, test } from "bun:test";
import { openPgliteBrainStore, type BrainStore } from "../src/brain/store";
import { WalMaintenance } from "../src/brain/wal-maintenance";

const hour = 3_600_000;
const minute = 60_000;
const segment = 16 * 1024 * 1024;
const idle = () => false;

// Use an inventory double for large-volume cases so each unit test does not
// need to create hundreds of MiB of transaction logs on the test host.
function fixture(segments = 32) {
	const state = {
		segments,
		eligible: true,
		position: 1n,
		future: segments - 1,
		switches: 0,
		checkpoints: 0,
		samples: 0,
		release: true,
	};
	const store = {
		async query(sql: string) {
			if (sql === "SELECT pg_switch_wal()") {
				state.switches++;
				state.position += BigInt(segment);
				if (state.release) {
					state.segments--;
					state.future--;
				}
				return [];
			}
			expect(sql).toContain("pg_ls_waldir()");
			state.samples++;
			return [{ ...state, position: String(state.position) }];
		},
		async exec(sql: string) {
			expect(sql).toBe("CHECKPOINT");
			state.checkpoints++;
		},
	} as unknown as BrainStore;
	const worker = new WalMaintenance(0);
	const pass = (i: number, busy = idle) => worker.check(store, busy, minute + i * hour);
	return { store, state, worker, pass };
}

test("waits for two high hourly samples, bounds each pass, and stops at the reserve", async () => {
	const { state, pass, worker, store } = fixture();
	await worker.check(store, idle, minute - 1);
	await pass(0, () => true);
	expect(state.samples).toBe(0);
	await pass(0);
	await worker.check(store, idle, minute + hour - 1);
	expect(state.samples).toBe(1);
	expect(state.checkpoints).toBe(0);
	expect(await pass(1)).toEqual({ beforeBytes: 32 * segment, afterBytes: 24 * segment, switches: 8 });
	await pass(2);
	await pass(3);
	expect(await pass(4)).toBeUndefined();
	expect(state.switches).toBe(24);
	expect(state.segments).toBe(8);
});

test("small logs, active writes, retention restrictions and restarts defer cleanup", async () => {
	const { state, pass, store } = fixture(31);
	await pass(0);
	await pass(1);
	state.segments = 40;
	await pass(2);
	state.position += BigInt(segment);
	await pass(3);
	state.eligible = false;
	await pass(4);
	state.eligible = true;
	await pass(5);
	await new WalMaintenance(0).check(store, idle, minute + 6 * hour);
	expect(state.checkpoints).toBe(0);
	expect(state.switches).toBe(0);
});

test("new work interrupts between segments and pending reductions resume after another quiet hour", async () => {
	const { state, pass } = fixture();
	await pass(0);
	await pass(1, () => state.switches >= 2);
	expect(state.switches).toBe(2);
	await pass(2);
	expect(state.switches).toBe(10);
});

test("does not keep forcing switches when PostgreSQL retains logs or has no spare segments", async () => {
	const { state, pass } = fixture();
	await pass(0);
	state.future = 0;
	await pass(1);
	expect(state.switches).toBe(0);
	state.future = 31;
	state.release = false;
	await pass(2);
	expect(state.switches).toBe(1);
	await pass(2);
	expect(state.switches).toBe(1);
});

test("an ordinary local PGlite database can be inspected without rotating or changing settings", async () => {
	const store = await openPgliteBrainStore();
	try {
		const worker = new WalMaintenance(0);
		const settings = () =>
			store.query(
				"SELECT current_setting('min_wal_size') AS minimum, current_setting('max_wal_size') AS maximum, pg_current_wal_insert_lsn()::text AS lsn",
			);
		const before = await settings();
		await worker.check(store, idle, minute);
		await worker.check(store, idle, minute + hour);
		expect(await settings()).toEqual(before);
	} finally {
		await store.close();
	}
});
