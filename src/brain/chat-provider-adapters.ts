import { parseChatgptExport, parseClaudeExport } from "../imports/exports";
import type { Conversation } from "../model";
import { redactSecrets, sanitizeTitle } from "../utils";
import { evaluateChromePage, type CdpCommand, type TargetInfo } from "./chrome-cdp";

export const CHAT_PROVIDERS = ["chatgpt", "claude", "grok", "cursor"] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];
export type ChatThread = { id: string; title: string; createdAt?: string; updatedAt?: string; archived: boolean; url: string; organizationId?: string };
export type ChatPage = { items: ChatThread[]; nextCursor?: string; complete: boolean };
export type AccountVerification = { account: string; workspaces: Array<{ id: string; label: string }> };
export type ChatReader = {
 provider: "chatgpt" | "claude";
 version: string;
 liveAcceptanceVerified: boolean;
 verifyAccount(command: CdpCommand, target: TargetInfo, signal?: AbortSignal): Promise<AccountVerification>;
 list(command: CdpCommand, target: TargetInfo, cursor?: string, signal?: AbortSignal, archived?: boolean): Promise<ChatPage>;
 getConversation(command: CdpCommand, target: TargetInfo, thread: ChatThread, signal?: AbortSignal): Promise<Conversation>;
};

export class ChatReaderError extends Error {
 readonly suggestedFix: string;
 constructor(readonly code: "auth_required" | "challenge" | "rate_limited" | "schema_changed" | "provider_unavailable" | "provider_response_too_large" | "account_unverified" | "conversation_missing" | "conversation_too_large", message: string, readonly retryable: boolean, readonly retryAfterMs?: number) {
  super(message);
  this.suggestedFix = {
   auth_required: "Sign in again in the dedicated Chrome profile, then check connector status.",
   challenge: "Complete the provider challenge in the dedicated Chrome profile, then retry the sync.",
   rate_limited: "Wait for the provider rate limit to clear, then retry the sync.",
   schema_changed: "Review the provider adapter against the current signed-in response before retrying.",
   provider_unavailable: "Check provider availability and retry the sync.",
   provider_response_too_large: "Review the provider page size and response before retrying the history listing.",
   account_unverified: "Sign in to the provider in the dedicated Chrome profile and reconnect if needed.",
   conversation_missing: "Refresh the provider listing with a full reconciliation, then retry the conversation.",
   conversation_too_large: "Import this conversation from the provider export; the complete web transcript exceeds Manas's size limit.",
  }[code];
 }
}

type WireResponse = { status: number; contentType: string; retryAfter: string | null; finalUrl: string; tooLarge?: boolean; body: unknown; };
function record(value: unknown): Record<string, unknown> | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function stringField(value: Record<string, unknown>, ...keys: string[]): string | undefined { for (const key of keys) if (typeof value[key] === "string" && (value[key] as string).trim()) return (value[key] as string).trim(); return undefined; }
function numberField(value: Record<string, unknown>, ...keys: string[]): number | undefined { for (const key of keys) if (typeof value[key] === "number" && Number.isFinite(value[key])) return value[key] as number; return undefined; }
function parseDate(value: unknown): string | undefined { if (typeof value === "number" && Number.isFinite(value)) { const date = new Date(value > 10_000_000_000 ? value : value * 1000); return Number.isFinite(date.getTime()) ? date.toISOString() : undefined; } if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString(); return undefined; }
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
 if (!value?.trim()) return undefined;
 const seconds = Number(value);
 if (Number.isFinite(seconds)) return Math.min(3_600_000, Math.max(0, seconds * 1000));
 const at = Date.parse(value);
 return Number.isFinite(at) ? Math.min(3_600_000, Math.max(0, at - now)) : undefined;
}
function failure(error: ChatReaderError["code"], retryable = false): never {
 const messages: Record<ChatReaderError["code"], string> = { auth_required: "The browser session needs sign-in.", challenge: "The provider requires an interactive browser challenge.", rate_limited: "The provider rate-limited this sync.", schema_changed: "The provider response no longer matches its validated schema.", provider_unavailable: "The provider could not be reached.", provider_response_too_large: "The provider history listing exceeds the bounded browser response limit.", account_unverified: "The provider account could not be verified.", conversation_missing: "The provider did not return the requested conversation.", conversation_too_large: "The full conversation exceeds the browser transfer limit and was not truncated." };
 throw new ChatReaderError(error, messages[error], retryable);
}
function isConversationDetailPath(path: string, origin: string): boolean {
 const slash = String.fromCharCode(47);
 if (origin === "https://chatgpt.com") return path.startsWith(slash + "backend-api" + slash + "conversation" + slash);
 return origin === "https://claude.ai" && path.includes(slash + "chat_conversations" + slash);
}
function fetchExpression(path: string, origin: string, useSessionBearer = false, projectConversationList = false): string {
 const encoded = JSON.stringify(path), expectedOrigin = JSON.stringify(origin);
 const slash = String.fromCharCode(47), conversationListPath = slash + "backend-api" + slash + "conversations";
 const auth = useSessionBearer ? `const slash=String.fromCharCode(47),sp=slash+"api"+slash+"auth"+slash+"session";const s=await fetch(new URL(sp,location.origin),{credentials:"include",cache:"no-store",headers:{Accept:"application/json"},redirect:"follow"});const st=s.headers.get("content-type")||"";if(s.status<200||s.status>=300||!st.toLowerCase().includes("json"))return {status:s.status,contentType:st,retryAfter:s.headers.get("retry-after"),finalUrl:s.url,body:null};let session;try{session=await s.json()}catch{return {status:200,contentType:st,retryAfter:null,finalUrl:s.url,body:null}}const token=session&&typeof session.accessToken==="string"&&session.accessToken.length<=8192&&![...session.accessToken].some(c=>c.charCodeAt(0)<32)?session.accessToken:null;if(!token)return {status:401,contentType:"application/json",retryAfter:null,finalUrl:s.url,body:null};headers.Authorization="Bearer "+token;` : "";
 const listDetection = projectConversationList ? `const metadataList=new URL(${encoded},location.origin).pathname===${JSON.stringify(conversationListPath)};` : "const metadataList=false;";
 const listProjection = projectConversationList ? `if(metadataList&&j&&typeof j==="object"&&!Array.isArray(j)){const itemKey=Array.isArray(j.items)?"items":Array.isArray(j.conversations)?"conversations":null;if(itemKey)j={...j,[itemKey]:j[itemKey].map(item=>{if(!item||typeof item!=="object"||Array.isArray(item))return item;const projected={};for(const key of ["id","uuid","conversation_id","title","name","create_time","update_time","created_at","updated_at","createdAt","updatedAt"])if(key in item)projected[key]=item[key];return projected})}}` : "";
 return `(async()=>{if(location.origin!==${expectedOrigin})return {status:403,contentType:"application/json",retryAfter:null,finalUrl:location.href,body:null};const headers={Accept:"application/json"};${auth}const r=await fetch(new URL(${encoded},location.origin),{credentials:"include",headers,redirect:"follow"});const t=r.headers.get("content-type")||"",base={status:r.status,contentType:t,retryAfter:r.headers.get("retry-after"),finalUrl:r.url};if(!t.toLowerCase().includes("json")){const h=(await r.text()).slice(0,2000);return {...base,body:h}}${listDetection}const b=await r.text();if(new TextEncoder().encode(b).length>(metadataList?32*1024*1024:6*1024*1024))return {...base,tooLarge:true,body:null};let j;try{j=JSON.parse(b)}catch{return {...base,body:null}}${listProjection}return {...base,body:j}})()`;
}
async function request(command: CdpCommand, target: TargetInfo, path: string, origin: string, signal?: AbortSignal, useSessionBearer = false, projectConversationList = false): Promise<unknown> {
 let response: WireResponse;
 try { response = await evaluateChromePage<WireResponse>(command, target, fetchExpression(path, origin, useSessionBearer, projectConversationList), [origin], signal); }
 catch (error) { if (error instanceof ChatReaderError) throw error; throw new ChatReaderError("provider_unavailable", "The provider page request failed.", true); }
 const current = new URL(target.url);
 if (current.origin !== origin) failure("challenge");
 try { if (new URL(response.finalUrl).origin !== origin) failure("challenge"); } catch { failure("schema_changed"); }
 if (response.tooLarge) failure(isConversationDetailPath(path, origin) ? "conversation_too_large" : "provider_response_too_large");
 if (response.status === 401 || response.status === 419) failure("auth_required");
 if (response.status === 403) failure("challenge");
 if (response.status === 429) {
  const retryAfterMs = parseRetryAfter(response.retryAfter);
  throw new ChatReaderError("rate_limited", "The provider rate-limited this sync.", true, retryAfterMs);
 }
 if (response.status >= 500) failure("provider_unavailable", true);
 if (response.status < 200 || response.status >= 300 || !response.contentType.toLowerCase().includes("json")) failure("challenge");
 return response.body;
}
function pageItems(body: unknown): Record<string, unknown>[] {
 const value = record(body), items = value?.items ?? value?.conversations;
 if (!Array.isArray(items) || items.some((item) => !record(item))) failure("schema_changed");
 return items as Record<string, unknown>[];
}
function requiredThread(item: Record<string, unknown>, provider: "chatgpt" | "claude", archived: boolean): ChatThread {
 const id = stringField(item, "id", "uuid", "conversation_id"), title = stringField(item, "title", "name");
 if (!id || !title || id.length > 512 || /[\u0000-\u001f\u007f]/u.test(id)) failure("schema_changed");
 const safeTitle = sanitizeTitle(redactSecrets(title).text);
 const host = provider === "chatgpt" ? "https://chatgpt.com" : "https://claude.ai";
 const path = provider === "chatgpt" ? `/c/${encodeURIComponent(id)}` : `/chat/${encodeURIComponent(id)}`;
 return { id, title: safeTitle, ...(parseDate(item.create_time ?? item.created_at ?? item.createdAt) ? { createdAt: parseDate(item.create_time ?? item.created_at ?? item.createdAt) } : {}), ...(parseDate(item.update_time ?? item.updated_at ?? item.updatedAt) ? { updatedAt: parseDate(item.update_time ?? item.updated_at ?? item.updatedAt) } : {}), archived, url: host + path };
}
function boundedPage(body: unknown, rawItems: Record<string, unknown>[], provider: "chatgpt" | "claude", archived: boolean, cursor: string | undefined): ChatPage {
 const value = record(body)!;
 const items = rawItems.map((item) => requiredThread(item, provider, archived));
 let nextCursor: string | undefined;
 if (provider === "chatgpt") {
  const offset = Number(cursor ?? "0"), limit = numberField(value, "limit") ?? 28, total = numberField(value, "total");
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100 || total !== undefined && (!Number.isInteger(total) || total < 0)) failure("schema_changed");
  if (items.length === limit && (total === undefined || offset + items.length < total)) nextCursor = String(offset + items.length);
  return { items, ...(nextCursor ? { nextCursor } : {}), complete: total !== undefined ? offset + items.length >= total : items.length < limit };
 }
 const token = stringField(value, "next_cursor", "nextCursor", "cursor");
 const hasMore = value.has_more ?? value.hasMore ?? (items.length > 0 && Boolean(token));
 if (typeof hasMore !== "boolean" || hasMore && !token) failure("schema_changed");
 return { items, ...(hasMore ? { nextCursor: token } : {}), complete: !hasMore };
}

export function normalizeChatThreadPage(provider: "chatgpt" | "claude", body: unknown, cursor?: string, archived = false): ChatPage {
 return boundedPage(body, pageItems(body), provider, archived, cursor);
}

export function bindClaudeOrganization(page: ChatPage, organizationId: string): ChatPage {
 if (!organizationId || organizationId.length > 512 || organizationId.includes(":") || organizationId.includes("\u0000")) failure("schema_changed");
 return { ...page, items: page.items.map((thread) => ({ ...thread, organizationId })) };
}

async function chatgptFetch(command: CdpCommand, target: TargetInfo, path: string, signal?: AbortSignal) { return request(command, target, path, "https://chatgpt.com", signal, true, true); }
async function claudeFetch(command: CdpCommand, target: TargetInfo, path: string, signal?: AbortSignal) { return request(command, target, path, "https://claude.ai", signal); }
type ChatgptSessionProbe = { status: number; contentType: string; retryAfter: string | null; finalUrl: string; authenticated?: boolean; email?: string };
async function chatgptSessionAccount(command: CdpCommand, target: TargetInfo, signal?: AbortSignal): Promise<string | undefined> {
 const origin = "https://chatgpt.com", slash = String.fromCharCode(47), sessionPath = slash + "api" + slash + "auth" + slash + "session";
 const expression = `(async()=>{if(location.origin!==${JSON.stringify(origin)})return {status:403,contentType:"application/json",retryAfter:null,finalUrl:location.href};const r=await fetch(new URL(${JSON.stringify(sessionPath)},location.origin),{credentials:"include",cache:"no-store",headers:{Accept:"application/json"},redirect:"follow"});const base={status:r.status,contentType:r.headers.get("content-type")||"",retryAfter:r.headers.get("retry-after"),finalUrl:r.url};if(!base.contentType.toLowerCase().includes("json"))return base;let s;try{s=await r.json()}catch{return base}const u=s&&typeof s.user==="object"&&s.user&&!Array.isArray(s.user)?s.user:null;const email=u&&(typeof u.email==="string"?u.email:typeof u.email_address==="string"?u.email_address:undefined);return {...base,authenticated:Boolean(u),...(email?{email:email.trim()}: {})}})()`;
 let response: ChatgptSessionProbe;
 try { response = await evaluateChromePage<ChatgptSessionProbe>(command, target, expression, [origin], signal); }
 catch (error) { if (error instanceof ChatReaderError) throw error; throw new ChatReaderError("provider_unavailable", "The provider session probe failed.", true); }
 try { if (new URL(response.finalUrl).origin !== origin) failure("challenge"); } catch { failure("schema_changed"); }
 if (response.status === 401 || response.status === 419) failure("auth_required");
 if (response.status === 403) failure("challenge");
 if (response.status === 429) throw new ChatReaderError("rate_limited", "The provider rate-limited this sync.", true, parseRetryAfter(response.retryAfter));
 if (response.status >= 500) failure("provider_unavailable", true);
 if (response.status < 200 || response.status >= 300 || !response.contentType.toLowerCase().includes("json")) failure("challenge");
 if (typeof response.authenticated !== "boolean") failure("schema_changed");
 if (!response.authenticated) failure("auth_required");
 return typeof response.email === "string" && response.email.includes("@") ? response.email.toLowerCase() : undefined;
}
function redactConversation(conversation: Conversation, canonicalSourcePath = conversation.sourcePath): Conversation {
 let redactions = conversation.redactions;
 const values: Record<string, string | undefined> = {};
 for (const key of ["title", "sourcePath", "workspacePath", "project", "repository", "repositoryUrl", "repoKey"] as const) {
  const value = key === "sourcePath" ? canonicalSourcePath : conversation[key]; if (typeof value !== "string") continue;
  const redacted = redactSecrets(value); redactions += redacted.count;
  values[key] = key === "title" ? sanitizeTitle(redacted.text) : redacted.text;
 }
 return { ...conversation, ...values, webSourceUrl: canonicalSourcePath, sourceSurface: "web", redactions };
}

export const chatgptReader: ChatReader = {
 provider: "chatgpt", version: "chatgpt-web-v2", liveAcceptanceVerified: true,
 async verifyAccount(command, target, signal) {
  let body: Record<string, unknown> | undefined;
  try { body = record(await chatgptFetch(command, target, "/backend-api/me", signal)); }
  catch (error) { if (!(error instanceof ChatReaderError) || error.code !== "auth_required") throw error; }
  const email = body && stringField(body, "email", "email_address") || await chatgptSessionAccount(command, target, signal);
  if (!email || !email.includes("@")) failure("account_unverified");
  return { account: email.toLowerCase(), workspaces: [] };
 },
 async list(command, target, cursor = "0", signal, archived = false) {
  const offset = Number(cursor); if (!Number.isInteger(offset) || offset < 0) failure("schema_changed");
  const archivedQuery = archived ? "&is_archived=true" : "";
  const body = await chatgptFetch(command, target, `/backend-api/conversations?offset=${offset}&limit=28&order=updated${archivedQuery}`, signal);
  const items = pageItems(body);
  return boundedPage(body, items, "chatgpt", archived, cursor);
 },
 async getConversation(command, target, thread, signal) {
  const value = await chatgptFetch(command, target, `/backend-api/conversation/${encodeURIComponent(thread.id)}`, signal);
  const body = record(value); if (!body || !record(body.mapping) || typeof body.current_node !== "string") failure("schema_changed");
  const parsed = parseChatgptExport([{ ...body, id: thread.id, title: thread.title }], thread.url);
  if (!parsed.length || !parsed[0]!.messages.length) failure("schema_changed");
  return redactConversation(parsed[0]!, thread.url);
 },
};

export const claudeReader: ChatReader = {
 provider: "claude", version: "claude-web-v1", liveAcceptanceVerified: false,
 async verifyAccount(command, target, signal) {
  const value = await claudeFetch(command, target, "/api/organizations", signal);
  const organizations = Array.isArray(value) ? value : record(value)?.organizations;
  if (!Array.isArray(organizations) || !organizations.length) failure("account_unverified");
  const workspaces = organizations.map(record).filter((item): item is Record<string, unknown> => Boolean(item)).map((item) => {
   const id = stringField(item, "uuid", "id"), label = stringField(item, "name", "organization_name", "org_name");
   if (!id || !label || id.length > 512) failure("schema_changed");
   return { id, label };
  });
  const first = record(organizations[0]);
  const account = first && stringField(first, "email", "account_email");
  if (!account || !account.includes("@")) failure("account_unverified");
  return { account: account.toLowerCase(), workspaces };
 },
 async list(command, target, cursor, signal) {
  const match = /^([^:]+):([^:]*)$/u.exec(cursor ?? "");
  if (!match) failure("account_unverified");
  const organizationId = match[1]!, pageCursor = match[2]!;
  const suffix = pageCursor ? `&cursor=${encodeURIComponent(pageCursor)}` : "";
  const body = await claudeFetch(command, target, `/api/organizations/${encodeURIComponent(organizationId)}/chat_conversations?limit=20${suffix}`, signal);
  return bindClaudeOrganization(boundedPage(body, pageItems(body), "claude", false, undefined), organizationId);
 },
 async getConversation(command, target, thread, signal) {
  const organizationId = thread.organizationId;
  if (!organizationId) failure("schema_changed");
  const conversationId = thread.id;
  const value = await claudeFetch(command, target, `/api/organizations/${encodeURIComponent(organizationId)}/chat_conversations/${encodeURIComponent(conversationId)}?tree=True&rendering_mode=messages`, signal);
  const body = record(value); if (!body || !Array.isArray(body.chat_messages ?? body.messages)) failure("schema_changed");
  const parsed = parseClaudeExport([{ ...body, uuid: conversationId, name: thread.title }], thread.url);
  if (!parsed.length || !parsed[0]!.messages.length) failure("schema_changed");
  return redactConversation(parsed[0]!, thread.url);
 },
};

export function candidateReader(provider: ChatProvider): ChatReader | undefined {
 if (provider === "chatgpt") return chatgptReader;
 if (provider === "claude") return claudeReader;
 return undefined;
}

export function normalizeReaderResponse(provider: "chatgpt" | "claude", body: unknown, thread: ChatThread): Conversation {
 const value = record(body); if (!value) failure("schema_changed");
 const parsed = provider === "chatgpt" ? parseChatgptExport([{ ...value, id: thread.id, title: thread.title }], thread.url) : parseClaudeExport([{ ...value, uuid: thread.id, name: thread.title }], thread.url);
 if (!parsed.length || !parsed[0]!.messages.length) failure("schema_changed");
 return redactConversation(parsed[0]!, thread.url);
}
