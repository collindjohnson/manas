import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type { Config } from "./config";
import { timeMaintenance } from "./maintenance-timing";
import { createRuntimeBackup, restoreRuntimeBackup } from "./runtime-backup";
import { applyArchiveMigration } from "./archive-migration";
import { activateCanonicalArchive, loadCanonicalSelection, rollbackCanonicalArchive } from "./canonical-runtime";
import { acquireStoreOwnership, StoreOwnedError } from "./brain/ownership";
import { installService, pauseServiceForMaintenance, previewServiceInstallation, resumeServiceAfterMaintenance, uninstallService, type ServiceMaintenanceState } from "./service-installation";
import type { LaunchctlRunner } from "./service-installation";

export type LocalManagerTaskInput =
 | { kind: "backup.create"; repositoryRoot: string; storePath: string; destination: string }
 | { kind: "backup.restore"; backupPath: string; destination: string }
 | { kind: "service.restart" }
 | { kind: "service.stop" }
 | { kind: "service.install"; binary: string; fingerprint: string }
 | { kind: "service.uninstall" }
 | { kind: "migration.resume"; migrationId: string }
 | { kind: "migration.activate"; migrationId: string; expectedCommit: string; acceptShadowDifferences: boolean }
 | { kind: "migration.rollback"; migrationId: string };
type LocalTaskPhase = "prepared" | "waiting" | "stopping" | "running" | "restarting" | "complete" | "failed";
interface LocalTaskRecord {
 version: 1; id: string; kind: LocalManagerTaskInput["kind"]; phase: LocalTaskPhase;
 createdAt: string; updatedAt: string; ticketHash: string; ticketExpiresAt: string; ticketUsedAt?: string;
 sessionHash?: string; csrfHash?: string; sessionExpiresAt?: string; handoffAt?: string; managerOrigin?: string;
 configPath: string; repositoryRoot: string; storePath: string; serviceState?: ServiceMaintenanceState;
 approved: LocalManagerTaskInput; result?: Record<string, unknown>; error?: { code: string; message: string; suggestedFix: string };
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const matchesHash = (secret: string, storedHash: string) => /^[a-f0-9]{64}$/u.test(storedHash) && timingSafeEqual(Buffer.from(digest(secret), "hex"), Buffer.from(storedHash, "hex"));
const rootFor = (stateRoot: string) => join(resolve(stateRoot), "local-manager", "tasks");
const recordPath = (stateRoot: string, id: string) => join(rootFor(stateRoot), id + ".json");
function absolute(path: string, label: string) {
 if (typeof path !== "string" || !path.startsWith("/") || /[\u0000-\u001f]/u.test(path)) throw new Error(label + " must be an absolute local path.");
 return resolve(path);
}
async function secureRoot(stateRoot: string) {
 const state = resolve(stateRoot), manager = join(state, "local-manager"), root = join(manager, "tasks");
 for (const path of [state, manager, root]) {
  await mkdir(path, { mode: 0o700 }).catch((error) => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || process.getuid && info.uid !== process.getuid()) throw new Error("local manager task directory must be an owner-owned regular directory");
  if (path !== state && (info.mode & 0o077) !== 0) throw new Error("local manager task directory must be private to its owner");
  await chmod(path, 0o700);
 }
 return root;
}
async function readRecord(stateRoot: string, id: string): Promise<LocalTaskRecord> {
 if (!/^[0-9a-f-]{36}$/u.test(id)) throw new Error("local manager task was not found");
 const path = recordPath(stateRoot, id), info = await lstat(path);
 if (!info.isFile() || info.isSymbolicLink() || info.size > 262144 || (info.mode & 0o077) !== 0 || process.getuid && info.uid !== process.getuid()) throw new Error("local manager task receipt is unsafe");
 const value = JSON.parse(await readFile(path, "utf8")) as LocalTaskRecord;
 if (value.version !== 1 || value.id !== id || !["backup.create", "backup.restore", "service.restart", "service.stop", "service.install", "service.uninstall", "migration.resume", "migration.activate", "migration.rollback"].includes(value.kind) || !["prepared", "waiting", "stopping", "running", "restarting", "complete", "failed"].includes(value.phase) || !value.configPath?.startsWith("/") || !value.repositoryRoot?.startsWith("/") || !value.storePath?.startsWith("/")) throw new Error("local manager task receipt is invalid");
 const approved = value.approved as unknown as Record<string, unknown>;
 const keys = Object.keys(approved ?? {}).sort().join(",");
 const expected = value.kind === "backup.create" ? "destination,kind,repositoryRoot,storePath" : value.kind === "backup.restore" ? "backupPath,destination,kind" : value.kind === "service.install" ? "binary,fingerprint,kind" : value.kind === "migration.resume" || value.kind === "migration.rollback" ? "kind,migrationId" : value.kind === "migration.activate" ? "acceptShadowDifferences,expectedCommit,kind,migrationId" : "kind";
 const migrationIdValid = (item: unknown) => typeof item === "string" && /^[0-9a-f-]{36}$/u.test(item);
 const fieldsValid = Object.entries(approved ?? {}).every(([key, item]) => key === "kind" ? item === value.kind : value.kind === "service.install" && key === "fingerprint" ? typeof item === "string" && /^[a-f0-9]{64}$/u.test(item) : (value.kind === "migration.resume" || value.kind === "migration.rollback" || value.kind === "migration.activate") && key === "migrationId" ? migrationIdValid(item) : value.kind === "migration.activate" && key === "expectedCommit" ? typeof item === "string" && /^[a-f0-9]{40,64}$/u.test(item) : value.kind === "migration.activate" && key === "acceptShadowDifferences" ? typeof item === "boolean" : typeof item === "string" && item.startsWith("/"));
 if (keys !== expected || approved.kind !== value.kind || !fieldsValid) throw new Error("local manager task approval is invalid");
 return value;
}
async function writeRecord(stateRoot: string, value: LocalTaskRecord) {
 if (!/^[0-9a-f-]{36}$/u.test(value.id)) throw new Error("invalid local manager task identity");
 const root = await secureRoot(stateRoot), destination = recordPath(stateRoot, value.id), temporary = join(root, value.id + "." + randomUUID() + ".tmp");
 const file = await open(temporary, "wx", 0o600);
 try { await file.writeFile(JSON.stringify(value) + "\n"); await file.sync(); } finally { await file.close(); }
 try { await rename(temporary, destination); const directory = await open(root, "r"); try { await directory.sync(); } finally { await directory.close(); } } finally { await rm(temporary, { force: true }); }
}
// The owner service and maintenance process can update the same task concurrently.
// Serialize read-modify-write operations across processes to preserve handoff,
// authentication and terminal state in the durable receipt.
async function updateRecord(stateRoot: string, id: string, update: (record: LocalTaskRecord) => void) {
 const root = await secureRoot(stateRoot), deadline = performance.now() + 10_000;
 let release: (() => void) | undefined;
 while (!release) {
  try { release = await acquireStoreOwnership(join(root, ".record-lock")); }
  catch (error) {
   if (!(error instanceof StoreOwnedError) || performance.now() >= deadline) throw error;
   await delay(10);
  }
 }
 try {
  const record = await readRecord(stateRoot, id);
  update(record);
  record.updatedAt = new Date().toISOString();
  await writeRecord(stateRoot, record);
  return record;
 } finally { release(); }
}
export async function prepareLocalManagerTask(config: Config, context: { configPath: string; repositoryRoot: string; storePath: string }, input: LocalManagerTaskInput) {
 const approved = input.kind === "backup.create"
  ? { kind: input.kind, repositoryRoot: absolute(input.repositoryRoot, "Repository"), storePath: absolute(input.storePath, "Operational store"), destination: absolute(input.destination, "Backup destination") }
  : input.kind === "backup.restore"
   ? { kind: input.kind, backupPath: absolute(input.backupPath, "Backup"), destination: absolute(input.destination, "Restore destination") }
  : input.kind === "service.restart" || input.kind === "service.stop" || input.kind === "service.uninstall" ? { kind: input.kind } : input.kind === "service.install" && /^[a-f0-9]{64}$/u.test(input.fingerprint) ? { kind: input.kind, binary: absolute(input.binary, "binary"), fingerprint: input.fingerprint } : input.kind === "migration.resume" && /^[0-9a-f-]{36}$/u.test(input.migrationId) ? { kind: input.kind, migrationId: input.migrationId } : input.kind === "migration.activate" && /^[0-9a-f-]{36}$/u.test(input.migrationId) && /^[a-f0-9]{40,64}$/u.test(input.expectedCommit) && typeof input.acceptShadowDifferences === "boolean" ? { kind: input.kind, migrationId: input.migrationId, expectedCommit: input.expectedCommit, acceptShadowDifferences: input.acceptShadowDifferences } : input.kind === "migration.rollback" && /^[0-9a-f-]{36}$/u.test(input.migrationId) ? { kind: input.kind, migrationId: input.migrationId } : undefined;
 if (!approved) throw new Error("unsupported local maintenance operation");
 const ticket = randomBytes(32).toString("base64url"), now = new Date().toISOString(), id = randomUUID();
 const record: LocalTaskRecord = { version: 1, id, kind: input.kind, phase: "prepared", createdAt: now, updatedAt: now, ticketHash: digest(ticket), ticketExpiresAt: new Date(Date.now() + 120_000).toISOString(), configPath: absolute(context.configPath, "Configuration"), repositoryRoot: absolute(context.repositoryRoot, "Repository"), storePath: absolute(context.storePath, "Operational store"), approved };
 await secureRoot(config.stateRoot); await writeRecord(config.stateRoot, record);
 return { id, ticket };
}
export async function markLocalManagerHandoff(stateRoot: string, id: string) {
 await updateRecord(stateRoot, id, (record) => {
  if (record.phase !== "waiting" || record.handoffAt) throw new Error("local manager task is not waiting for handoff");
  record.handoffAt = new Date().toISOString();
 });
}
function publicTaskError(error: unknown) {
 const value = error as { code?: string; suggestedFix?: string };
 if (value.code === "EEXIST") return { code: "destination_exists", message: "That destination already exists. Manas preserves existing folders.", suggestedFix: "Choose a new unused folder name and try again." };
 if (value.code === "ENOENT") return { code: "source_missing", message: "A selected backup or source folder could not be found.", suggestedFix: "Choose an existing backup or source folder and retry." };
 if (value.code === "store_owned") return { code: "service_still_running", message: "Manas could not acquire the offline maintenance lock.", suggestedFix: "Check that the service stopped, then retry from Settings." };
 if (value.code === "service_restart_failed") return { code: "service_restart_failed", message: "The maintenance action finished, but Manas did not restart.", suggestedFix: "Start Manas from its normal launcher." };
 const raw = error instanceof Error ? error.message : "Maintenance failed.";
 const message = raw.includes("/") ? "The operation could not finish. Review the selected folders and try again." : raw;
 return { code: value.code ?? "maintenance_failed", message, suggestedFix: value.suggestedFix ?? "The original installation was preserved where possible. Inspect service status and retry from Settings." };
}
function canStartService(current: LocalTaskRecord) {
 return current.kind === "service.stop" && current.phase === "complete" && current.result?.restarted !== true || current.kind !== "service.uninstall" && current.phase === "failed" && current.error?.code === "service_restart_failed";
}
function publicRecord(record: LocalTaskRecord) {
 const nextStep = record.phase === "complete"
  ? record.kind === "service.uninstall" ? "Manas service was removed." : record.kind === "service.stop" ? record.result?.restarted === true ? "Manas is running again. Open the owner workspace and sign in with a fresh link." : "Manas is stopped. Start it here when you are ready to resume the service." : "Sign in to Manas again after the service restarts."
  : record.phase === "failed"
   ? record.error?.code === "service_restart_failed"
    ? "Manas could not restart. Choose Start Manas here to retry; after it starts, open Manas and sign in for a fresh owner sign-in."
    : "Review the recovery step, then retry from Settings."
   : "Keep this page open while maintenance runs.";
 const canStart = canStartService(record);
 return { id: record.id, kind: record.kind, phase: record.phase, createdAt: record.createdAt, updatedAt: record.updatedAt, result: record.result ?? null, error: record.error ?? null, restartRequired: record.kind !== "service.uninstall" && (record.kind !== "service.stop" || record.result?.restarted === true), canStart, nextStep };
}
const managerHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manas maintenance</title><link rel="stylesheet" href="/app.css"></head><body><main><h1>Manas maintenance</h1><p id="message" role="status" aria-live="polite">Connecting to this task…</p><section id="task" aria-live="polite"></section><a id="reopen" hidden href="#">Open Manas and sign in</a></main><script src="/app.js" defer></script></body></html>`;
const managerCss = `:root{font:16px system-ui,sans-serif;color:#18212f;background:#f5f7fa}body{margin:0}main{max-width:46rem;margin:8vh auto;padding:1.5rem;background:white;border:1px solid #d8dee8;border-radius:.75rem}h1{font-size:1.6rem}article{margin-top:1rem;padding:1rem;border:1px solid #d8dee8;border-radius:.5rem}strong{display:block;margin-bottom:.5rem}.error{color:#a12626}a,button{color:#124e9b}button{padding:.6rem 1rem;border:1px solid #8a9ab2;border-radius:.4rem;background:white;font:inherit}button:focus-visible,a:focus-visible{outline:3px solid #1d64c8;outline-offset:2px}@media(max-width:600px){main{margin:1rem;padding:1rem}}`;
const managerJs = `"use strict";const message=document.getElementById("message"),task=document.getElementById("task"),reopen=document.getElementById("reopen");let csrf="",busy=false;const node=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e};async function call(path,data={}){const r=await fetch("/api/"+path,{method:"POST",headers:{"Content-Type":"application/json","X-Manas-CSRF":csrf},credentials:"same-origin",body:JSON.stringify(data)});const v=await r.json();if(!v.ok)throw Error(v.error?.message||"Maintenance task unavailable");return v.data}function render(v){task.replaceChildren();const e=node("article");const title={prepared:"Preparing",waiting:"Waiting to stop Manas",stopping:"Stopping Manas safely",running:"Maintenance in progress",restarting:"Restarting Manas",complete:"Maintenance complete",failed:"Maintenance needs attention"}[v.phase]||"Maintenance";e.append(node("strong",title),node("p",v.nextStep));if(v.result)e.append(node("p",v.result.message||"The requested operation finished."));if(v.result?.restartMessage)e.append(node("p",v.result.restartMessage));if(v.error){const p=node("p",v.error.message+(v.error.suggestedFix?" "+v.error.suggestedFix:""));p.className="error";e.append(p)}task.append(e);message.textContent=v.phase==="complete"?"This task is complete.":v.phase==="failed"?"Review the action below.":"Manas is updating task progress.";if((v.phase==="complete"&&v.restartRequired)||(v.phase==="failed"&&v.error?.code==="service_restart_failed"))reopen.hidden=false;if(v.canStart&&!document.getElementById("start-manas")){const b=node("button","Start Manas");b.id="start-manas";b.addEventListener("click",async()=>{b.disabled=true;message.textContent="Starting Manas…";try{render(await call("start"))}catch(error){message.textContent=error.message;message.className="error";b.disabled=false}});task.append(b)}if(["complete","failed"].includes(v.phase)&&!document.getElementById("close-task")){const b=node("button","Close task page");b.id="close-task";b.addEventListener("click",async()=>{try{await call("close");message.textContent="Task page closed. Return to Manas when ready."}catch(e){message.textContent=e.message;message.className="error"}});task.append(b)}}async function tick(){if(busy)return;busy=true;try{const v=await call("status");render(v);if(!["complete","failed"].includes(v.phase))setTimeout(tick,1500)}catch(e){message.textContent=e.message;message.className="error";setTimeout(tick,5000)}finally{busy=false}}async function boot(){try{const ticket=new URLSearchParams(location.hash.slice(1)).get("ticket");history.replaceState(null,"",location.pathname);if(!ticket)throw Error("Use the short-lived maintenance link from Manas.");const s=await call("login",{ticket});csrf=s.csrf;reopen.addEventListener("click",async e=>{e.preventDefault();try{const v=await call("reopen");location.href=v.url}catch(err){message.textContent=err.message;message.className="error"}});await tick()}catch(e){message.textContent=e.message;message.className="error"}}boot();`;
function json(res: ServerResponse, data: unknown) { res.setHeader("Content-Type", "application/json; charset=utf-8"); res.end(JSON.stringify(data)); }
function sendError(res: ServerResponse, error: unknown) { const value = error as { code?: string; suggestedFix?: string }; res.statusCode = 400; json(res, { ok: false, error: { code: value.code ?? "local_manager_error", message: error instanceof Error ? error.message : "Maintenance task failed.", suggestedFix: value.suggestedFix ?? "Return to Manas and review the task status." } }); }
async function requestBody(req: IncomingMessage) {
 const chunks: Buffer[] = []; let size = 0;
 for await (const chunk of req) { size += chunk.length; if (size > 32768) throw new Error("maintenance manager request is too large"); chunks.push(Buffer.from(chunk)); }
 const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("a JSON object is required"); return value as Record<string, unknown>;
}
export async function startLocalManagerServer(config: Config, id: string, dependencies: { reopen?: () => Promise<{ url: string }>; start?: () => Promise<void> } = {}) {
 await readRecord(config.stateRoot, id);
 const ticketName = "manas_task_" + id.slice(0, 8); let origin = ""; const starting = new Set<string>();
 const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  try {
   if (req.headers.host !== new URL(origin).host || req.headers["x-forwarded-host"] || req.headers["x-forwarded-proto"] || req.headers.origin && req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") throw new Error("local maintenance origin is not authorized");
   if (req.method === "GET" && ["/", "/app.js", "/app.css"].includes(req.url ?? "")) { const assets: Record<string, [string, string]> = { "/": ["text/html; charset=utf-8", managerHtml], "/app.js": ["text/javascript; charset=utf-8", managerJs], "/app.css": ["text/css; charset=utf-8", managerCss] }; const [type, content] = assets[req.url!]!; res.setHeader("Content-Type", type); res.end(content); return; }
   if (req.method !== "POST" || req.headers.origin !== origin) throw new Error("Use the same-origin maintenance page.");
   const value = await requestBody(req);
   if (req.url === "/api/login") {
    const ticket = typeof value.ticket === "string" ? value.ticket : "";
    const session = randomBytes(32).toString("base64url"), csrf = randomBytes(32).toString("base64url");
    await updateRecord(config.stateRoot, id, (current) => {
     if (current.ticketUsedAt || Date.parse(current.ticketExpiresAt) <= Date.now() || !matchesHash(ticket, current.ticketHash)) throw new Error("This maintenance link expired or was already used. Return to Manas and start again.");
     current.ticketUsedAt = new Date().toISOString(); current.sessionHash = digest(session); current.csrfHash = digest(csrf); current.sessionExpiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
    });
    res.setHeader("Set-Cookie", ticketName + "=" + session + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800"); json(res, { ok: true, data: { csrf } }); return;
   }
   const cookies = (req.headers.cookie ?? "").split(";").map((item) => item.trim()).filter((item) => item.startsWith(ticketName + "="));
   let current = await readRecord(config.stateRoot, id); const session = cookies.length === 1 ? cookies[0]!.slice(ticketName.length + 1) : "", csrf = String(req.headers["x-manas-csrf"] ?? "");
   if (!current.sessionHash || Date.parse(current.sessionExpiresAt ?? "") <= Date.now() || !matchesHash(session, current.sessionHash) || !matchesHash(csrf, current.csrfHash ?? "")) throw new Error("Maintenance sign-in expired. Return to Manas and open a fresh task link.");
   if (req.url === "/api/status") { json(res, { ok: true, data: publicRecord(current) }); return; }
   const canStart = canStartService(current);
   if (req.url === "/api/start" && dependencies.start && canStart) {
    if (starting.has(id)) throw new Error("Manas is already starting from this task page.");
    starting.add(id);
    try {
     current = await updateRecord(config.stateRoot, id, (record) => {
      if (!canStartService(record)) throw new Error("Maintenance action is unavailable.");
      record.phase = "restarting"; record.error = undefined;
     });
     try {
      await timeMaintenance("service.restart.retry", dependencies.start);
      current = await updateRecord(config.stateRoot, id, (record) => {
       record.result = record.kind === "service.stop" ? { ...(record.result ?? {}), message: "Manas started using its current configuration.", restarted: true } : { ...(record.result ?? {}), restartMessage: "Manas started using its current configuration.", restarted: true };
       record.phase = "complete"; record.error = undefined;
      });
     } catch (error) {
      current = await updateRecord(config.stateRoot, id, (record) => { record.phase = "failed"; record.error = publicTaskError(serviceRestartFailure(error)); });
     }
     json(res, { ok: true, data: publicRecord(current) }); return;
    } finally { starting.delete(id); }
   }
   if (req.url === "/api/close" && ["complete", "failed"].includes(current.phase)) { json(res, { ok: true, data: { closed: true } }); setTimeout(() => { void close(); }, 50); return; }
   if (req.url === "/api/reopen" && dependencies.reopen) { json(res, { ok: true, data: await dependencies.reopen() }); return; }
   throw new Error("Maintenance action is unavailable.");
  } catch (error) { if (!res.writableEnded) sendError(res, error); }
 });
 server.requestTimeout = 10000; server.headersTimeout = 5000; server.keepAliveTimeout = 3000;
 await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
 const address = server.address(); if (!address || typeof address === "string") throw new Error("maintenance server did not bind a local port");
 origin = "http://127.0.0.1:" + address.port;
 try { await updateRecord(config.stateRoot, id, (task) => { task.managerOrigin = origin; task.phase = "waiting"; }); }
 catch (error) { server.close(); throw error; }
 let closePromise: Promise<void> | undefined, closedResolve!: () => void;
 const closed = new Promise<void>((resolve) => { closedResolve = resolve; });
 const close = () => closePromise ??= new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); })).finally(closedResolve);
 return { origin, close, closed };
}
export interface LocalManagerDependencies { callService(operation: string): Promise<unknown>; startService(input: { configPath: string; repositoryRoot: string; storePath: string }): Promise<void>; launchctl?: LaunchctlRunner; keepAliveMs?: number; }
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForHandoff(config: Config, id: string) {
 for (let i = 0; i < 240; i++) { const record = await readRecord(config.stateRoot, id); if (record.handoffAt) return record; await delay(250); }
 throw new Error("Maintenance handoff was not confirmed.");
}
async function waitForServiceStop(callService: LocalManagerDependencies["callService"], config: Config, storePath: string) {
 await timeMaintenance("service.shutdown", async () => {
  let unavailable = false;
  for (let i = 0; i < 240; i++) {
   try { await callService("service.status"); }
   catch (error) {
    const code = (error as { code?: string }).code;
    if (["service_unavailable", "ENOENT", "ECONNREFUSED"].includes(code ?? "")) { unavailable = true; break; }
    throw error;
   }
   await delay(250);
  }
  if (!unavailable) throw new Error("Manas did not stop before the maintenance deadline.");
 });
 await timeMaintenance("service.ownership-release", async () => {
  for (let i = 0; i < 240; i++) {
   const releases: Array<() => void> = [];
   try {
    releases.push(await acquireStoreOwnership(join(config.stateRoot, "service")));
    releases.push(await acquireStoreOwnership(storePath));
    for (const release of releases.reverse()) release();
    return;
   } catch (error) {
    for (const release of releases.reverse()) release();
    if (!(error instanceof StoreOwnedError)) throw error;
    await delay(250);
   }
  }
  throw new Error("Manas stopped responding but has not released its operational ownership locks.");
 });
}
async function waitForServiceStart(callService: LocalManagerDependencies["callService"]) {
 for (let i = 0; i < 120; i++) { try { await callService("service.status"); return; } catch { await delay(250); } }
 throw new Error("Manas did not become available after maintenance.");
}
function serviceRestartFailure(cause: unknown) {
 const error = new Error(cause instanceof Error ? cause.message : "service restart failed") as Error & { code: string; suggestedFix: string };
 error.code = "service_restart_failed";
 error.suggestedFix = "Start Manas from its normal launcher.";
 return error;
}
export async function runLocalManagerTask(config: Config, id: string, dependencies: LocalManagerDependencies) {
 const startService = async () => {
  const current = await readRecord(config.stateRoot, id);
  const selection = await loadCanonicalSelection(config);
  const target = {
   installedBinary: process.execPath,
   configPath: current.configPath,
   repositoryRoot: selection?.mode === "canonical" ? selection.repositoryRoot : current.repositoryRoot,
   storePath: selection?.mode === "canonical" ? selection.storePath : current.storePath,
  };
  if (current.serviceState?.wasLoaded && (current.kind === "migration.activate" || current.kind === "migration.rollback")) {
   const preview = await previewServiceInstallation(config, target);
   const alreadyRetargeted = preview.installedSha256 === preview.fingerprint;
   if (preview.conflict || !alreadyRetargeted && preview.installedSha256 !== current.serviceState.plistSha256) throw new Error("The owned service changed during archive migration; review its installation before restarting.");
   const installed = await installService(config, target, dependencies.launchctl);
   if ("activationError" in installed) throw Object.assign(new Error(installed.activationError), { code: "service_activation_failed" });
  } else if (current.serviceState?.wasLoaded) await resumeServiceAfterMaintenance(config, current.serviceState, dependencies.launchctl);
  else await dependencies.startService({ configPath: target.configPath, repositoryRoot: target.repositoryRoot, storePath: target.storePath });
  await timeMaintenance("service.wait-ready", () => waitForServiceStart(dependencies.callService));
 };
 const server = await startLocalManagerServer(config, id, { reopen: async () => await dependencies.callService("ui.open") as { url: string }, start: startService });
 try {
  let task = await readRecord(config.stateRoot, id), serviceState: ServiceMaintenanceState | undefined, result: Record<string, unknown> | undefined, failure: unknown, serviceStopped = false;
  try {
   await waitForHandoff(config, id); task = await readRecord(config.stateRoot, id);
   if (task.approved.kind === "service.install") {
    const preview = await previewServiceInstallation(config, { installedBinary: task.approved.binary, configPath: task.configPath, repositoryRoot: task.repositoryRoot, storePath: task.storePath });
    if (preview.conflict || preview.fingerprint !== task.approved.fingerprint) throw Object.assign(new Error("The service installation changed after preview. Review a fresh preview before applying it."), { code: "stale_service_preview" });
   }
   task = await updateRecord(config.stateRoot, id, (record) => { record.phase = "stopping"; });
   serviceState = await pauseServiceForMaintenance(config, dependencies.launchctl);
   task = await updateRecord(config.stateRoot, id, (record) => { record.serviceState = serviceState; });
   if (!serviceState.wasLoaded) { try { await dependencies.callService("service.stop"); } catch { /* the service may close the socket before returning its acknowledgement */ } }
   await waitForServiceStop(dependencies.callService, config, task.storePath); serviceStopped = true;
   task = await updateRecord(config.stateRoot, id, (record) => { record.phase = "running"; });
   if (task.approved.kind === "backup.create") {
    const approved = task.approved;
    const manifest = await timeMaintenance("backup.create", () => createRuntimeBackup(config, approved));
    result = { message: "Backup created and verified.", backupId: manifest.id, createdAt: manifest.createdAt, entries: manifest.entries.length, credentialsIncluded: false };
   } else if (task.approved.kind === "backup.restore") {
    const approved = task.approved;
    const restored = await timeMaintenance("backup.restore", () => restoreRuntimeBackup(approved));
    result = { message: "A separate restored installation was created. Reconnect credentials and review paused work before using it.", backupId: restored.backupId, credentialsReconnectionRequired: restored.credentialsReconnectionRequired, clientsReinstallationRequired: restored.clientsReinstallationRequired, jobsRequireReview: restored.jobsRequireReview };
   } else if (task.approved.kind === "migration.resume") {
    const receipt = await applyArchiveMigration(config.stateRoot, task.approved.migrationId);
    result = { message: "Archive copied and verified in a separate Manas brain.", migrationId: receipt.id, status: receipt.status, commit: receipt.commit, files: receipt.files.length, copied: receipt.copied.length };
   } else if (task.approved.kind === "migration.activate") {
    const selection = await activateCanonicalArchive(config, task.approved.migrationId, task.approved.expectedCommit, task.approved.acceptShadowDifferences);
    result = { message: "The verified brain is now active. Manas will reopen on the new knowledge location.", migrationId: selection.migrationId, mode: selection.mode, commit: selection.baseCommit };
   } else if (task.approved.kind === "migration.rollback") {
    const current = await loadCanonicalSelection(config);
    if (!current || current.mode !== "canonical" || current.migrationId !== task.approved.migrationId) throw new Error("The active brain changed after this rollback was prepared.");
    const selection = await rollbackCanonicalArchive(config);
    result = { message: "Manas returned to the legacy archive. The canonical brain remains preserved.", migrationId: selection.migrationId, mode: selection.mode };
   } else if (task.approved.kind === "service.uninstall") {
    const removed = await uninstallService(config, dependencies.launchctl);
    result = { message: removed.removed ? "The owned Manas service was removed." : removed.preserved ? "Manas preserved an edited or unowned service configuration." : "No owned Manas service was installed.", removed: removed.removed, preserved: removed.preserved };
   } else if (task.approved.kind === "service.stop") {
    result = { message: "Manas has stopped. This task page can start it again when you are ready." };
   } else if (task.approved.kind === "service.install") {
    const target = { installedBinary: task.approved.binary, configPath: task.configPath, repositoryRoot: task.repositoryRoot, storePath: task.storePath };
    const preview = await previewServiceInstallation(config, target);
    if (preview.conflict || preview.fingerprint !== task.approved.fingerprint) throw Object.assign(new Error("The service installation changed after preview. Review a fresh preview before applying it."), { code: "stale_service_preview" });
    const installed = await installService(config, target, dependencies.launchctl);
    if ("activationError" in installed) throw Object.assign(new Error(installed.activationError), { code: "service_activation_failed" });
    await timeMaintenance("service.wait-ready", () => waitForServiceStart(dependencies.callService));
    result = { message: "Manas service is installed and running.", installed: true, changed: preview.changed };
   } else {
    result = { message: "Manas restarted using its current configuration." };
   }
  } catch (error) { failure = error; }
  if (failure && serviceStopped && task.kind !== "service.uninstall") {
   try {
    if (task.kind === "migration.activate" || task.kind === "migration.rollback") await timeMaintenance("service.restart", startService);
    else if (serviceState?.wasLoaded) {
     try { await resumeServiceAfterMaintenance(config, serviceState, dependencies.launchctl); }
     catch (error) { if (task.kind !== "service.install") throw error; await dependencies.startService({ configPath: task.configPath, repositoryRoot: task.repositoryRoot, storePath: task.storePath }); }
    } else await dependencies.startService({ configPath: task.configPath, repositoryRoot: task.repositoryRoot, storePath: task.storePath });
    await timeMaintenance("service.wait-ready", () => waitForServiceStart(dependencies.callService));
   } catch (restartError) { failure = serviceRestartFailure(restartError); }
  } else if (!failure && task.kind !== "service.uninstall" && task.kind !== "service.stop" && task.kind !== "service.install") {
   try {
    task = await updateRecord(config.stateRoot, id, (record) => { record.phase = "restarting"; });
    await timeMaintenance("service.restart", startService);
   } catch (error) { failure = serviceRestartFailure(error); }
  }
  await updateRecord(config.stateRoot, id, (record) => {
   record.result = result;
   if (failure) { record.phase = "failed"; record.error = publicTaskError(failure); }
   else { record.phase = "complete"; record.error = undefined; }
  });
  // Clear the expiry timer when the task page closes, allowing the manager to exit.
  let expiry: ReturnType<typeof setTimeout> | undefined;
  try {
   await Promise.race([new Promise<void>((resolve) => { expiry = setTimeout(resolve, dependencies.keepAliveMs ?? 30 * 60_000); }), server.closed]);
  } finally { clearTimeout(expiry); }
 } finally { await server.close(); }
}
export async function waitForLocalManagerOrigin(config: Config, id: string, timeoutMs = 10_000) {
 const until = Date.now() + timeoutMs;
 while (Date.now() < until) { const record = await readRecord(config.stateRoot, id); if (record.managerOrigin) return record.managerOrigin; if (record.phase === "failed") throw new Error(record.error?.message ?? "Maintenance manager failed to start."); await delay(100); }
 throw new Error("Maintenance manager did not become ready in time.");
}
export async function localManagerTaskStatus(config: Config, id: string) { return publicRecord(await readRecord(config.stateRoot, id)); }
