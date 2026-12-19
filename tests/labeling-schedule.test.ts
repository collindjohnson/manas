import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labelingAvailableAt } from "../src/brain/labeling-schedule";

test("Denver labeling enforces its boundaries across daylight-saving changes", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-label-hours-"));
 try {
  await writeFile(join(root, "topic-labeling-schedule.json"), JSON.stringify({timeZone:"America/Denver",startHour:1,endHour:7}));
  // Includes both occurrences of 1:30am on the fall-back day.
  for (const instant of ["2026-11-02T08:00:00Z","2026-11-02T13:59:59Z","2026-11-01T07:30:00Z","2026-11-01T08:30:00Z","2026-03-08T08:30:00Z","2026-03-08T09:30:00Z"]) {
   expect(await labelingAvailableAt(root, new Date(instant))).toBeUndefined();
  }
  const deferred = [
   ["2026-11-02T07:59:59Z","2026-11-02T08:00:00.000Z"],
   ["2026-11-02T14:00:00Z","2026-11-03T08:00:00.000Z"],
   ["2026-10-31T13:00:00Z","2026-11-01T07:00:00.000Z"],
   ["2026-11-01T14:00:00Z","2026-11-02T08:00:00.000Z"],
   ["2026-03-07T14:00:00Z","2026-03-08T08:00:00.000Z"],
   ["2026-03-08T13:00:00Z","2026-03-09T07:00:00.000Z"],
  ] as const;
  for (const [instant, expected] of deferred) {
   expect((await labelingAvailableAt(root, new Date(instant)))?.toISOString()).toBe(expected);
  }
 } finally { await rm(root, {recursive:true,force:true}); }
});
