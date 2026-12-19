import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { FathomClient, fathomRecordingId, fathomSourceId, renderFathomMeeting, type FathomMeeting } from "../sources/fathom";
import { renderManagedDocument } from "../sources/sync";
import type { BrainRepository } from "./repository";

export type FathomSyncResult = { sourceId: string; scanned: number; imported: number; unchanged: number; failed: number; permissionFailures: number; transcriptPending: number; recordingIds: string[]; hasMore: boolean; nextCursor?: string };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
async function atomic(path: string, data: string) { const temp = `${path}.${crypto.randomUUID()}.tmp`; try { await writeFile(temp, data, { mode: 0o600, flag: "wx" }); await rename(temp, path); } catch (error) { await rm(temp, { force: true }).catch(() => {}); throw error; } }
function safe(value: string) { if (!value || [...value].some(c => !(c >= "0" && c <= "9"))) throw new Error("invalid recording ID"); return value; }
async function localMediaLinks(repository: BrainRepository, directory: string, recordingId: string) {
 try {
  const receipt = JSON.parse(await readFile(join(directory, "recording-complete.json"), "utf8")) as { files?: unknown[] };
  if (!Array.isArray(receipt.files)) return [];
  const base = join(repository.root, "meetings", "fathom");
  const links: Array<{ label: string; path: string }> = [];
  for (const file of receipt.files) {
   if (typeof file !== "string" || !file.startsWith("recording-") || file.includes("/") || file.includes("\\") || file.includes("..")) continue;
   if (!(await stat(join(directory, file)).catch(() => undefined))?.size) continue;
   const relativePath = relative(base, join(directory, file)).split("\\").join("/");
   links.push({ label: file.includes("video") ? "Local video" : "Local audio", path: relativePath.split("/").map(encodeURIComponent).join("/") });
  }
  return links;
 } catch { return []; }
}
export async function syncFathom(input: { client: FathomClient; repository: BrainRepository; archiveRoot: string; cursor?: string; dryRun?: boolean; maxPages?: number; onProgress?: (progress: { scanned: number; imported: number; unchanged: number; failed: number; permissionFailures: number; transcriptPending: number; hasMore: boolean }) => Promise<void> }): Promise<FathomSyncResult> {
 const sourceId = fathomSourceId(), pages = input.maxPages ?? 1000;
 if (!Number.isInteger(pages) || pages < 1 || pages > 1000) throw new Error("maxPages must be between 1 and 1000");
 const root = join(input.archiveRoot, "fathom", sourceId), lockDirectory = join(tmpdir(), "manas-fathom-locks"), lockPath = join(lockDirectory, `${hash(resolve(input.archiveRoot))}-${sourceId}.lock`);
 await mkdir(lockDirectory, { recursive: true, mode: 0o700 }); await chmod(lockDirectory, 0o700);
 if (!input.dryRun) { await mkdir(root, { recursive: true, mode: 0o700 }); await chmod(root, 0o700); }
 let lock;
 try { lock = await open(lockPath, "wx", 0o600); } catch (error) {
  const existing = await stat(lockPath).catch(() => undefined);
  if (existing && Date.now() - existing.mtimeMs > 120_000) { await rm(lockPath, { force: true }); lock = await open(lockPath, "wx", 0o600).catch(() => undefined); }
  if (!lock) throw new Error("Fathom sync is already running");
 }
 const heartbeat = setInterval(() => { void utimes(lockPath, new Date(), new Date()).catch(() => {}); }, 15_000);
 let cursor = input.cursor, scanned = 0, imported = 0, unchanged = 0, failed = 0, permissionFailures = 0, transcriptPending = 0;
 const recordingIds = new Set<string>();
 try {
  for (let pageNumber = 0; pageNumber < pages; pageNumber++) {
   const page = await input.client.meetings(cursor);
   for (const meeting of page.items) {
    scanned++;
    try {
     const id = safe(fathomRecordingId(meeting.recording_id)); recordingIds.add(id);
     if (!meeting.transcript?.length) {
      try { const transcript = await input.client.transcript(id); if (transcript.transcript?.length) meeting.transcript = transcript.transcript; } catch { /* keep eligible on next reconciliation */ }
      if (!meeting.transcript?.length) transcriptPending++;
     }
     const rawDirectory = join(root, id), rawPath = join(rawDirectory, "meeting.json"), transcriptPath = join(rawDirectory, "transcript.json");
     const mediaLinks = await localMediaLinks(input.repository, rawDirectory, id);
     const content = renderFathomMeeting(meeting, mediaLinks), path = `meetings/fathom/${id}.md`;
     const manifest = await input.repository.listPages(true), found = manifest.find(item => item.path === path);
     const current = await input.repository.getPage(path);
     if (!found && current) throw new Error("Fathom meeting page changed during sync; retry without overwriting local edits");
     const existing = current?.content;
     const managed = renderManagedDocument(content, existing);
     if (existing === managed) unchanged++;
     else if (!input.dryRun) {
      await input.repository.putPage(path, managed, found?.revision, { type: sourceId, externalId: id, contentHash: hash(content), externalRevision: hash(JSON.stringify(meeting)), provenance: { sourceType: sourceId, sourcePath: `fathom:${id}`, retrievedAt: new Date().toISOString() }, managedSections: ["source"] });
      imported++;
     } else imported++;
     if (!input.dryRun) { await mkdir(rawDirectory, { recursive: true, mode: 0o700 }); await chmod(rawDirectory, 0o700); await atomic(rawPath, JSON.stringify(meeting, null, 2) + "\n"); await atomic(transcriptPath, JSON.stringify(meeting.transcript ?? [], null, 2) + "\n"); }
    } catch (error) { failed++; if (error instanceof Error && "status" in error && error.status === 403) permissionFailures++; }
   }
   cursor = page.next_cursor ?? undefined;
   if (!input.dryRun && cursor) await atomic(join(root, "checkpoint.json"), JSON.stringify({ cursor, updatedAt: new Date().toISOString() }));
   await input.onProgress?.({ scanned, imported, unchanged, failed, permissionFailures, transcriptPending, hasMore: Boolean(cursor) });
   if (!cursor) { if (!input.dryRun) await rm(join(root, "checkpoint.json"), { force: true }); break; }
  }
  const result = { sourceId, scanned, imported, unchanged, failed, permissionFailures, transcriptPending, recordingIds: [...recordingIds], hasMore: Boolean(cursor), ...(cursor ? { nextCursor: cursor } : {}) };
  if (!input.dryRun) await atomic(join(root, "status.json"), JSON.stringify({ ...result, updatedAt: new Date().toISOString() }));
  return result;
 } finally { clearInterval(heartbeat); await lock.close(); await rm(lockPath, { force: true }); }
}
export async function readFathomCheckpoint(archiveRoot: string) { try { return (JSON.parse(await readFile(join(archiveRoot, "fathom", fathomSourceId(), "checkpoint.json"), "utf8")) as { cursor?: string }).cursor; } catch { return undefined; } }

export async function readFathomStatus(archiveRoot: string) { try { return JSON.parse(await readFile(join(archiveRoot, "fathom", fathomSourceId(), "status.json"), "utf8")) as FathomSyncResult & { updatedAt: string }; } catch { return undefined; } }
