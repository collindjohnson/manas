import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { defaultConfigFilePath, loadConfig, resolveConfigFilePath, type Config, type ConfigOverride, type ProviderEndpointConfig, type ProviderConfig } from "../config";

type ProviderPatch = Partial<Record<keyof ProviderConfig, Partial<ProviderEndpointConfig>>>;
export type SettingsPatch = { providers?: ProviderPatch; automation?: { managedWrites?: boolean } };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
async function resolveSettingsPath(path: string) {
 const candidate = resolve(path);
 try {
  const actual = await realpath(candidate), info = await lstat(actual);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("configuration file must be a regular file");
  return actual;
 } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate; throw error; }
}
const providerEnv: Record<string, string[]> = {
 embedding: ["MANAS_PROVIDER_EMBEDDING_ENDPOINT", "MANAS_PROVIDER_EMBEDDING_MODEL", "MANAS_PROVIDER_EMBEDDING_PRIVACY", "MANAS_PROVIDER_EMBEDDING_DIMENSIONS", "MANAS_PROVIDER_EMBEDDING_API_KEY", "MANAS_PROVIDER_EMBEDDING_PROVIDER", "MANAS_PROVIDER_EMBEDDING_REVISION"],
 generation: ["MANAS_PROVIDER_GENERATION_ENDPOINT", "MANAS_PROVIDER_GENERATION_MODEL", "MANAS_PROVIDER_GENERATION_PRIVACY", "MANAS_PROVIDER_GENERATION_API_KEY", "MANAS_PROVIDER_GENERATION_PROVIDER", "MANAS_PROVIDER_GENERATION_REVISION"],
 reranking: ["MANAS_PROVIDER_RERANKING_ENDPOINT", "MANAS_PROVIDER_RERANKING_MODEL", "MANAS_PROVIDER_RERANKING_PRIVACY", "MANAS_PROVIDER_RERANKING_API_KEY", "MANAS_PROVIDER_RERANKING_PROVIDER", "MANAS_PROVIDER_RERANKING_REVISION"],
 transcription: ["MANAS_PROVIDER_TRANSCRIPTION_ENDPOINT", "MANAS_PROVIDER_TRANSCRIPTION_MODEL", "MANAS_PROVIDER_TRANSCRIPTION_PRIVACY", "MANAS_PROVIDER_TRANSCRIPTION_API_KEY", "MANAS_PROVIDER_TRANSCRIPTION_PROVIDER", "MANAS_PROVIDER_TRANSCRIPTION_REVISION"],
 extraction: ["MANAS_PROVIDER_EXTRACTION_ENDPOINT", "MANAS_PROVIDER_EXTRACTION_MODEL", "MANAS_PROVIDER_EXTRACTION_PRIVACY", "MANAS_PROVIDER_EXTRACTION_API_KEY", "MANAS_PROVIDER_EXTRACTION_PROVIDER", "MANAS_PROVIDER_EXTRACTION_REVISION"],
};
type RuntimePaths = Pick<Config, "archiveRoot" | "stateRoot" | "launchAgentPath">;
function publicConfig(config: Config, runtimePaths?: RuntimePaths) {
 return {
  archiveRoot: runtimePaths?.archiveRoot ?? config.archiveRoot, stateRoot: runtimePaths?.stateRoot ?? config.stateRoot, launchAgentPath: runtimePaths?.launchAgentPath ?? config.launchAgentPath,
  providers: Object.fromEntries(Object.entries(config.providers ?? {}).map(([kind, provider]) => [kind, provider && { endpoint: provider.endpoint, model: provider.model, privacy: provider.privacy, dimensions: provider.dimensions, keyConfigured: Boolean(provider.apiKey) }])),
  automation: config.automation ?? {},
 };
}
function mergeConfig(base: Record<string, unknown>, patch: SettingsPatch) {
 const result = structuredClone(base);
 for (const [section, value] of Object.entries(patch)) {
  if (section === "providers" && value && typeof value === "object") {
   const providers = { ...(result.providers as Record<string, unknown> ?? {}) };
   for (const [kind, settings] of Object.entries(value as ProviderPatch)) providers[kind] = { ...(providers[kind] as Record<string, unknown> ?? {}), ...settings };
   result.providers = providers;
  } else if (value && typeof value === "object") result[section] = { ...(result[section] as Record<string, unknown> ?? {}), ...value };
 }
 return result;
}
function validatePatch(value: unknown): asserts value is SettingsPatch {
 if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("settings update must be an object");
 const patch = value as Record<string, unknown>;
 if (Object.keys(patch).some((key) => !["providers", "automation"].includes(key))) throw new Error("unsupported setting in update");
 if (patch.automation !== undefined) {
  const automation = patch.automation as Record<string, unknown>;
  if (!automation || typeof automation !== "object" || Array.isArray(automation) || Object.keys(automation).some((key) => key !== "managedWrites") || typeof automation.managedWrites !== "boolean") throw new Error("invalid automation settings");
 }
 if (patch.providers !== undefined) {
  const providers = patch.providers as Record<string, unknown>;
  const supported = ["embedding", "generation", "reranking", "transcription", "extraction"];
  if (!providers || typeof providers !== "object" || Array.isArray(providers) || Object.keys(providers).some((key) => !supported.includes(key))) throw new Error("invalid model settings");
  for (const [kind, raw] of Object.entries(providers)) {
   const settings = raw as Record<string, unknown>;
   const allowed = kind === "embedding" ? ["endpoint", "model", "privacy", "dimensions", "apiKey"] : ["endpoint", "model", "privacy", "apiKey"];
   if (!settings || typeof settings !== "object" || Array.isArray(settings) || Object.keys(settings).some((key) => !allowed.includes(key))) throw new Error("invalid model settings");
   if (settings.endpoint !== undefined && (typeof settings.endpoint !== "string" || settings.endpoint.length > 2048)) throw new Error("model endpoint is invalid");
   if (settings.model !== undefined && (typeof settings.model !== "string" || !settings.model.trim() || settings.model.length > 512)) throw new Error("model name is invalid");
   if (settings.privacy !== undefined && settings.privacy !== "local" && settings.privacy !== "hosted") throw new Error("model privacy must be local or hosted");
   if (settings.apiKey !== undefined && (typeof settings.apiKey !== "string" || settings.apiKey.length > 8192 || /[\r\n]/u.test(settings.apiKey))) throw new Error("model API key is invalid");
   if (settings.dimensions !== undefined && (kind !== "embedding" || !Number.isInteger(settings.dimensions) || (settings.dimensions as number) < 1 || (settings.dimensions as number) > 65536)) throw new Error("embedding dimensions must be an integer from 1 to 65536");
  }
 }
}
async function lock(path: string) {
 const lockPath = path + ".lock", deadline = Date.now() + 5000;
 while (true) {
  try {
   const handle = await open(lockPath, "wx", 0o600);
   await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
   return async () => { await handle.close(); await unlink(lockPath).catch(() => {}); };
  } catch (error) {
   if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
   try {
    const lockInfo = JSON.parse(await readFile(lockPath, "utf8")) as { createdAt?: number };
    if (typeof lockInfo.createdAt === "number" && Date.now() - lockInfo.createdAt > 30_000) { await unlink(lockPath); continue; }
   } catch (readError) { if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue; }
   if (Date.now() >= deadline) throw Object.assign(new Error("configuration is being edited by another process"), { code: "settings_busy", retryable: true, suggestedFix: "Wait briefly and reload Settings before saving again." });
   await new Promise((done) => setTimeout(done, 25));
  }
 }
}
function environmentOverrides(environment: NodeJS.ProcessEnv) {
 const values: string[] = [];
 for (const [kind, names] of Object.entries(providerEnv)) for (const name of names) if (environment[name] !== undefined) values.push(`${kind}.${name.slice(("MANAS_PROVIDER_" + kind.toUpperCase() + "_").length).toLowerCase()}`);
 const mapped: Array<[string, string]> = [
  ["MANAS_CONFIG_FILE", "configFilePath"], ["MANAS_ARCHIVE", "archiveRoot"], ["MANAS_STATE", "stateRoot"], ["MANAS_LAUNCH_AGENT", "launchAgentPath"], ["MANAS_DATABASE", "brain.databasePath"],
  ["MANAS_GENERATION_ENDPOINT", "providers.generation.endpoint"], ["MANAS_GENERATION_MODEL", "providers.generation.model"], ["MANAS_RERANKER_ENDPOINT", "providers.reranking.endpoint"], ["MANAS_RERANKER_MODEL", "providers.reranking.model"],
  ["MANAS_ZEROENTROPY_URL", "brain.zeroEntropyBaseUrl"], ["MANAS_ZEROENTROPY_COLLECTION", "brain.zeroEntropyCollection"], ["MANAS_ZEROENTROPY_BATCH_SIZE", "brain.zeroEntropyBatchSize"], ["MANAS_ZEROENTROPY_KEYCHAIN_SERVICE", "brain.keychainService"], ["MANAS_ZEROENTROPY_KEYCHAIN_ACCOUNT", "brain.keychainAccount"],
  ["MANAS_CHUNK_TARGET", "brain.chunkTargetChars"], ["MANAS_CHUNK_MAX", "brain.chunkMaxChars"], ["MANAS_RETRIEVAL_LIMIT", "brain.retrievalLimit"], ["MANAS_SYNTHESIS_EVIDENCE_LIMIT", "brain.synthesisEvidenceLimit"], ["MANAS_REQUEST_TIMEOUT_MS", "brain.requestTimeoutMs"],
  ["MANAS_RETRY_ATTEMPTS", "brain.retryAttempts"], ["MANAS_RETRY_BACKOFF_MS", "brain.retryBackoffMs"], ["MANAS_REMOTE_OVERSAMPLE", "brain.remoteOversample"], ["MANAS_REMOTE_POLL_INTERVAL_MS", "brain.remotePollIntervalMs"], ["MANAS_REMOTE_POLL_DURATION_MS", "brain.remotePollDurationMs"],
  ["MANAS_SNIPPET_CHARS", "brain.snippetChars"], ["MANAS_QUESTION_MAX_CHARS", "brain.questionMaxChars"], ["MANAS_SYNTHESIS_EVIDENCE_CHARS", "brain.synthesisEvidenceChars"], ["MANAS_CODEX_TIMEOUT_MS", "brain.codexTimeoutMs"], ["MANAS_SYNTHESIS_COMMAND", "brain.synthesisCommand"],
  ["MANAS_DIAGNOSTICS", "brain.diagnostics"], ["MANAS_OAUTH_ALLOWED_ORIGIN", "auth.oauth.allowedOrigin"], ["MANAS_SESSION_IDLE_MS", "auth.session.idleMs"], ["MANAS_SESSION_ABSOLUTE_MS", "auth.session.absoluteMs"],
 ];
 for (const [name, key] of mapped) if (environment[name] !== undefined) values.push(key);
 return values.sort();
}
export async function readManagedSettings(input: { filePath?: string; environment?: NodeJS.ProcessEnv; runtimePaths?: RuntimePaths } = {}) {
 const environment = input.environment ?? process.env;
 const filePath = await resolveSettingsPath(await resolveConfigFilePath({ ...(input.filePath ? { filePath: input.filePath } : {}), environment }) ?? defaultConfigFilePath());
 let raw = "";
 try { raw = await readFile(filePath, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
 const effective = await loadConfig({ filePath: raw ? filePath : undefined, environment });
 let saved: Record<string, unknown> = {};
 if (raw) { const parsed = JSON.parse(raw) as Record<string, unknown>; const { configVersion: _version, ...config } = parsed; saved = config; }
 return { filePath, revision: digest(raw), effective: publicConfig(effective, input.runtimePaths), saved: publicConfig(await loadConfig({ environment: {}, explicit: saved as ConfigOverride })), environmentOverrides: environmentOverrides(environment) };
}
export async function previewManagedSettings(input: { filePath?: string; expectedRevision: string; patch: SettingsPatch; environment?: NodeJS.ProcessEnv; runtimePaths?: RuntimePaths }) {
 validatePatch(input.patch);
 const environment = input.environment ?? process.env;
 const current = await readManagedSettings({ ...(input.filePath ? { filePath: input.filePath } : {}), environment, ...(input.runtimePaths ? { runtimePaths: input.runtimePaths } : {}) });
 if (current.revision !== input.expectedRevision) throw Object.assign(new Error("settings changed since this page was loaded"), { code: "settings_stale", retryable: true, suggestedFix: "Reload Settings, review the current values, and preview the change again." });
 const path = current.filePath;
 let raw = "";
 try { raw = await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
 const stored = raw ? JSON.parse(raw) as Record<string, unknown> : {};
 const { configVersion: _version, ...withoutVersion } = stored;
 const proposed = mergeConfig(withoutVersion, input.patch);
 const effective = await loadConfig({ environment, explicit: proposed as ConfigOverride });
 const preview = await loadConfig({ environment: {}, explicit: proposed as ConfigOverride });
 return { revision: current.revision, filePath: path, effective: publicConfig(effective, input.runtimePaths), saved: publicConfig(preview), environmentOverrides: current.environmentOverrides, restartRequired: true };
}
export async function updateManagedSettings(input: { filePath?: string; expectedRevision: string; patch: SettingsPatch; environment?: NodeJS.ProcessEnv; runtimePaths?: RuntimePaths }) {
 validatePatch(input.patch);
 if (!/^[a-f0-9]{64}$/.test(input.expectedRevision)) throw new Error("settings revision is invalid");
 const environment = input.environment ?? process.env;
 const filePath = await resolveSettingsPath(input.filePath ?? await resolveConfigFilePath({ environment }) ?? defaultConfigFilePath());
 await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
 const release = await lock(filePath);
 const temporary = filePath + ".tmp-" + process.pid + "-" + randomUUID();
 try {
  let raw = "";
  try { raw = await readFile(filePath, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (digest(raw) !== input.expectedRevision) throw Object.assign(new Error("settings changed since this page was loaded"), { code: "settings_stale", retryable: true, suggestedFix: "Reload Settings, review the current values, and apply the change again." });
  const current = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  const { configVersion = 1, ...stored } = current;
  const merged = mergeConfig(stored, input.patch);
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify({ configVersion, ...merged }, null, 2) + "\n", "utf8"); await handle.sync(); } finally { await handle.close(); }
  await loadConfig({ filePath: temporary, environment: {} });
  await chmod(temporary, 0o600);
  await rename(temporary, filePath);
  const result = await readManagedSettings({ filePath, environment, ...(input.runtimePaths ? { runtimePaths: input.runtimePaths } : {}) });
  return { ...result, savedUpdate: true, restartRequired: true };
 } finally { await unlink(temporary).catch(() => {}); await release(); }
}
