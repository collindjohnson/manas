import { isPrimaryEvidence, recordVisible } from "./brain/evidence-contract";
import type { Socket } from "node:net";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import type { BrainEngine } from "./engine";
import { resolveConfigFilePath } from "./config";
import { executableCommand } from "./executable";
import { previewAgentInstallation, installAgentSkills, agentInstallationStatus, uninstallAgentSkills, type ManagedAgent } from "./agent-management";
import { manageAgentHooks } from "./agent-hooks";
import { manageAgentMcp } from "./agent-mcp";
import { previewServiceInstallation, previewServiceRemoval, serviceInstallationStatus } from "./service-installation";
import { previewArchiveMigration, readArchiveMigration } from "./archive-migration";
import { loadCanonicalSelection, readMigrationShadow, shadowArchiveMigration } from "./canonical-runtime";
import { isCompiledExecutable } from "./executable";
import { prepareLocalManagerTask, waitForLocalManagerOrigin, markLocalManagerHandoff } from "./local-manager";
import { createOwnerSession, authorizeOwnerSession, revokeOwnerSession, OwnerSessionError } from "./brain/owner-sessions";
import { diagnoseProvider, discoverProviderModels } from "./brain/providers";
import { configureFathom, connectFathom, disconnectFathom, syncFathomNow, type FathomCredentialStore } from "./brain/fathom-management";
import { MacFathomCredentialStore } from "./sources/fathom-keychain";
import { previewManagedSettings, readManagedSettings, updateManagedSettings, type SettingsPatch } from "./brain/settings-management";
import { FathomApiError, FathomClient } from "./sources/fathom";
import { diagnoseBrain } from "./brain/diagnostics";
import { currentProcessingSummary } from "./brain/processing-summary";
import html from "./owner-ui/index.html" with { type: "text" };
import { ownerUiJavascript as javascript } from "./owner-ui/assets";
import { createStorageReader } from "./owner-ui/storage";
import css from "./owner-ui/app.css" with { type: "text" };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const selectedTenantOperations = new Set(["sources.list", "sources.enable"]);
const operations = new Set([
 "retrieval.search", "reasoning.answer", "answers.get", "answers.recent", "answers.feedback", "answers.feedback.reset", "brain_status", "list_pages", "get_page", "put_page", "move_page", "delete_page", "restore_page", "purge_deleted_page", "page_history", "revert_page", "export_brain",
 "sources.filesystem.sync", "sources.local.import", "local-source.list", "local-source.enqueue", "local-source.enable", "local-chat.discover", "local-chat.enqueue",
 "projection.rebuild.enqueue", "projection.embed.enqueue", "brain.backfill",
 "memory.remember", "memory.recall", "memory.correct", "memory.forget", "memory.history",
 "questions.put", "questions.get", "questions.list", "questions.refresh", "questions.delete",
 "maintenance.scan", "maintenance.proposals", "maintenance.dismiss", "maintenance.accept", "entities.reviews", "entities.review.resolve", "entities.resolve", "entities.put", "relationships.query", "relationships.put",
 "skills.list", "skills.resolve", "skills.feedback", "skills.feedback.list", "skills.propose", "skills.optimizer-propose",
 "jobs.list", "jobs.cancel", "jobs.cancel-run", "jobs.retry", "jobs.schedules", "projection.schedule.list", "projection.schedule.update", "projection.schedule.ensure", "execution.list", "execution.status", "execution.cancel",
 "google.accounts.connect", "google.accounts.disconnect", "google.sources.status", "google.sources.enable", "google.sources.sync", "google.sources.schedule",
 "connectors.connect", "connectors.status", "connectors.sync", "connectors.schedule", "connectors.disconnect", "connectors.select-workspace",
 "loops.put", "loops.get", "loops.list", "loops.status", "meetings.prepare", "meetings.get", "reminders.list", "reminders.enqueue", "reminders.owner.list", "reminders.cancel",
 "admin.token.list", "admin.token.create", "admin.token.revoke", "admin.session.list", "admin.session.create", "admin.session.revoke", "admin.dashboard", "admin.directory", "admin.tenants.list", "admin.audit", "admin.audit.page", "sources.list", "sources.enable",
 "admin.user.create", "admin.tenant.create", "admin.brain.create", "admin.membership.grant", "admin.membership.revoke", "admin.group.create", "admin.group.member-add", "admin.group.member-remove", "admin.visibility.grant", "admin.source.register", "admin.oauth-client.create", "admin.oauth-client.revoke",
 "schema.activation.list", "schema.activation.preview", "schema.activation.approve", "schema.activation.apply", "schema.activation.rollback",
 "devices.peers", "devices.preview", "devices.enable", "devices.status", "devices.disable", "backup.verify", "integrity.check", "cache.inspect",
]);
class UiError extends Error {
 readonly retryable = false;
 constructor(readonly code: string, message: string, readonly suggestedFix = "Reload the page or run manas ui open to sign in again.") { super(message); }
}
function body(req: IncomingMessage, signal: AbortSignal): Promise<Record<string, unknown>> {
 if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new UiError("invalid_content_type", "Use application/json.");
 signal.throwIfAborted();
 return new Promise((resolve, reject) => {
  const chunks: Buffer[] = []; let bytes = 0, done = false;
  signal.addEventListener("abort", () => { if (!done) { done = true; chunks.length = 0; reject(new UiError("request_aborted", "Browser request interrupted.")); } }, { once: true });
  req.on("data", (chunk: Buffer) => {
   if (done) return;
   bytes += chunk.length;
   if (bytes > 262144) { done = true; chunks.length = 0; reject(new UiError("request_too_large", "Browser requests are limited to 256 KiB.")); }
   else chunks.push(Buffer.from(chunk));
  });
  req.once("end", () => { if (!done) { done = true; try { const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); resolve(value); } catch { reject(new UiError("invalid_json", "An object request body is required.")); } } });
  req.once("error", (error) => { if (!done) { done = true; reject(error); } });
  req.once("aborted", () => { if (!done) { done = true; reject(new UiError("request_aborted", "Browser request interrupted.")); } });
 });
}
function rawBody(req: IncomingMessage, signal: AbortSignal, limit: number): Promise<Buffer> {
 signal.throwIfAborted();
 return new Promise((resolve, reject) => {
  const chunks: Buffer[] = []; let bytes = 0, done = false;
  signal.addEventListener("abort", () => { if (!done) { done = true; chunks.length = 0; reject(new UiError("request_aborted", "Browser upload interrupted.")); } }, { once: true });
  req.on("data", (chunk: Buffer) => { if (done) return; bytes += chunk.length; if (bytes > limit) { done = true; chunks.length = 0; reject(new UiError("upload_too_large", "Conversation exports are limited to 50 MiB.", "Choose a smaller export file.")); } else chunks.push(Buffer.from(chunk)); });
  req.once("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
  req.once("error", (error) => { if (!done) { done = true; reject(error); } });
  req.once("aborted", () => { if (!done) { done = true; reject(new UiError("request_aborted", "Browser upload interrupted.")); } });
 });
}
function json(res: ServerResponse, value: unknown) {
 const output = JSON.stringify(value);
 if (Buffer.byteLength(output) > 8388608) throw new UiError("response_too_large", "Request fewer results.");
 res.end(output);
}
export interface OwnerUi {
 origin: string;
 bootstrap(): { url: string; expiresAt: string };
 close(): Promise<void>;
}
type PickerKind = "folder" | "file";
type PathPicker = (kind: PickerKind) => Promise<string | undefined>;
const execFileAsync = promisify(execFile);
async function nativePathPicker(kind: PickerKind): Promise<string | undefined> {
 if (process.platform !== "darwin") throw new UiError("native_picker_unavailable", "The native file picker is available only on macOS.", "Use a supported Mac installation to choose local folders and files.");
 const script = kind === "folder" ? 'POSIX path of (choose folder with prompt "Choose a folder to import into Manas")' : 'POSIX path of (choose file with prompt "Choose a file to import into Manas")';
 try { return (await execFileAsync("osascript", ["-e", script], { timeout: 120_000, maxBuffer: 4096 })).stdout.trim() || undefined; }
 catch (error) { const value = error as { code?: string | number; message?: string }; if (String(value.code) === "-128" || value.message?.includes("User canceled")) return undefined; throw new UiError("native_picker_failed", "Manas could not open the native file picker.", "Check that the desktop session is available and try again."); }
}
export async function startOwnerUi(engine: BrainEngine, input: { port?: number; configFilePath?: string; repositoryRoot?: string; storePath?: string; managerExecutable?: string[]; agentHome?: string; pathPicker?: PathPicker; providerFetcher?: typeof fetch; fathom?: { credentials?: FathomCredentialStore; fetcher?: typeof fetch } } = {}): Promise<OwnerUi> {
 const port = input.port ?? 0;
 if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UiError("invalid_ui_port", "Choose a port from zero to 65535.");
 if (!engine.store) throw new UiError("operational_store_required", "Browser administration requires the service operational store.");
 const store = engine.store, {brainId,repositoryId} = await engine.repository.getIdentity();
 const readStorage = createStorageReader(store, {
  storePath: input.storePath, repositoryRoot: engine.repository.root, stateRoot: engine.config.stateRoot, brainId, repositoryId,
 });
 const settingsRuntimePaths = { archiveRoot: engine.repository.root, stateRoot: engine.config.stateRoot, launchAgentPath: engine.config.launchAgentPath };
 let origin = "", closed = false;
 let closing: Promise<void> | undefined;
 const sockets = new Set<Socket>();
 const tenantSelections = new Map<string, string>();
 let syncAllQueueing = false;
 const tickets = new Map<string, number>(), active = new Set<AbortController>(), completions = new Set<Promise<void>>();
 const cookieName = "manas_owner_" + digest(brainId).slice(0, 16);
 const server = createServer(async (req, res) => {
  const abort = new AbortController(); active.add(abort);
  let ownsSyncAllQueue = false;
  let finish!: () => void; const completion = new Promise<void>((resolve) => { finish = resolve; }); completions.add(completion);
  req.once("aborted", () => abort.abort());
  res.once("close", () => { if (!res.writableEnded) abort.abort(); });
  res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  try {
   if (closed || req.headers.host !== new URL(origin).host || req.headers["x-forwarded-host"] || req.headers["x-forwarded-proto"]) throw new UiError("invalid_host", "Browser host is not authorized.");
   if (req.headers.origin && req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") throw new UiError("invalid_origin", "Cross-origin browser access is not authorized.");
   const requestUrl = new URL(req.url ?? "/", origin);
   if (requestUrl.origin !== origin) throw new UiError("invalid_host", "Browser request target is not authorized.");
   if (req.method === "GET" && ["/", "/app.js", "/app.css"].includes(requestUrl.pathname)) {
    if (requestUrl.pathname === "/") { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); }
    else if (requestUrl.pathname === "/app.js") { res.setHeader("Content-Type", "text/javascript; charset=utf-8"); res.end(javascript); }
    else { res.setHeader("Content-Type", "text/css; charset=utf-8"); res.end(css); }
    return;
   }
   if (req.method !== "POST" || req.headers.origin !== origin) throw new UiError("invalid_request", "Use the same-origin browser interface.");
   const isImportUpload = req.url === "/api/import-upload";
   const value = isImportUpload ? {} : await body(req, abort.signal);
   if (req.url === "/api/login") {
    const ticket = typeof value.ticket === "string" ? value.ticket : "";
    const expiry = tickets.get(digest(ticket)); tickets.delete(digest(ticket));
    if (!expiry || expiry <= Date.now()) throw new OwnerSessionError();
    const session = await createOwnerSession(store, brainId, origin);
    res.setHeader("Set-Cookie", cookieName + "=" + session.id + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800");
    json(res, { ok: true, data: { csrf: session.csrf, expiresAt: session.absoluteExpiresAt } }); return;
   }
   const cookie = (req.headers.cookie ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(cookieName + "="));
   if (cookie.length !== 1) throw new OwnerSessionError();
   const sessionId = cookie[0]!.slice(cookieName.length + 1), csrf = String(req.headers["x-manas-csrf"] ?? "");
   await authorizeOwnerSession(store, brainId, origin, sessionId, csrf);
   if (req.url === "/api/logout") {
    await revokeOwnerSession(store, brainId, sessionId);
    tenantSelections.delete(sessionId);
    res.setHeader("Set-Cookie", cookieName + "=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    json(res, { ok: true, data: { signedOut: true } }); return;
   }
   const selectedTenantId = tenantSelections.get(sessionId) ?? "local";
   const context = { scope: "admin" as const, principal: "owner-browser", tenantId: "local", brainId, signal: abort.signal };
   const adminContext = { ...context, tenantId: selectedTenantId };
   const systemContext = context;
   const fathom = { store, stateRoot: engine.config.stateRoot, ...(input.fathom?.credentials ? { credentials: input.fathom.credentials } : {}), ...(input.fathom?.fetcher ? { fetcher: input.fathom.fetcher } : {}) };
   let data: unknown, managerHandoffId: string | undefined;
   if (req.url === "/api/admin/tenants") {
    data = { tenants: await engine.operations.execute(systemContext, "admin.tenants.list", {}), selectedTenantId };
   } else if (req.url === "/api/admin/tenant/select") {
    if (typeof value.tenantId !== "string") throw new UiError("invalid_tenant_selection", "Choose a tenant to manage.");
    const tenants = await engine.operations.execute(systemContext, "admin.tenants.list", {}) as Array<{ id: string; name: string }>;
    const selected = tenants.find((tenant) => tenant.id === value.tenantId);
    if (!selected) throw new UiError("tenant_unavailable", "That tenant is not available in this installation.", "Refresh Settings and choose an available tenant.");
    tenantSelections.set(sessionId, selected.id); data = { tenant: selected };
   } else if (req.url === "/api/import-upload") {
    if (req.headers["content-type"] !== "application/octet-stream") throw new UiError("invalid_upload_type", "Choose a ZIP or JSON conversation export.");
    const provider = req.headers["x-manas-import-provider"];
    const filename = basename(String(req.headers["x-manas-import-filename"] ?? "")).toLowerCase();
    if (provider !== "chatgpt" && provider !== "claude" || !/\.(zip|json)$/u.test(filename)) throw new UiError("invalid_export_selection", "Choose a ChatGPT or Claude ZIP or JSON export.", "Check the provider and export file type.");
    const length = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(length) && length > 50 * 1024 * 1024) throw new UiError("upload_too_large", "Conversation exports are limited to 50 MiB.", "Choose a smaller export file.");
    const bytes = await rawBody(req, abort.signal, 50 * 1024 * 1024);
    if (!bytes.length) throw new UiError("empty_upload", "The selected export file is empty.", "Choose a valid ZIP or JSON export.");
    const staging = join(engine.config.stateRoot, "owner-imports");
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await chmod(staging, 0o700);
    const path = join(staging, randomBytes(16).toString("hex") + (filename.endsWith(".zip") ? ".zip" : ".json"));
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    try {
     const job = await engine.operations.execute(context, "local-source.enqueue", { kind: "export", path, provider, idempotencyKey: randomBytes(16).toString("hex") }) as { id?: string };
     if (!job.id) throw new Error("export import job was not queued");
     await store.query("UPDATE brain_jobs SET payload=jsonb_set(payload,'{stagedUpload}','true'::jsonb,true),updated_at=now() WHERE id=$1 AND tenant_id='local' AND type='local-source-sync'", [job.id]);
     data = { id: job.id, type: "local-source-sync", status: "pending" };
    } catch (error) { await rm(path, { force: true }); throw error; }
   } else if (req.url === "/api/sync") {
    while (syncAllQueueing) await new Promise((resolve) => setTimeout(resolve, 25));
    syncAllQueueing = true;
    ownsSyncAllQueue = true;
    const activeJob = await store.query<{ activity_run_id: string }>("SELECT payload->>'activityRunId' AS activity_run_id FROM brain_jobs WHERE tenant_id='local' AND status IN ('pending','running') AND payload->>'activityRunId' IS NOT NULL ORDER BY created_at DESC LIMIT 1");
    if (activeJob[0]) {
     const existingRunId = activeJob[0].activity_run_id;
     const existingJobs = await store.query<{ id: string; type: string; status: string }>("SELECT id,type,status FROM brain_jobs WHERE tenant_id='local' AND status IN ('pending','running') AND payload->>'activityRunId'=$1 ORDER BY created_at", [existingRunId]);
     const names: Record<string, string> = { "fathom-source-sync": "Fathom", "fathom-recording-download": "Fathom recordings", "google-source-sync": "Google", "chat-source-sync": "Web chat", "local-source-sync": "Local sources", "local-chat-sync": "Local coding sessions" };
     data = { results: existingJobs.map((job) => ({ source: names[job.type] ?? "Connected source", status: "queued", jobId: job.id })), queued: existingJobs.length, failed: 0, skipped: 0, activityRunId: existingRunId, resumed: true };
    } else {
    const activityRunId = randomBytes(16).toString("hex");
    const work: Array<{ source: string; run: () => Promise<unknown> }> = [];
    const outcomes: Array<{ source: string; status: "queued" | "failed" | "skipped"; jobId?: string; reason?: string }> = [];
    try {
     const google = await engine.operations.execute(context, "google.sources.status", {}) as { sources?: Array<{ id: string; revision: string; enabled: boolean; boundary?: { service?: string } }> };
     for (const source of google.sources ?? []) if (source.enabled) work.push({ source: source.boundary?.service ?? "Google", run: () => engine.operations.execute(context, "google.sources.sync", { id: source.id, expectedRevision: source.revision, idempotencyKey: randomBytes(16).toString("hex") }) });
    } catch { outcomes.push({ source: "Google", status: "failed", reason: "Could not read Google connection status." }); }
    try {
     const chats = await engine.operations.execute(context, "connectors.status", {}) as { connections?: Array<{ provider: string; readerSupport?: string }> };
     for (const connection of chats.connections ?? []) if (connection.readerSupport === "supported") work.push({ source: connection.provider, run: () => engine.operations.execute(context, "connectors.sync", { provider: connection.provider, full: true }) });
    } catch { outcomes.push({ source: "Web chat", status: "failed", reason: "Could not read web chat connection status." }); }
    if (process.platform !== "darwin" && !input.fathom?.credentials) outcomes.push({ source: "Fathom", status: "failed", reason: "Fathom credential storage is available only through macOS Keychain." });
    else try { await (input.fathom?.credentials ?? new MacFathomCredentialStore()).get(); work.push({ source: "Fathom", run: () => syncFathomNow(fathom) }); }
    catch (error) { if ((error as { code?: string }).code !== "credential_not_found") outcomes.push({ source: "Fathom", status: "failed", reason: "Fathom credentials need attention in Connections." }); }
    try {
     const local = await engine.operations.execute(context, "local-source.list", {}) as { sources?: Array<{ id: string; kind: "folder" | "file"; path?: string; filePaths?: string[]; format?: string; canSync: boolean; enabled?: boolean }> };
     for (const source of local.sources ?? []) {
      if (source.enabled === false) { outcomes.push({ source: source.id, status: "skipped", reason: "Ingestion is paused for this source." }); continue; }
      const paths = source.kind === "folder" ? (source.path ? [source.path] : []) : source.filePaths ?? [];
      if (!source.canSync || !paths.length) { outcomes.push({ source: source.id, status: "failed", reason: "Choose this local source again in Connections before refreshing it." }); continue; }
      for (const path of paths) {
       if (!path.startsWith("/")) { outcomes.push({ source: source.id, status: "failed", reason: "The saved local path is unavailable. Choose it again in Connections." }); continue; }
       const label = source.kind === "folder" ? source.id + " (folder)" : source.id + " · " + basename(path);
       const input = { kind: source.kind, path, ...(source.kind === "file" ? { format: source.format } : {}), sourceId: source.id, idempotencyKey: randomBytes(16).toString("hex") };
       work.push({ source: label, run: () => engine.operations.execute(context, "local-source.enqueue", input) });
      }
     }
    } catch { outcomes.push({ source: "Local sources", status: "failed", reason: "Could not read saved local sources. Review Connections and try again." }); }
    try {
     const localChats = await engine.operations.execute(context, "local-chat.discover", {}) as { providers?: Array<{ provider: string; count: number }> };
     for (const provider of localChats.providers ?? []) if (provider.count > 0) {
      const queued = await engine.operations.execute(context, "local-chat.enqueue", { provider: provider.provider, idempotencyKey: randomBytes(16).toString("hex") }) as { id?: string };
      outcomes.push({ source: provider.provider + " local sessions", status: "queued", ...(queued.id ? { jobId: queued.id } : {}) });
     }
    } catch { outcomes.push({ source: "Local coding sessions", status: "failed", reason: "Could not scan local coding sessions. Review Connections and try again." }); }
    await Promise.all(work.map(async (item) => {
     try { const queued = await item.run() as { id?: string; jobId?: string }; outcomes.push({ source: item.source, status: "queued", ...(queued.jobId || queued.id ? { jobId: queued.jobId ?? queued.id } : {}) }); }
     catch (error) { const code = (error as { code?: string }).code; outcomes.push({ source: item.source, status: "failed", reason: code === "reader_not_implemented" ? "This source does not support sync yet." : code === "auth_required" ? "Sign in to this source, then try again." : "Could not start this source sync." }); }
    }));
    const jobIds = outcomes.flatMap((item) => item.status === "queued" && item.jobId ? [item.jobId] : []);
    if (jobIds.length) await Promise.all(jobIds.map((id) => store.query("UPDATE brain_jobs SET payload=payload||jsonb_build_object('activityRunId',$2::text),updated_at=now() WHERE tenant_id='local' AND id=$1", [id, activityRunId])));
    data = { results: outcomes, queued: outcomes.filter((item) => item.status === "queued").length, failed: outcomes.filter((item) => item.status === "failed").length, skipped: outcomes.filter((item) => item.status === "skipped").length, ...(jobIds.length ? { activityRunId } : {}) };
    }
   } else if (req.url === "/api/capabilities") {
    const pickerAvailable = process.platform === "darwin" || Boolean(input.pathPicker);
    const fathomCredentialsAvailable = process.platform === "darwin" || Boolean(input.fathom?.credentials);
    const serviceAvailable = process.platform === "darwin" && isCompiledExecutable(Bun.main);
    const managerAvailable = Boolean(input.configFilePath && input.repositoryRoot && input.storePath);
    data = { actions: [
     { id: "fathom.connect", label: "Connect Fathom", available: fathomCredentialsAvailable, ...(fathomCredentialsAvailable ? {} : { reason: "Fathom credentials require macOS Keychain." }) },
     { id: "local-source.choose", label: "Choose a local folder or file", available: pickerAvailable, ...(pickerAvailable ? {} : { reason: "The native file chooser is available in the macOS app." }) },
     { id: "local-manager.run", label: "Run offline maintenance", available: managerAvailable, ...(managerAvailable ? {} : { reason: "The running service did not provide its configuration, brain, and store paths." }) },
     { id: "service.manage", label: "Install or update the background service", available: serviceAvailable, ...(serviceAvailable ? {} : { reason: process.platform !== "darwin" ? "LaunchAgent management requires macOS." : "Open Settings from the installed Manas release to manage its background service." }) },
    ] };
   } else if (req.url === "/api/connections/summary") {
    const [fathomResult, googleResult, chatResult, localResult, snapshotResult] = await Promise.allSettled([
     engine.operations.execute(context, "fathom.status", {}),
     engine.operations.execute(context, "google.sources.status", {}),
     engine.operations.execute(context, "connectors.status", {}),
     engine.operations.execute(context, "local-source.list", {}),
     engine.repository.snapshot(),
    ]);
    const pages = snapshotResult.status === "fulfilled" ? snapshotResult.value.pages.filter((page) => !page.deleted && recordVisible(page, context) && isPrimaryEvidence(page)) : [];
    const connections: Array<Record<string, unknown>> = [];
    const credentialStore = input.fathom?.credentials ?? new MacFathomCredentialStore();
    let credentialState: "connected" | "missing" | "needs_attention" | "unsupported" = process.platform === "darwin" || input.fathom?.credentials ? "missing" : "unsupported";
    try { await credentialStore.get(); credentialState = "connected"; }
    catch (error) { if ((error as { code?: string }).code !== "credential_not_found") credentialState = process.platform === "darwin" || input.fathom?.credentials ? "needs_attention" : "unsupported"; }
    const fathomConnected = credentialState === "connected";
    const fathom = fathomResult.status === "fulfilled" ? fathomResult.value as { schedule?: { enabled?: boolean; nextRunAt?: string } | null; lastJob?: { status?: string; updated_at?: string; last_error?: string | null } | null; downloads?: Record<string, { count: number }> } : undefined;
    const fathomPages = snapshotResult.status === "fulfilled" ? pages.filter((page) => page.source?.type.startsWith("fathom:")).length : null;
    connections.push({ id: "fathom", name: "Fathom", kind: "meetings", health: fathomResult.status === "rejected" ? "unavailable" : credentialState === "unsupported" ? "unavailable" : fathomConnected ? fathom?.lastJob?.status === "failed" ? "needs_attention" : "connected" : "not_connected", connected: fathomConnected, importedCount: fathomPages, lastSuccessAt: fathom?.lastJob?.status === "complete" ? fathom.lastJob.updated_at ?? null : null, latestWork: fathomResult.status === "rejected" ? "unavailable" : fathom?.lastJob?.status ?? "not_started", nextRunAt: fathom?.schedule?.enabled ? fathom.schedule.nextRunAt ?? null : null, scheduleEnabled: fathom?.schedule?.enabled ?? false, unresolvedFailures: fathom?.downloads?.failed?.count ?? 0 });
    if (googleResult.status === "fulfilled") {
     const google = googleResult.value as { sources?: Array<{ id: string; boundary: { accountEmail?: string; service?: string }; enabled: boolean; accountConnected: boolean; running: boolean; lastSuccessAt: string | null; lastError: string | null; schedule?: { enabled: boolean; nextRunAt: string; intervalSeconds: number } | null; phase: string }> };
     for (const source of google.sources ?? []) {
      const count = snapshotResult.status === "fulfilled" ? pages.filter((page) => page.source?.type === "google:" + source.boundary.service && page.source?.provenance?.metadata?.accountEmail === source.boundary.accountEmail).length : null;
      connections.push({ id: "google:" + source.id, name: (source.boundary.accountEmail ?? "Google") + " · " + (source.boundary.service ?? "source"), kind: "google", health: !source.accountConnected ? "needs_attention" : source.lastError ? "needs_attention" : source.running ? "syncing" : source.enabled ? "connected" : "paused", connected: source.accountConnected, importedCount: count, lastSuccessAt: source.lastSuccessAt, latestWork: source.phase, nextRunAt: source.schedule?.enabled ? source.schedule.nextRunAt : null, scheduleEnabled: source.schedule?.enabled ?? false, unresolvedFailures: source.lastError && source.lastError !== "account_disconnected" ? 1 : 0 });
     }
    }
    if (chatResult.status === "fulfilled") {
     const chat = chatResult.value as { connections?: Array<{ id: string; provider: string; health: string; account_label?: string | null; workspace_label?: string | null; readerSupport: string; last_success_at?: string | null; latest_run_status?: string | null; latest_run_imported?: number | null; latest_run_error?: string | null; unresolved_failures?: number; scheduled?: boolean; next_run_at?: string | null }>; providerSupport?: Record<string, string> };
     for (const [provider, support] of Object.entries(chat.providerSupport ?? {})) {
      const item = chat.connections?.find((connection) => connection.provider === provider);
      const importedCount = item && snapshotResult.status === "fulfilled" ? pages.filter((page) => page.source?.provenance?.metadata?.connectionId === item.id).length : snapshotResult.status === "fulfilled" && !item ? 0 : null;
      connections.push({ id: "chat:" + provider, name: (provider[0]?.toUpperCase() ?? "") + provider.slice(1), kind: "web_chat", health: item?.health ?? "not_connected", connected: Boolean(item), readerSupport: item?.readerSupport ?? support, importedCount, latestImportCount: item?.latest_run_imported ?? null, lastSuccessAt: item?.last_success_at ?? null, latestWork: item?.latest_run_status ?? "not_started", nextRunAt: item?.scheduled ? item.next_run_at ?? null : null, scheduleEnabled: item?.scheduled ?? false, unresolvedFailures: item?.unresolved_failures ?? 0, ...(item?.latest_run_error ? { hasRecentError: true } : {}) });
     }
    }
    if (localResult.status === "fulfilled") {
     const local = localResult.value as { sources?: Array<{ id: string; kind: string; enabled: boolean; itemCount: number; lastImportedAt: string | null; canSync: boolean }> };
     for (const source of local.sources ?? []) connections.push({ id: "local:" + source.id, name: source.id, kind: source.kind, health: source.canSync ? source.enabled ? "ready" : "paused" : "needs_attention", connected: source.canSync, importedCount: source.itemCount, lastSuccessAt: source.lastImportedAt, latestWork: "idle", nextRunAt: null, scheduleEnabled: false, unresolvedFailures: 0 });
    }
    if (googleResult.status === "rejected") connections.push({ id: "google", name: "Google sources", kind: "google", health: "unavailable", connected: false, latestWork: "unavailable", scheduleEnabled: false, unresolvedFailures: 0 });
    if (chatResult.status === "rejected") connections.push({ id: "chat", name: "Web chats", kind: "web_chat", health: "unavailable", connected: false, latestWork: "unavailable", scheduleEnabled: false, unresolvedFailures: 0 });
    if (localResult.status === "rejected") connections.push({ id: "local", name: "Local sources", kind: "local", health: "unavailable", connected: false, latestWork: "unavailable", scheduleEnabled: false, unresolvedFailures: 0 });
    data = { connections, details: {
     fathom: fathomResult.status === "fulfilled" ? { ...fathom as object, credentialState, connected: fathomConnected, meetingsImported: fathomPages } : { connected: false, credentialState: "needs_attention", meetingsImported: fathomPages, unavailable: true },
     google: googleResult.status === "fulfilled" ? googleResult.value : { sources: [], unavailable: true },
     chat: chatResult.status === "fulfilled" ? chatResult.value : { connections: [], providerSupport: {}, unavailable: true },
     local: localResult.status === "fulfilled" ? localResult.value : { sources: [], unavailable: true },
    } };
   } else if (req.url === "/api/fathom/status") {
    const credentials = input.fathom?.credentials ?? new MacFathomCredentialStore();
    let credentialState: "connected" | "missing" | "needs_attention" | "unsupported" = process.platform === "darwin" || input.fathom?.credentials ? "missing" : "unsupported";
    if (process.platform === "darwin" || input.fathom?.credentials) try { await credentials.get(); credentialState = "connected"; }
    catch (error) { if ((error as { code?: string }).code !== "credential_not_found") credentialState = "needs_attention"; }
    const status = await engine.operations.execute(context, "fathom.status", {});
    const snapshot = await engine.repository.snapshot();
    const meetingsImported = snapshot.pages.filter((page) => !page.deleted && page.source?.type.startsWith("fathom:")).length;
    data = { ...status as object, credentialState, connected: credentialState === "connected", meetingsImported };
   } else if (req.url === "/api/agents") {
    const agent = value.agent, action = value.action;
    const capture = value.capture === true, write = value.write === true;
    const visibility = value.visibility === undefined ? (capture ? ["personal"] : []) : value.visibility;
    if ((agent !== "codex" && agent !== "claude-code") || !["status", "preview", "install", "uninstall"].includes(String(action)) || (value.capture !== undefined && typeof value.capture !== "boolean") || (value.write !== undefined && typeof value.write !== "boolean") || !Array.isArray(visibility) || visibility.length > 32 || visibility.some((label) => typeof label !== "string" || !label.trim() || label.length > 128)) throw new UiError("invalid_agent_request", "Choose a supported agent and valid installation settings.", "Review the agent choices and try again.");
    const configPath = await resolveConfigFilePath({ ...(input.configFilePath ? { filePath: input.configFilePath } : {}) });
    if (!configPath) throw new UiError("agent_config_unavailable", "Manas cannot locate the active configuration file for this installation.", "Set up a configuration file, then reopen Settings.");
    const home = input.agentHome ?? homedir();
    const options = { agent: agent as ManagedAgent, home, stateRoot: engine.config.stateRoot };
    const entrypoint = import.meta.path.endsWith("owner-ui.ts") ? join(import.meta.dir, "cli.ts") : import.meta.path;
    const managed = { ...options, configPath, executable: executableCommand({ execPath: process.execPath, bunPath: Bun.which("bun") ?? undefined, entrypoint }), capture, write, visibility: visibility as string[] };
    if (action === "status") {
     const [skills, hooks, mcp] = await Promise.all([agentInstallationStatus(options), manageAgentHooks(managed, "status"), manageAgentMcp(managed, "status")]);
     data = { skills, hooks, mcp };
    } else if (action === "preview") {
     const [skills, hooks, mcp] = await Promise.all([previewAgentInstallation(options), manageAgentHooks(managed, "preview"), manageAgentMcp(managed, "preview")]);
     data = { skills, hooks, mcp };
    } else if (action === "install") {
     const [skillPreview, hookPreview, mcpPreview] = await Promise.all([previewAgentInstallation(options), manageAgentHooks({ ...managed, capture: false }, "preview"), manageAgentMcp(managed, "preview")]);
     if (skillPreview.files.some((file) => file.action === "conflict") || hookPreview.ownershipConflict || mcpPreview.action === "conflict") throw new UiError("agent_install_conflict", "Manas found an existing file or connection it does not own, so it stopped before changing this agent.", "Review the installation preview and resolve the listed conflict first.");
     const skills = await installAgentSkills(options);
     const hooks = await manageAgentHooks(managed, "install");
     const mcp = await manageAgentMcp(managed, "install");
     data = { skills, hooks, mcp };
    } else {
     const skills = await uninstallAgentSkills(options);
     const hooks = await manageAgentHooks(managed, "uninstall");
     const mcp = await manageAgentMcp(managed, "uninstall");
     data = { skills, hooks, mcp };
    }
   } else if (req.url === "/api/fathom/preview") {
    if (typeof value.apiKey !== "string" || !value.apiKey.trim()) throw new UiError("invalid_fathom_key", "Enter a Fathom API key to preview meetings.", "Check the key and try again.");
    try { const page = await new FathomClient(value.apiKey.trim(), input.fathom?.fetcher).meetings(); data = { meetingsListed: page.items.length, hasMore: Boolean(page.next_cursor) }; }
    catch (error) {
     if (error instanceof FathomApiError && [401, 403].includes(error.status)) throw new UiError("fathom_api_key_rejected", "Fathom rejected this key.", "Check the key and confirm it has access to your meetings, then try again.");
     if (error instanceof FathomApiError && error.status === 429) throw new UiError("fathom_rate_limited", "Fathom is rate limiting this preview.", "Wait briefly, then try again.");
     throw new UiError("fathom_preview_failed", "Manas could not preview Fathom meetings.", "Check the network connection and try again.");
    }
   } else if (req.url === "/api/fathom/connect") {
    if (typeof value.apiKey !== "string" || typeof value.initialImport !== "boolean" || typeof value.dailySync !== "boolean" || typeof value.downloadRecordings !== "boolean") throw new UiError("invalid_fathom_setup", "Complete the Fathom key and import choices.", "Check each Fathom setup field and try again.");
    try { data = await connectFathom(fathom, { apiKey: value.apiKey, initialImport: value.initialImport, dailySync: value.dailySync, downloadRecordings: value.downloadRecordings }); }
    catch (error) {
     if (error instanceof FathomApiError && ([401, 403].includes(error.status) || error.code === "invalid_api_key")) throw new UiError("fathom_api_key_rejected", "Fathom rejected this key.", "Check the key and confirm it has access to your meetings, then try again.");
     if (error instanceof FathomApiError && error.status === 429) throw new UiError("fathom_rate_limited", "Fathom is rate limiting this connection check.", "Wait briefly, then try again.");
     if (error instanceof FathomApiError) throw new UiError("fathom_connection_failed", "Manas could not validate the Fathom connection.", error.retryable ? "Check the network connection and try again." : "Check the key and Fathom account access.");
     throw new UiError("fathom_keychain_failed", "Manas could not save the Fathom key in macOS Keychain.", "Unlock the login Keychain and try again.");
    }
   } else if (req.url === "/api/fathom/sync") {
    try { data = await syncFathomNow(fathom); }
    catch (error) { throw new UiError("fathom_sync_unavailable", "Manas could not start a Fathom sync.", (error as { code?: string }).code === "credential_not_found" ? "Reconnect Fathom and try again." : "Unlock the login Keychain and try again."); }
   } else if (req.url === "/api/fathom/settings") {
    if (typeof value.dailySync !== "boolean" && typeof value.downloadRecordings !== "boolean") throw new UiError("invalid_fathom_settings", "Choose a Fathom schedule or recording preference.", "Change one setting and try again.");
    data = await configureFathom(fathom, { ...(typeof value.dailySync === "boolean" ? { dailySync: value.dailySync } : {}), ...(typeof value.downloadRecordings === "boolean" ? { downloadRecordings: value.downloadRecordings } : {}) });
   } else if (req.url === "/api/fathom/disconnect") {
    data = await disconnectFathom(fathom);
   } else if (req.url === "/api/choose-path") {
    if (value.kind !== "folder" && value.kind !== "file") throw new UiError("invalid_picker_kind", "Choose a folder or file.");
    data = { path: await (input.pathPicker ?? nativePathPicker)(value.kind as PickerKind) ?? null, supported: process.platform === "darwin" || Boolean(input.pathPicker) };
   } else if (req.url === "/api/service/status" || req.url === "/api/service/removal-preview" || req.url === "/api/service/installation-preview") {
    if (process.platform !== "darwin") throw new UiError("unsupported_platform", "Service installation management requires macOS LaunchAgent support.", "Use Settings on the supported Mac that owns this service.");
    if (req.url === "/api/service/status") data = await serviceInstallationStatus(engine.config);
    else if (req.url === "/api/service/removal-preview") data = await previewServiceRemoval(engine.config);
    else {
     if (!input.configFilePath || !input.repositoryRoot || !input.storePath) throw new UiError("service_install_context_unavailable", "The running service cannot resolve its installation paths.", "Reopen Manas from its configured installation.");
     const preview = await previewServiceInstallation(engine.config, { installedBinary: process.execPath, configPath: input.configFilePath, repositoryRoot: input.repositoryRoot, storePath: input.storePath });
     const status = await serviceInstallationStatus(engine.config), compiled = isCompiledExecutable(Bun.main);
     const canApply = compiled && !preview.conflict && (!status.loaded || status.owned);
     data = { ...preview, canApply, loaded: status.loaded, reason: !compiled ? "Open Settings from the installed Manas release to manage its background service." : preview.conflict ? "This service file is edited or is not owned by Manas, so Manas will preserve it." : status.loaded && !status.owned ? "An unowned service is already running; Manas will not replace it." : undefined };
    }
   } else if (req.url === "/api/migration/preview") {
    if (typeof value.sourcePath !== "string" || !value.sourcePath.startsWith("/") || typeof value.targetParent !== "string" || !value.targetParent.startsWith("/") || typeof value.directoryName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/u.test(value.directoryName) || value.directoryName === "." || value.directoryName === "..") throw new UiError("invalid_migration_preview", "Choose a source archive, destination folder, and simple brain name.", "Choose both folders and use letters, numbers, spaces, dots, underscores, or dashes in the name.");
    try {
     const receipt = await previewArchiveMigration(value.sourcePath, join(value.targetParent, value.directoryName), engine.config.stateRoot);
     data = { id: receipt.id, status: receipt.status, source: receipt.source, target: receipt.target, sourceFiles: receipt.files.length, pages: receipt.files.filter((file) => file.id).length, bytes: receipt.files.reduce((total, file) => total + file.bytes, 0), copied: receipt.copied.length, commit: receipt.commit };
    } catch {
     throw new UiError("migration_preview_failed", "Manas could not prepare this archive migration.", "Keep the source, destination, and operational data in separate folders. Choose a new empty destination and preview again.");
    }
   } else if (req.url === "/api/migration/status") {
    if (typeof value.migrationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.migrationId)) throw new UiError("invalid_migration_id", "Choose a valid migration to inspect.");
    const receipt = await readArchiveMigration(engine.config.stateRoot, value.migrationId);
    const [shadow, selection] = await Promise.all([readMigrationShadow(engine.config, receipt.id), loadCanonicalSelection(engine.config)]);
    data = { id: receipt.id, status: receipt.status, source: receipt.source, target: receipt.target, sourceFiles: receipt.files.length, pages: receipt.files.filter((file) => file.id).length, copied: receipt.copied.length, commit: receipt.commit, shadow, selection: selection ? { mode: selection.mode, migrationId: selection.migrationId, baseCommit: selection.baseCommit, selectedAt: selection.selectedAt } : undefined };
   } else if (req.url === "/api/migration/shadow") {
    if (typeof value.migrationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.migrationId) || !Array.isArray(value.queries) || value.queries.length < 1 || value.queries.length > 100 || value.queries.some((query) => typeof query !== "string")) throw new UiError("invalid_migration_shadow", "Enter one to 100 search questions to compare.");
    try { data = await shadowArchiveMigration(engine.config, value.migrationId, value.queries as string[]); }
    catch { throw new UiError("migration_shadow_failed", "Manas could not compare search results for this migration.", "Confirm the archive copy is verified and the destination brain has not changed, then try again."); }
   } else if (req.url === "/api/local-manager/prepare") {
    if (!input.configFilePath || !input.repositoryRoot || !input.storePath) throw new UiError("maintenance_context_unavailable", "Manas cannot resolve the active configuration, brain, and operational store for maintenance.", "Start the service with its installed configuration and try again.");
    const configPath = await resolveConfigFilePath({ filePath: input.configFilePath });
    if (!configPath) throw new UiError("maintenance_config_unavailable", "The active configuration file cannot be resolved.", "Reopen Manas from its configured installation.");
    let approved;
    if (value.kind === "backup.create") {
     if (typeof value.destinationParent !== "string" || typeof value.directoryName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/u.test(value.directoryName) || value.directoryName === "." || value.directoryName === "..") throw new UiError("invalid_maintenance_request", "Choose a destination folder and a simple backup name.", "Select a folder and use letters, numbers, spaces, dots, underscores, or dashes in the name.");
     approved = { kind: "backup.create" as const, repositoryRoot: input.repositoryRoot, storePath: input.storePath, destination: join(value.destinationParent, value.directoryName) };
    } else if (value.kind === "backup.restore") {
     if (typeof value.backupPath !== "string" || typeof value.destinationParent !== "string" || typeof value.directoryName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/u.test(value.directoryName) || value.directoryName === "." || value.directoryName === "..") throw new UiError("invalid_maintenance_request", "Choose a backup, destination folder, and new installation name.", "Select both folders and use a simple new installation name.");
     approved = { kind: "backup.restore" as const, backupPath: value.backupPath, destination: join(value.destinationParent, value.directoryName) };
    } else if (value.kind === "service.restart") {
     approved = { kind: "service.restart" as const };
    } else if (value.kind === "service.stop") {
     if (process.platform !== "darwin") throw new UiError("unsupported_platform", "Service controls require macOS service management.", "Use the supported Mac installation that owns this service.");
     approved = { kind: "service.stop" as const };
    } else if (value.kind === "service.install") {
     if (process.platform !== "darwin" || !isCompiledExecutable(Bun.main) || !input.configFilePath || !input.repositoryRoot || !input.storePath) throw new UiError("service_install_unavailable", "Service installation requires the installed Manas release on macOS.", "Open Settings from the installed Manas release and try again.");
     if (typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(value.fingerprint)) throw new UiError("invalid_service_preview", "Review the current service preview before applying it.");
     const target = { installedBinary: process.execPath, configPath: input.configFilePath, repositoryRoot: input.repositoryRoot, storePath: input.storePath };
     const [preview, status] = await Promise.all([previewServiceInstallation(engine.config, target), serviceInstallationStatus(engine.config)]);
     if (preview.conflict || preview.fingerprint !== value.fingerprint || status.loaded && !status.owned) throw new UiError("stale_service_preview", "The service changed after preview, or Manas cannot verify its ownership.", "Refresh the preview and review it before applying the service change.");
     approved = { kind: "service.install" as const, binary: process.execPath, fingerprint: value.fingerprint };
    } else if (value.kind === "service.uninstall") {
     if (process.platform !== "darwin") throw new UiError("unsupported_platform", "Service removal requires macOS LaunchAgent management.", "Use the supported Mac installation that owns this service.");
     approved = { kind: "service.uninstall" as const };
    } else if (value.kind === "migration.resume") {
     if (typeof value.migrationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.migrationId)) throw new UiError("invalid_migration_id", "Choose a valid migration to continue.");
     const receipt = await readArchiveMigration(engine.config.stateRoot, value.migrationId);
     if (receipt.status === "verified") throw new UiError("migration_already_verified", "This archive is already copied and verified.", "Review search results or continue to activation.");
     approved = { kind: "migration.resume" as const, migrationId: receipt.id };
    } else if (value.kind === "migration.activate") {
     if (typeof value.migrationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.migrationId) || typeof value.expectedCommit !== "string" || !/^[a-f0-9]{40,64}$/u.test(value.expectedCommit) || typeof value.acceptShadowDifferences !== "boolean") throw new UiError("invalid_migration_activation", "Review the current verified migration and search comparison before switching.");
     const receipt = await readArchiveMigration(engine.config.stateRoot, value.migrationId);
     if (receipt.status !== "verified" || receipt.commit !== value.expectedCommit) throw new UiError("stale_migration_preview", "The verified archive changed after this review.", "Refresh migration status and compare the current search results again.");
     const shadow = await readMigrationShadow(engine.config, receipt.id);
     if (!shadow || shadow.commit !== value.expectedCommit || !shadow.queries.length) throw new UiError("migration_comparison_required", "Compare search results for this verified archive before switching.", "Return to Settings and run Compare search results.");
     if (!shadow.equal && !value.acceptShadowDifferences) throw new UiError("migration_differences_not_accepted", "Search results differ for this archive.", "Review the differences and explicitly accept them before switching.");
     approved = { kind: "migration.activate" as const, migrationId: receipt.id, expectedCommit: value.expectedCommit, acceptShadowDifferences: value.acceptShadowDifferences };
    } else if (value.kind === "migration.rollback") {
     if (typeof value.migrationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value.migrationId)) throw new UiError("invalid_migration_id", "Choose a valid active migration to roll back.");
     const selection = await loadCanonicalSelection(engine.config);
     if (!selection || selection.mode !== "canonical" || selection.migrationId !== value.migrationId) throw new UiError("migration_selection_changed", "The selected migration is not the active brain.", "Refresh Settings and review the current knowledge location.");
     approved = { kind: "migration.rollback" as const, migrationId: value.migrationId };
    } else throw new UiError("unsupported_maintenance_operation", "This maintenance action is not available.", "Choose backup, restore, archive migration, apply settings, or service administration.");
    const task = await prepareLocalManagerTask(engine.config, { configPath, repositoryRoot: input.repositoryRoot, storePath: input.storePath }, approved);
    const entrypoint = import.meta.path.endsWith("owner-ui.ts") ? join(import.meta.dir, "cli.ts") : import.meta.path;
    const executable = input.managerExecutable ?? executableCommand({ execPath: process.execPath, bunPath: Bun.which("bun") ?? undefined, entrypoint });
    const child = Bun.spawn([...executable, "local-manager", "run", "--task", task.id, "--config", configPath], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    child.unref();
    try {
     const managerOrigin = await waitForLocalManagerOrigin(engine.config, task.id);
     data = { id: task.id, url: managerOrigin + "/#ticket=" + task.ticket };
     managerHandoffId = task.id;
    } catch (error) { throw new UiError("maintenance_manager_start_failed", error instanceof Error ? error.message : "The maintenance manager did not start.", "Return to Settings and retry after checking that the installed Manas binary is available."); }
   } else if (req.url === "/api/doctor") {
    data = await diagnoseBrain(engine.repository, store);
   } else if (req.url === "/api/settings") {
    data = await readManagedSettings({ ...(input.configFilePath ? { filePath: input.configFilePath } : {}), runtimePaths: settingsRuntimePaths });
   } else if (req.url === "/api/settings/preview" || req.url === "/api/settings/update") {
    if (typeof value.expectedRevision !== "string" || !value.patch || typeof value.patch !== "object" || Array.isArray(value.patch)) throw new UiError("invalid_settings_update", "Choose valid settings before previewing or saving.", "Review the model fields and try again.");
    const update = { ...(input.configFilePath ? { filePath: input.configFilePath } : {}), expectedRevision: value.expectedRevision, patch: value.patch as SettingsPatch, runtimePaths: settingsRuntimePaths };
    data = req.url === "/api/settings/preview" ? await previewManagedSettings(update) : await updateManagedSettings(update);
   } else if (req.url === "/api/storage") {
    if (Object.keys(value).length) throw new UiError("invalid_storage_request", "Storage is measured for the current library only.");
    try { data = await readStorage(); }
    catch { throw new UiError("storage_unavailable", "Storage could not be measured.", "Refresh to try again."); }
   } else if (req.url === "/api/status") {
    const snapshot = await engine.repository.snapshot();
    const projection = await store.query<{ git_commit: string }>("SELECT git_commit FROM brain_active_projection_runs WHERE tenant_id='local' AND brain_id=$1", [brainId]);
    const sourceGroups = new Map<string, { type: string; documents: number; lastImportedAt: string | null }>();
    const visiblePrimaryPages = snapshot.pages.filter((page) => !page.deleted && recordVisible(page, context) && isPrimaryEvidence(page));
    const recentAdditions = visiblePrimaryPages.flatMap((page) => {
     const date = page.source?.provenance?.retrievedAt;
     if (!date || !Number.isFinite(Date.parse(date))) return [];
     const metadata = page.source?.provenance?.metadata;
     return [{ path: page.path, title: metadata?.title || basename(page.path), sourceType: page.source?.type ?? "manual", addedAt: new Date(date).toISOString() }];
    }).sort((left, right) => Date.parse(right.addedAt) - Date.parse(left.addedAt)).slice(0, 5);
    for (const page of visiblePrimaryPages) {
     const type = page.source?.type ?? "manual", previous = sourceGroups.get(type) ?? { type, documents: 0, lastImportedAt: null };
     previous.documents++;
     const date = page.source?.provenance?.retrievedAt;
     if (date && Number.isFinite(Date.parse(date)) && (!previous.lastImportedAt || Date.parse(date) > Date.parse(previous.lastImportedAt))) previous.lastImportedAt = new Date(date).toISOString();
     sourceGroups.set(type, previous);
    }
    const embeddingIdentity = engine.providers.embedding?.model.fingerprint ?? engine.providers.embedding?.model.id ?? null;
    const labelingIdentity = engine.providers.generation?.fingerprint ?? engine.providers.generation?.id ?? null;
    const coverage = await store.query<{ total: number; covered: number }>("SELECT count(c.id)::int AS total, count(c.id) FILTER (WHERE e.chunk_id IS NOT NULL)::int AS covered FROM brain_chunks c JOIN brain_documents d ON d.id=c.document_id LEFT JOIN brain_chunk_embeddings e ON e.chunk_id=c.id AND e.tenant_id=d.tenant_id AND e.brain_id=d.brain_id AND e.model_fingerprint=$2 WHERE d.tenant_id='local' AND d.brain_id=$1 AND d.deleted_at IS NULL", [brainId, embeddingIdentity]);
    const processing = await currentProcessingSummary(engine.repository, snapshot, store, { embedding: embeddingIdentity, labeling: labelingIdentity });
    data = { brainId, repositoryRoot: engine.repository.root, commit: snapshot.commit, primaryDocuments: visiblePrimaryPages.length, recentAdditions, projectionCurrent: projection[0]?.git_commit === snapshot.commit, providers: (["generation", "embedding", "reranking", "extraction", "transcription"] as const).map((kind) => ({ kind, configured: !!engine.providers[kind] })), sources: [...sourceGroups.values()].sort((a, b) => a.type.localeCompare(b.type)), managedWrites: engine.config.automation?.managedWrites === true, search: { embeddingModel: engine.providers.embedding?.model.id ?? null, labelingModel: engine.providers.generation?.id ?? null, embeddingCoverage: { totalChunks: coverage[0]?.total ?? 0, coveredChunks: coverage[0]?.covered ?? 0 }, processing } };
   } else if (req.url === "/api/models") {
    data = await Promise.all(Object.entries(engine.config.providers ?? {}).map(async ([kind, provider]) => ({ kind, model: provider?.model ?? null, ...(provider ? await diagnoseProvider({ endpoint: provider.endpoint, privacy: provider.privacy ?? "local", timeoutMs: 15000 }) : { reachable: false }) })));
   } else if (req.url === "/api/models/discover") {
    const kind = value.kind;
    if (kind !== "generation" && kind !== "embedding") throw new UiError("invalid_model_kind", "Choose an Answer model or Search model to discover available models.");
    const provider = engine.config.providers?.[kind];
    if (!provider) throw new UiError("model_not_configured", "This model endpoint is not configured yet.", "Enter and save its endpoint in Settings, then discover available models.");
    data = await discoverProviderModels({ endpoint: provider.endpoint, privacy: provider.privacy ?? "local", apiKey: provider.apiKey, timeoutMs: 5000, ...(input.providerFetcher ? { fetcher: input.providerFetcher } : {}) });
   } else if (req.url === "/api/models/test") {
    const kind = value.kind;
    const started = Date.now();
    if (kind === "generation") {
     const provider = engine.providers.generation;
     if (!provider) throw new UiError("model_not_configured", "The answer model is not configured.", "Choose an Answer model in Settings before testing it.");
     const answer = await provider.generate("Reply with exactly the word OK.");
     if (typeof answer !== "string" || !answer.trim()) throw new UiError("model_invalid_response", "The answer model returned an empty response.", "Check the selected model and try the test again.");
    } else if (kind === "embedding") {
     const provider = engine.providers.embedding;
     if (!provider) throw new UiError("model_not_configured", "The search model is not configured.", "Choose a Search model in Settings before testing it.");
     const vectors = await provider.embed(["Manas search model health check"], "query");
     if (vectors.length !== 1 || vectors[0]?.length !== provider.model.dimensions || vectors[0]?.some((value) => !Number.isFinite(value))) throw new UiError("model_invalid_response", "The search model returned an invalid vector.", "Check the selected model and embedding dimensions, then try again.");
    } else throw new UiError("invalid_model_kind", "Choose an Answer model or Search model to test.", "Select one of the configured primary models and try again.");
    data = { kind, status: "ready", latencyMs: Date.now() - started };
   } else if (req.url === "/api/operation") {
    if (typeof value.operation !== "string" || !operations.has(value.operation)) throw new UiError("operation_not_allowed", "This operation is outside browser administration.");
    const operationContext = value.operation.startsWith("admin.") || selectedTenantOperations.has(value.operation) ? adminContext : context;
    data = await engine.operations.execute(operationContext, value.operation, value.input ?? {});
   } else throw new UiError("unknown_route", "Browser route is unavailable.");
   // Recheck revocation/expiry after potentially long OAuth, model, or retrieval work.
   await authorizeOwnerSession(store, brainId, origin, sessionId, csrf);
   json(res, { ok: true, data });
   if (managerHandoffId) setTimeout(() => { void markLocalManagerHandoff(engine.config.stateRoot, managerHandoffId!).catch(() => {}); }, 100);
  } catch (error) {
   if (res.writableEnded || res.destroyed) return;
   const value = error as { code?: string; retryable?: boolean; suggestedFix?: string };
   res.statusCode = error instanceof OwnerSessionError ? 401 : value.code === "request_too_large" ? 413 : 400;
   json(res, { ok: false, error: { code: value.code ?? "operation_failed", message: error instanceof Error ? error.message : "Operation failed.", retryable: value.retryable === true, suggestedFix: value.suggestedFix ?? "Check the input and retry." } });
  } finally { if (ownsSyncAllQueue) syncAllQueueing = false; active.delete(abort); completions.delete(completion); finish(); }
 });
 server.on("connection", (socket) => {
  if (closed) { socket.destroy(); return; }
  sockets.add(socket); socket.once("close", () => sockets.delete(socket));
 });
 server.requestTimeout = 360000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000;
 await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
 const address = server.address();
 if (!address || typeof address === "string") { server.close(); throw new Error("Browser listener did not return a port."); }
 origin = "http://127.0.0.1:" + address.port;
 return {
  origin,
  bootstrap() {
   if (closed) throw new UiError("ui_stopped", "Browser administration is stopped.");
   for (const [key, expiry] of tickets) if (expiry <= Date.now()) tickets.delete(key);
   while (tickets.size >= 16) tickets.delete(tickets.keys().next().value!);
   const ticket = randomBytes(32).toString("base64url"), expiry = Date.now() + 60000;
   tickets.set(digest(ticket), expiry);
   return { url: origin + "/#ticket=" + ticket, expiresAt: new Date(expiry).toISOString() };
  },
  close() { return closing ??= (async () => {
   closed = true; tickets.clear();
   for (const controller of active) controller.abort();
   await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); for (const socket of sockets) socket.destroy(); });
   await Promise.allSettled([...completions]);
  })(); },
 };
}
