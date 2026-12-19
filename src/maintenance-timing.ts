// Opt-in timings contain only fixed stage labels, durations and outcomes.
export async function timeMaintenance<T>(stage: string, operation: () => Promise<T>): Promise<T> {
 const started = performance.now();
 let outcome = "failed";
 try {
  const result = await operation();
  outcome = "complete";
  return result;
 } finally {
  if (process.env.MANAS_MAINTENANCE_TIMINGS === "1") console.error(`[manas-maintenance] ${stage} ${outcome} ${Math.round(performance.now() - started)}ms`);
 }
}
