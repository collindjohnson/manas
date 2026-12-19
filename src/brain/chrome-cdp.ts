import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

const maxProtocolMessageBytes = 8 * 1024 * 1024;
const operationTimeoutMs = 15_000;

type ChromeVersion = { webSocketDebuggerUrl?: string };
export type TargetInfo = { targetId: string; type: string; url: string; title: string; webSocketDebuggerUrl?: string };
type ProtocolResponse = { id: number; result?: Record<string, unknown>; error?: { code: number; message: string }; sessionId?: string };
type ProtocolEvent = { method: string; params?: Record<string, unknown>; sessionId?: string };

export type CdpCommand = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;

function protocolFailure(code: string, message: string, retryable = false) {
 return Object.assign(new Error(message), { code, retryable });
}

async function cdpPort(profile: string, signal?: AbortSignal): Promise<number> {
 const activePort = join(profile, "DevToolsActivePort"), deadline = Date.now() + 12_000;
 while (Date.now() < deadline) {
  signal?.throwIfAborted();
  try {
   const raw = await readFile(activePort, "utf8"), port = Number(raw.split(/\r?\n/u)[0]);
   if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  } catch { /* Chrome has not published its debugging port yet. */ }
  await new Promise((resolve) => setTimeout(resolve, 100));
 }
 throw protocolFailure("chrome_start_timeout", "Chrome did not publish its private debugging port.", true);
}

export async function chromeDebuggingEndpoint(profile: string, signal?: AbortSignal): Promise<string> {
 const port = await cdpPort(profile, signal);
 let response: Response;
 const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(1_000)]) : AbortSignal.timeout(1_000);
 try { response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: requestSignal, redirect: "error" }); }
 catch { throw protocolFailure("chrome_unavailable", "Chrome's private debugging endpoint is unavailable.", true); }
 if (!response.ok) throw protocolFailure("chrome_unavailable", "Chrome's private debugging endpoint rejected the connection.", true);
 const value = await response.json() as ChromeVersion;
 if (typeof value.webSocketDebuggerUrl !== "string") throw protocolFailure("chrome_protocol_changed", "Chrome returned an invalid debugging handshake.");
 const endpoint = new URL(value.webSocketDebuggerUrl);
 if (endpoint.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(endpoint.hostname) || Number(endpoint.port) !== port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^\/devtools\/browser\/[A-Za-z0-9_-]{1,128}$/u.test(endpoint.pathname)) throw protocolFailure("chrome_endpoint_invalid", "Chrome returned an unsafe debugging endpoint.");
 endpoint.hostname = "127.0.0.1";
 return endpoint.toString();
}

/** Chrome can leave DevToolsActivePort behind after a crash. Only consider a
 * profile owned while its private debugging endpoint is still answering. */
export async function chromeProfileIsRunning(profile: string): Promise<boolean> {
 const activePort = join(profile, "DevToolsActivePort");
 try { await access(activePort); } catch { return false; }
 try {
  await chromeDebuggingEndpoint(profile, AbortSignal.timeout(1_000));
  return true;
 } catch (error) {
  if (!["chrome_unavailable", "chrome_start_timeout"].includes(String((error as { code?: unknown })?.code))) throw error;
  await rm(activePort, { force: true });
  return false;
 }
}

export async function withChromeCdp<T>(profile: string, action: (command: CdpCommand) => Promise<T>, signal?: AbortSignal): Promise<T> {
 const endpoint = await chromeDebuggingEndpoint(profile, signal);
 const socket = new WebSocket(endpoint);
 await new Promise<void>((resolve, reject) => {
  const timeout = setTimeout(() => reject(protocolFailure("chrome_connect_timeout", "Timed out connecting to Chrome.", true)), operationTimeoutMs);
  const abort = () => reject(protocolFailure("cancelled", "Browser operation was cancelled."));
  signal?.addEventListener("abort", abort, { once: true });
  socket.addEventListener("open", () => { clearTimeout(timeout); signal?.removeEventListener("abort", abort); resolve(); }, { once: true });
  socket.addEventListener("error", () => { clearTimeout(timeout); signal?.removeEventListener("abort", abort); reject(protocolFailure("chrome_connect_failed", "Could not connect to Chrome.", true)); }, { once: true });
 });
 let nextId = 0;
 const pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
 const listeners = new Set<(event: ProtocolEvent) => void>();
 const failPending = (error: Error) => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear(); };
 socket.addEventListener("message", (event) => {
  const text = typeof event.data === "string" ? event.data : "";
  if (!text || Buffer.byteLength(text) > maxProtocolMessageBytes) { failPending(protocolFailure("chrome_message_invalid", "Chrome returned an oversized protocol message.")); return; }
  let value: ProtocolResponse | ProtocolEvent;
  try { value = JSON.parse(text) as ProtocolResponse | ProtocolEvent; } catch { failPending(protocolFailure("chrome_message_invalid", "Chrome returned malformed protocol data.")); return; }
  if ("id" in value && typeof value.id === "number") {
   const call = pending.get(value.id); if (!call) return;
   clearTimeout(call.timer); pending.delete(value.id);
   if ("error" in value && value.error) call.reject(protocolFailure("chrome_command_failed", "Chrome could not complete a browser command."));
   else call.resolve(value.result ?? {});
  } else if ("method" in value && typeof value.method === "string") for (const listener of listeners) listener(value as ProtocolEvent);
 });
 socket.addEventListener("close", () => failPending(protocolFailure("chrome_disconnected", "Chrome closed the browser control connection.", true)), { once: true });
 const command: CdpCommand = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  if (socket.readyState !== WebSocket.OPEN) { reject(protocolFailure("chrome_disconnected", "Chrome closed the browser control connection.", true)); return; }
  const id = ++nextId, timer = setTimeout(() => { pending.delete(id); reject(protocolFailure("chrome_command_timeout", "Chrome did not answer a browser command.", true)); }, operationTimeoutMs);
  pending.set(id, { resolve, reject, timer });
  try { socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
  catch { clearTimeout(timer); pending.delete(id); reject(protocolFailure("chrome_command_failed", "Could not send a browser command.", true)); }
 });
 try { return await action(command); }
 finally { failPending(protocolFailure("chrome_disconnected", "Browser operation ended.")); socket.close(); }
}

export async function withLaunchedChromeCdp<T>(profile: string, action: (command: CdpCommand) => Promise<T>, headless: boolean, startUrl = "about:blank"): Promise<T> {
 if (await chromeProfileIsRunning(profile)) throw protocolFailure("profile_in_use", "The managed Chrome profile is already open.", true);
 const chrome = await installedChromePath();
 if (!chrome) throw protocolFailure("chrome_missing", "Google Chrome is not installed in a supported macOS location.");
 const proc = Bun.spawn([chrome, `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", ...(headless ? ["--headless=new", "--disable-gpu"] : []), startUrl], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
 try { return await withChromeCdp(profile, action); }
 finally {
  if (proc.exitCode === null) proc.kill();
  await proc.exited;
 }
}

export async function listChromePages(command: CdpCommand): Promise<TargetInfo[]> {
 const result = await command("Target.getTargets");
 if (!Array.isArray(result.targetInfos)) throw protocolFailure("chrome_protocol_changed", "Chrome returned an invalid target list.");
 const pages = result.targetInfos.filter((item): item is TargetInfo => Boolean(item) && typeof item === "object" && (item as TargetInfo).type === "page") as TargetInfo[];
 return pages.filter((item) => typeof item.targetId === "string" && typeof item.url === "string" && typeof item.title === "string");
}

export async function evaluateChromePage<T>(command: CdpCommand, target: TargetInfo, expression: string, allowedOrigins: readonly string[], signal?: AbortSignal): Promise<T> {
 const url = new URL(target.url);
 if (url.protocol !== "https:" || !allowedOrigins.includes(url.origin)) throw protocolFailure("provider_origin_mismatch", "The browser tab is outside the connected provider origin.");
 const attached = await command("Target.attachToTarget", { targetId: target.targetId, flatten: true });
 if (typeof attached.sessionId !== "string") throw protocolFailure("chrome_protocol_changed", "Chrome did not attach the provider tab.");
 signal?.throwIfAborted();
 const response = await command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: false }, attached.sessionId);
 const result = response.result as { value?: unknown; exceptionDetails?: unknown } | undefined;
 if (!result || result.exceptionDetails || result.value === undefined) throw protocolFailure("provider_read_failed", "The provider page did not return a usable response.", true);
 const encoded = JSON.stringify(result.value);
 if (!encoded || Buffer.byteLength(encoded) > maxProtocolMessageBytes) throw protocolFailure("provider_response_too_large", "The provider response exceeds the bounded browser-read limit.");
 return result.value as T;
}

export async function installedChromePath(): Promise<string | undefined> {
 if (process.platform !== "darwin") return undefined;
 const candidates = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", join(process.env.HOME ?? "", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome")];
 for (const path of candidates) try { await access(path); return path; } catch { /* Try the next installed Chrome location. */ }
 return undefined;
}
