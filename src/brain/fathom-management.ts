import type { BrainStore } from "./store";
import { createJobSchedule, enqueueJob } from "./jobs";
import { readFathomSettings, writeFathomSettings } from "./fathom-settings";
import { FathomClient, FathomApiError } from "../sources/fathom";
import { MacFathomCredentialStore } from "../sources/fathom-keychain";

export type FathomCredentialStore = Pick<MacFathomCredentialStore, "put" | "get" | "remove">;
export type FathomManagementDependencies = { store: BrainStore; stateRoot: string; credentials?: FathomCredentialStore; fetcher?: (input: string, init?: RequestInit) => Promise<Response> };
const credentialsFor = (dependencies: FathomManagementDependencies) => dependencies.credentials ?? new MacFathomCredentialStore();

async function setDailySchedule(store: BrainStore, enabled: boolean, now = new Date()) {
 const existing = await store.query<{ id: string }>("SELECT id FROM brain_job_schedules WHERE tenant_id='local' AND type='fathom-source-sync' ORDER BY next_run_at DESC LIMIT 1");
 await store.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE tenant_id='local' AND type='fathom-source-sync'");
 if (!enabled) return { enabled: false, nextRunAt: null };
 const nextRunAt = new Date(now.getTime() + 86400000);
 if (existing[0]) await store.query("UPDATE brain_job_schedules SET enabled=true,next_run_at=$2,updated_at=now() WHERE id=$1", [existing[0].id, nextRunAt.toISOString()]);
 else await createJobSchedule(store, { type: "fathom-source-sync", payload: {}, intervalSeconds: 86400, tenantId: "local", nextRunAt });
 return { enabled: true, nextRunAt: nextRunAt.toISOString() };
}

export async function connectFathom(dependencies: FathomManagementDependencies, input: { apiKey: string; initialImport: boolean; dailySync: boolean; downloadRecordings: boolean }) {
 const apiKey = input.apiKey.trim();
 if (!apiKey || apiKey.length > 4096 || /[\r\n]/.test(apiKey)) throw new FathomApiError("invalid_api_key", 0, false);
 const client = new FathomClient(apiKey, dependencies.fetcher);
 await client.meetings();
 await credentialsFor(dependencies).put(apiKey);
 await writeFathomSettings(dependencies.stateRoot, { downloadRecordings: input.downloadRecordings });
 const schedule = await setDailySchedule(dependencies.store, input.dailySync);
 const initialRun = input.initialImport
  ? await enqueueJob(dependencies.store, { type: "fathom-source-sync", tenantId: "local", payload: {}, priority: 80, idempotencyKey: `fathom-initial:${crypto.randomUUID()}` })
  : null;
 return { connected: true, credentialStore: "macOS Keychain", initialImportQueued: Boolean(initialRun), ...(initialRun ? { initialRunId: initialRun.id } : {}), dailySync: schedule };
}

export async function syncFathomNow(dependencies: FathomManagementDependencies) {
 await credentialsFor(dependencies).get();
 return enqueueJob(dependencies.store, { type: "fathom-source-sync", tenantId: "local", payload: {}, priority: 80, idempotencyKey: `fathom-manual:${crypto.randomUUID()}` });
}

export async function configureFathom(dependencies: FathomManagementDependencies, input: { dailySync?: boolean; downloadRecordings?: boolean }) {
 if (input.downloadRecordings !== undefined) {
  const current = await readFathomSettings(dependencies.stateRoot);
  await writeFathomSettings(dependencies.stateRoot, { ...current, downloadRecordings: input.downloadRecordings });
 }
 const schedule = input.dailySync === undefined ? undefined : await setDailySchedule(dependencies.store, input.dailySync);
 return { ...(schedule ? { dailySync: schedule } : {}), ...(input.downloadRecordings !== undefined ? { downloadRecordings: input.downloadRecordings } : {}) };
}

export async function disconnectFathom(dependencies: FathomManagementDependencies) {
 await dependencies.store.transaction(async (tx) => {
  await tx.query("UPDATE brain_job_schedules SET enabled=false,updated_at=now() WHERE tenant_id='local' AND type='fathom-source-sync'");
  await tx.query("UPDATE brain_jobs SET status='cancelled',worker_id=NULL,lease_expires_at=NULL,updated_at=now() WHERE tenant_id='local' AND type IN ('fathom-source-sync','fathom-recording-download') AND status IN ('pending','running')");
 });
 await credentialsFor(dependencies).remove();
 return { disconnected: true, futureWorkCancelled: true, importedContentRetained: true };
}
