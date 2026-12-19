import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type FathomSettings = { downloadRecordings: boolean };
const pathFor = (stateRoot: string) => join(stateRoot, "fathom", "settings.json");
export async function readFathomSettings(stateRoot: string): Promise<FathomSettings> {
 try {
  const value = JSON.parse(await readFile(pathFor(stateRoot), "utf8"));
  if (Object.keys(value).length !== 1 || typeof value.downloadRecordings !== "boolean") throw new Error("invalid local Fathom settings");
  return value as FathomSettings;
 } catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { downloadRecordings: false }; throw error; }
}
export async function writeFathomSettings(stateRoot: string, settings: FathomSettings) {
 const directory = join(stateRoot, "fathom"); await mkdir(directory, { recursive: true, mode: 0o700 }); await chmod(directory, 0o700);
 const path = pathFor(stateRoot), temp = `${path}.${crypto.randomUUID()}.tmp`;
 try { await writeFile(temp, JSON.stringify(settings) + "\n", { mode: 0o600, flag: "wx" }); await rename(temp, path); await chmod(path, 0o600); }
 catch (error) { const { rm } = await import("node:fs/promises"); await rm(temp, { force: true }).catch(() => {}); throw error; }
}
