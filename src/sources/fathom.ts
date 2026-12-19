import { createHash } from "node:crypto";
const BASE = "https://api.fathom.ai/external/v1";
export type FathomMeeting = { recording_id: number | string; title?: string; meeting_title?: string; url?: string; share_url?: string; created_at?: string; recording_start_time?: string; scheduled_start_time?: string; calendar_invitees?: Array<{ name?: string; email?: string }>; recorded_by?: { name?: string; email?: string }; transcript?: Array<{ speaker?: { display_name?: string }; text?: string; timestamp?: string }>; default_summary?: { markdown_formatted?: string }; action_items?: Array<{ description?: string; completed?: boolean; recording_timestamp?: string; assignee?: { name?: string } }> };
export type FathomPage = { items: FathomMeeting[]; next_cursor: string | null };
export type FathomMedia = { url: string; content_type?: string; file_size_bytes?: number; expires_at?: string };
export type FathomDownloadStatus = { download_id: string; recording_id: number | string; status: "processing" | "completed" | "failed" | "expired"; video?: FathomMedia; audio?: FathomMedia; failure_reason?: string };
export class FathomApiError extends Error { constructor(readonly code: string, readonly status: number, readonly retryable: boolean, readonly retryAfterMs?: number) { super(code); } }
export function fathomSourceId() { return "fathom:" + createHash("sha256").update("fathom-personal-key").digest("hex").slice(0, 16); }
export function fathomRecordingId(value: FathomMeeting["recording_id"]) { const id = String(value); if (!id || [...id].some(c => c < "0" || c > "9")) throw new FathomApiError("invalid_recording_id", 0, false); return id; }
export function renderFathomMeeting(meeting: FathomMeeting, mediaPath?: string | Array<{ label: string; path: string }>) {
 const title = meeting.title || meeting.meeting_title || "Untitled meeting";
 const date = meeting.recording_start_time || meeting.scheduled_start_time || meeting.created_at || "Unknown date";
 const people = [...new Set([...(meeting.calendar_invitees ?? []).map(x => x.name || x.email), meeting.recorded_by?.name || meeting.recorded_by?.email].filter((x): x is string => Boolean(x)))];
 const transcript = meeting.transcript ?? [];
 const mediaLinks = typeof mediaPath === "string" ? [{ label: "Local recording", path: mediaPath }] : mediaPath ?? [];
 return `# ${title}\n\n- **Date:** ${date}\n- **Participants:** ${people.length ? people.join(", ") : "Unknown"}\n- **Source:** ${meeting.share_url || meeting.url || "Fathom"}\n${mediaLinks.map(link => `- **Recording:** [${link.label}](${link.path})\n`).join("")}\n${meeting.default_summary?.markdown_formatted ? `## Summary\n\n${meeting.default_summary.markdown_formatted.trim()}\n\n` : ""}${meeting.action_items?.length ? `## Action items\n\n${meeting.action_items.map(item => `- ${item.completed ? "[x]" : "[ ]"} ${item.description ?? "Action item"}${item.assignee?.name ? ` — ${item.assignee.name}` : ""}${item.recording_timestamp ? ` (${item.recording_timestamp})` : ""}`).join("\n")}\n\n` : ""}## Transcript\n\n${transcript.length ? transcript.map(line => `- **${line.timestamp || ""} ${line.speaker?.display_name || "Unknown speaker"}:** ${line.text || ""}`).join("\n") : "Transcript not available yet."}\n`;
}
export class FathomClient {
 constructor(private readonly key: string, private readonly fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch) { if (!key || key.length > 4096 || key.includes("\n") || key.includes("\r")) throw new FathomApiError("invalid_api_key", 0, false); }
 async request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try { response = await this.fetcher(BASE + path, { ...init, headers: { "X-Api-Key": this.key, Accept: "application/json", ...(init.headers ?? {}) } }); } catch { throw new FathomApiError("network_error", 0, true); }
  if (!response.ok) { const retry = response.status === 429 || response.status >= 500; const seconds = Number(response.headers.get("retry-after")); throw new FathomApiError(response.status === 401 || response.status === 403 ? "authorization_failed" : `http_${response.status}`, response.status, retry, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined); }
  try { return await response.json() as T; } catch { throw new FathomApiError("invalid_json_response", response.status, response.status >= 500); }
 }
 meetings(cursor?: string) { const query = new URLSearchParams({ include_transcript: "true", include_summary: "true", include_action_items: "true" }); if (cursor) query.set("cursor", cursor); return this.request<FathomPage>(String.fromCharCode(47) + "meetings?" + query); }
 transcript(id: string) { return this.request<{ transcript: NonNullable<FathomMeeting["transcript"]> }>(`/recordings/${encodeURIComponent(id)}/transcript`); }
 requestDownload(id: string) { return this.request<FathomDownloadStatus>(`/recordings/${encodeURIComponent(id)}/download`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); }
 downloadStatus(id: string, downloadId: string) { return this.request<FathomDownloadStatus>(`/recordings/${encodeURIComponent(id)}/downloads/${encodeURIComponent(downloadId)}`); }
 async fetchMedia(url: string) {
  let parsed: URL; try { parsed = new URL(url); } catch { throw new FathomApiError("invalid_download_url", 0, false); }
  if (parsed.protocol !== "https:" || parsed.hostname !== "media.fathom.ai" || parsed.username || parsed.password || parsed.port) throw new FathomApiError("untrusted_download_host", 0, false);
  let response: Response; try { response = await this.fetcher(parsed.toString()); } catch { throw new FathomApiError("download_network_error", 0, true); }
  const finalUrl = response.url ? new URL(response.url) : parsed;
  if (finalUrl.protocol !== "https:" || finalUrl.hostname !== "media.fathom.ai" || finalUrl.username || finalUrl.password || finalUrl.port) throw new FathomApiError("untrusted_download_redirect", 0, false);
  if (!response.ok || !response.body) throw new FathomApiError(response.status === 401 || response.status === 403 || response.status === 404 ? "download_url_expired" : `download_http_${response.status}`, response.status, response.status === 401 || response.status === 403 || response.status === 404 || response.status >= 500);
  return response;
 }
}
