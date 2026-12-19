// Model ten idle minutes with the real scheduling queries and a controlled clock.
// Then drain a disposable queue and report processing time separately from sleeps.
import { openPgliteBrainStore } from "../src/brain/store";
import * as jobs from "../src/brain/jobs";
const store = await openPgliteBrainStore();
try {
	let delay = 250,
		elapsed = 0,
		polls = 0;
	const origin = Date.now();
	while (elapsed < 600000) {
		await jobs.runOneJob(store, "benchmark", {}, { now: new Date(origin + elapsed) });
		polls++;
		if ("nextWorkerDelay" in jobs) {
			elapsed += await jobs.nextWorkerDelay(store, delay);
			delay = Math.min(2000, delay * 2);
		} else elapsed += 250;
	}
	const leases = await store.query("SELECT count(*)::int AS rows FROM brain_scheduler_leases");
	await store.exec(
		"INSERT INTO brain_jobs(id,tenant_id,type,payload,status,priority,max_attempts,available_at,dependency_ids) SELECT i::text,'local','fixture','{}'::jsonb,'pending',0,3,now(),'[]'::jsonb FROM generate_series(1,1000) i",
	);
	const start = performance.now();
	let processed = 0;
	const handlers = {
		fixture: async () => {
			processed++;
		},
	};
	while (await jobs.runOneJob(store, "benchmark", handlers)) {}
	if (processed !== 1000) throw Error("Lost a job");
	console.log(JSON.stringify({ polls, leases, processed, workMs: performance.now() - start }));
} finally {
	await store.close();
}
