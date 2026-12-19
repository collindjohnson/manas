import { createHash } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { FathomApiError, type FathomClient, type FathomDownloadStatus, type FathomMedia } from "../sources/fathom";
import type { BrainRepository } from "./repository";
import { renderFathomMeeting, fathomSourceId } from "../sources/fathom";
import { renderManagedDocument } from "../sources/sync";
import { readFile, writeFile } from "node:fs/promises";

const maxBytes = 4 * 1024 * 1024 * 1024;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function suffix(media: FathomMedia, responseType?: string) {
 const type = (media.content_type || responseType || "application/octet-stream").split(";")[0]!.trim().toLowerCase();
 const extensions: Record<string, string> = { "video/mp4": "mp4", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/webm": "webm", "video/webm": "webm", "audio/ogg": "ogg", "video/quicktime": "mov" };
 const ext = extensions[type]; if (!ext) throw new FathomApiError("unsupported_media_type", 0, false); return ext;
}
async function obtain(client: FathomClient, recordingId: string, check?: () => Promise<void>): Promise<FathomDownloadStatus> {
 let state = await client.requestDownload(recordingId);
 if (!state.download_id) throw new FathomApiError("download_id_missing", 0, true);
 for (let attempt = 0; state.status === "processing" && attempt < 60; attempt++) { await check?.(); await pause(2000); state = await client.downloadStatus(recordingId, state.download_id); }
 if (state.status === "processing") throw new FathomApiError("download_generation_timeout", 0, true);
 if (state.status === "failed") throw new FathomApiError(state.failure_reason || "download_generation_failed", 0, false);
 return state;
}
export async function hasFathomRecording(archiveRoot: string, recordingId: string) {
 const directory = join(archiveRoot, "fathom", fathomSourceId(), recordingId);
 try {
  const receipt = JSON.parse(await readFile(join(directory, "recording-complete.json"), "utf8")) as { files?: string[] };
  if (!Array.isArray(receipt.files) || !receipt.files.length) return false;
  for (const file of receipt.files) if (typeof file !== "string" || basename(file) !== file || !(await stat(join(directory, file)).catch(() => undefined))?.size) return false;
  return true;
 } catch { return false; }
}
export async function downloadFathomRecording(input: { client: FathomClient; archiveRoot: string; recordingId: string; check?: () => Promise<void> }) {
 const recordingId = String(input.recordingId);
 if (!recordingId || [...recordingId].some(c => c < "0" || c > "9")) throw new FathomApiError("invalid_recording_id", 0, false);
 const directory = join(input.archiveRoot, "fathom", fathomSourceId(), recordingId);
 await mkdir(directory, { recursive: true, mode: 0o700 });
 const existingReceipt = await readFile(join(directory, "recording-complete.json"), "utf8").then(JSON.parse).catch(() => undefined) as { files?: string[] } | undefined;
 if (existingReceipt?.files?.length && await hasFathomRecording(input.archiveRoot, recordingId)) return { files: existingReceipt.files.map(name => join(directory, name)), unchanged: true };
 const completed: string[] = [];
 for (const name of await (await import("node:fs/promises")).readdir(directory)) if (name.startsWith("recording-") && !name.endsWith(".tmp") && (await stat(join(directory, name))).size > 0) completed.push(name);
 let state = await obtain(input.client, input.recordingId, input.check);
 const candidates = [state.video && { label: "Video", media: state.video, stem: "recording-video" }, state.audio && { label: "Audio", media: state.audio, stem: "recording-audio" }].filter((item): item is { label: string; media: FathomMedia; stem: string } => Boolean(item));
 if (!candidates.length && state.status === "expired") { state = await obtain(input.client, input.recordingId, input.check); }
 const available = candidates.length ? candidates : [state.video && { label: "Video", media: state.video, stem: "recording-video" }, state.audio && { label: "Audio", media: state.audio, stem: "recording-audio" }].filter((item): item is { label: string; media: FathomMedia; stem: string } => Boolean(item));
 if (!available.length) throw new FathomApiError("completed_download_missing_media", 0, true);
 const files: string[] = [];
 for (const item of available) {
  await input.check?.();
  if (item.media.expires_at && Date.parse(item.media.expires_at) <= Date.now()) {
   state = await obtain(input.client, input.recordingId, input.check);
   const refreshed = (item.stem.endsWith("video") ? state.video : state.audio) ?? state.audio ?? state.video;
   if (!refreshed) throw new FathomApiError("expired_download_missing_media", 0, true);
   item.media = refreshed;
  }
  const response = await input.client.fetchMedia(item.media.url).catch(async error => {
   if (!(error instanceof FathomApiError) || error.code !== "download_url_expired") throw error;
   state = await obtain(input.client, input.recordingId, input.check);
   const refreshed = (item.stem.endsWith("video") ? state.video : state.audio) ?? state.audio ?? state.video;
   if (!refreshed) throw error;
   item.media = refreshed; return input.client.fetchMedia(refreshed.url);
  });
  const ext = suffix(item.media, response.headers.get("content-type") ?? undefined);
  const target = join(directory, `${item.stem}.${ext}`);
  if (completed.some(name => join(directory, name) === target) || (await stat(target).catch(() => undefined))?.size) { if (!files.includes(target)) files.push(target); continue; }
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  let bytes = 0;
  const length = Number(response.headers.get("content-length")); if (Number.isFinite(length) && length > maxBytes) throw new FathomApiError("recording_too_large", 0, false);
  const reader = response.body!.getReader(), file = await open(temp, "wx", 0o600);
  let nextLeaseCheck = Date.now() + 5000;
  try {
   while (true) {
    const part = await reader.read(); if (part.done) break;
    const chunk = Buffer.from(part.value); bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new FathomApiError("recording_too_large", 0, false);
    if (input.check && Date.now() >= nextLeaseCheck) { await input.check(); nextLeaseCheck = Date.now() + 5000; }
    let offset = 0;
    while (offset < chunk.byteLength) { const written = await file.write(chunk, offset, chunk.byteLength - offset); if (!written.bytesWritten) throw new FathomApiError("recording_write_stalled", 0, true); offset += written.bytesWritten; }
   }
   if (!bytes) throw new FathomApiError("empty_recording", 0, true);
   await file.sync(); await file.close(); await rename(temp, target); files.push(target);
  } catch (error) { await reader.cancel(error).catch(() => {}); await file.close().catch(() => {}); await rm(temp, { force: true }).catch(() => {}); throw error; }
 }
 const complete = [...new Set(files.map(file => basename(file)))];
 const receipt = join(directory, "recording-complete.json"), tempReceipt = `${receipt}.${crypto.randomUUID()}.tmp`;
 try { await writeFile(tempReceipt, JSON.stringify({ files: complete }) + "\n", { mode: 0o600, flag: "wx" }); await rename(tempReceipt, receipt); }
 catch (error) { await rm(tempReceipt, { force: true }).catch(() => {}); throw error; }
 return { files: complete.map(name => join(directory, name)), unchanged: false };
}
export async function linkFathomRecordings(input: { repository: BrainRepository; archiveRoot: string; recordingId: string }) {
 const directory = join(input.archiveRoot, "fathom", fathomSourceId(), input.recordingId);
 const names = (await (await import("node:fs/promises")).readdir(directory)).filter(name => name.startsWith("recording-") && !name.endsWith(".tmp"));
 const pagePath = `meetings/fathom/${input.recordingId}.md`, raw = await readFile(join(directory, "meeting.json"), "utf8").catch(() => undefined);
 if (!raw) return false;
 const meeting = JSON.parse(raw), links = names.map(name => {
  const relativePath = relative(join(input.repository.root, "meetings", "fathom"), join(directory, name)).split("\\").join("/");
  const label = name.includes("video") ? "Local video" : "Local audio";
  return { label, path: relativePath.split("/").map(encodeURIComponent).join("/") };
 });
 const pages = await input.repository.listPages(true), page = pages.find(item => item.path === pagePath);
 const current = await input.repository.getPage(pagePath); if (!current || !page) return false;
 const source = renderFathomMeeting(meeting, links);
 const managed = renderManagedDocument(source, current.content);
 if (managed === current.content) return false;
 await input.repository.putPage(pagePath, managed, page.revision, { type: fathomSourceId(), externalId: input.recordingId, contentHash: createHash("sha256").update(source).digest("hex"), provenance: { sourceType: fathomSourceId(), sourcePath: `fathom:${input.recordingId}`, retrievedAt: new Date().toISOString() }, managedSections: ["source"] });
 return true;
}
