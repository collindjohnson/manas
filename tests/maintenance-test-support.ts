import { test } from "bun:test";

export const maintenanceTimeoutMs = 60_000;
export const backupTestTimeoutMs = 90_000;

type MaintenanceStatus = { kind?: string; phase: string; error?: { code?: string } | null };

export async function waitForMaintenance<T extends MaintenanceStatus>(read: () => Promise<T>, expected: "complete" | "failed"): Promise<T> {
 const started = performance.now();
 let lastPhase: string | undefined;
 while (performance.now() - started < maintenanceTimeoutMs) {
  const status = await read();
  if (status.phase !== lastPhase) {
   console.info(`[maintenance] ${status.kind ?? "task"} ${status.phase} ${Math.round(performance.now() - started)}ms`);
   lastPhase = status.phase;
  }
  if (status.phase === expected) return status;
  if (status.phase === "complete" || status.phase === "failed") throw new Error(`Maintenance reached ${status.phase} (${status.error?.code ?? "no error"}); expected ${expected}`);
  await Bun.sleep(100);
 }
 throw new Error(`Maintenance did not reach ${expected} within ${maintenanceTimeoutMs}ms (last phase: ${lastPhase ?? "unknown"})`);
}

export async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
 let timer: ReturnType<typeof setTimeout> | undefined;
 try {
  return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); })]);
 } finally { clearTimeout(timer); }
}

// Bun can time out a test while its async body is still executing. Keep that
// body and any separately launched tasks available to the cleanup hook.
export function maintenanceTests() {
 const bodies: Promise<unknown>[] = [], operations: Promise<unknown>[] = [], cleanups: (() => void | Promise<void>)[] = [];
 function track<T>(promise: Promise<T>): Promise<T> {
  operations.push(promise);
  void promise.catch(() => {});
  return promise;
 }
 function register(name: string, body: () => Promise<void>, timeout = backupTestTimeoutMs) {
  test(name, () => {
   const previousTimings = process.env.MANAS_MAINTENANCE_TIMINGS;
   process.env.MANAS_MAINTENANCE_TIMINGS = "1";
   const promise = body().finally(() => {
    if (previousTimings === undefined) delete process.env.MANAS_MAINTENANCE_TIMINGS;
    else process.env.MANAS_MAINTENANCE_TIMINGS = previousTimings;
   });
   bodies.push(promise);
   return promise;
  }, timeout);
 }
 async function drain() {
  await Promise.allSettled(bodies.splice(0));
  const results = await Promise.allSettled(operations.splice(0));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const result of results) if (result.status === "rejected") throw result.reason;
 }
 return { test: register, track, drain, cleanup: (action: () => void | Promise<void>) => { cleanups.push(action); } };
}
