import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Read on every job so changing the window does not discard queued progress.
export async function labelingAvailableAt(stateRoot: string, now = new Date()): Promise<Date | undefined> {
 let raw: string;
 try { raw = await readFile(join(stateRoot, "topic-labeling-schedule.json"), "utf8"); }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
 const schedule = JSON.parse(raw) as { timeZone: string; startHour: number; endHour: number };
 if (!Number.isInteger(schedule.startHour) || !Number.isInteger(schedule.endHour) || schedule.startHour < 0 || schedule.endHour > 24 || schedule.startHour >= schedule.endHour) throw new Error("invalid topic labeling daily window");
 const formatter = new Intl.DateTimeFormat("en-US", { timeZone: schedule.timeZone, hour: "numeric", hourCycle: "h23" });
 const allowed = (date: Date) => { const hour = Number(formatter.format(date)); return hour >= schedule.startHour && hour < schedule.endHour; };
 if (allowed(now)) return;
 // Walk UTC minutes to respect daylight saving transitions in the chosen zone.
 for (let time = Math.ceil(now.getTime() / 60_000) * 60_000; time <= now.getTime() + 26 * 3_600_000; time += 60_000) {
  const date = new Date(time); if (allowed(date)) return date;
 }
 throw new Error("topic labeling daily window could not be resolved");
}
