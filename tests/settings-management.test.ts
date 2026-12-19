import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { previewManagedSettings, readManagedSettings, updateManagedSettings } from "../src/brain/settings-management";

test("managed settings preview and update preserve unrelated values, redact secrets, and report environment overrides", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-settings-")), filePath = join(root, "config.json");
 await writeFile(filePath, JSON.stringify({
  configVersion: 1,
  providers: { generation: { endpoint: "https://api.example.invalid/v1", model: "answer-old", privacy: "hosted", apiKey: "private-token" } },
  automation: { managedWrites: true },
  auth: { oauth: { allowedOrigin: "http://127.0.0.1:8181" } },
 }));
 try {
  const initial = await readManagedSettings({ filePath, environment: {} });
  expect(JSON.stringify(initial)).not.toContain("private-token");
  expect(initial.effective.providers.generation).toMatchObject({ model: "answer-old", keyConfigured: true });
  const patch = { providers: { generation: { endpoint: "http://127.0.0.1:11434/v1", model: "answer-new", privacy: "local" as const } }, automation: { managedWrites: false } };
  const preview = await previewManagedSettings({ filePath, expectedRevision: initial.revision, patch, environment: {} });
  expect(preview.saved.providers.generation).toMatchObject({ model: "answer-new", keyConfigured: true });
  expect(preview.effective.providers.generation).toMatchObject({ model: "answer-new" });
  const applied = await updateManagedSettings({ filePath, expectedRevision: initial.revision, patch, environment: {} });
  expect(applied).toMatchObject({ savedUpdate: true, restartRequired: true });
  const stored = JSON.parse(await readFile(filePath, "utf8"));
  expect(stored.auth.oauth.allowedOrigin).toBe("http://127.0.0.1:8181");
  expect(stored.providers.generation.apiKey).toBe("private-token");
  expect(stored.providers.generation.model).toBe("answer-new");
  expect(stored.automation.managedWrites).toBe(false);
  const credentialPatch = { providers: { generation: { apiKey: "replacement-private-token" }, reranking: { endpoint: "http://127.0.0.1:11434/v1/rerank", model: "rerank-local", privacy: "local" as const } } };
  const credentialPreview = await previewManagedSettings({ filePath, expectedRevision: applied.revision, patch: credentialPatch, environment: {} });
  expect(JSON.stringify(credentialPreview)).not.toContain("replacement-private-token");
  expect(credentialPreview.saved.providers.generation).toMatchObject({ keyConfigured: true });
  const credentialSaved = await updateManagedSettings({ filePath, expectedRevision: applied.revision, patch: credentialPatch, environment: {} });
  expect(JSON.parse(await readFile(filePath, "utf8"))).toMatchObject({ providers: { generation: { apiKey: "replacement-private-token" }, reranking: { model: "rerank-local" } } });
  const cleared = await updateManagedSettings({ filePath, expectedRevision: credentialSaved.revision, patch: { providers: { generation: { apiKey: "" } } }, environment: {} });
  expect(JSON.stringify(cleared)).not.toContain("replacement-private-token");
  expect(JSON.parse(await readFile(filePath, "utf8")).providers.generation.apiKey).toBe("");
  expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  const overridden = await readManagedSettings({ filePath, environment: { MANAS_PROVIDER_GENERATION_MODEL: "environment-answer" } });
  expect(overridden.effective.providers.generation.model).toBe("environment-answer");
  expect(overridden.saved.providers.generation.model).toBe("answer-new");
  expect(overridden.environmentOverrides).toContain("generation.model");
  const secretOverride = await readManagedSettings({ filePath, environment: { MANAS_PROVIDER_GENERATION_API_KEY: "environment-secret" } });
  expect(secretOverride.environmentOverrides).toContain("generation.api_key");
  expect(JSON.stringify(secretOverride)).not.toContain("environment-secret");
  await expect(updateManagedSettings({ filePath, expectedRevision: initial.revision, patch, environment: {} })).rejects.toMatchObject({ code: "settings_stale" });
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("concurrent settings saves serialize and reject stale revisions without leaving temporary files", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-settings-concurrent-")), filePath = join(root, "config.json");
 try {
  const initial = await readManagedSettings({ filePath, environment: {} });
  const first = updateManagedSettings({ filePath, expectedRevision: initial.revision, patch: { automation: { managedWrites: true } }, environment: {} });
  const second = updateManagedSettings({ filePath, expectedRevision: initial.revision, patch: { providers: { generation: { endpoint: "http://localhost:8000/v1", model: "answer", privacy: "local" } } }, environment: {} });
  const results = await Promise.allSettled([first, second]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect((await readdir(root)).sort()).toEqual(["config.json"]);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("managed settings rejects invalid model and privacy combinations before saving", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-settings-invalid-")), filePath = join(root, "config.json");
 try {
  const initial = await readManagedSettings({ filePath, environment: {} });
  await expect(previewManagedSettings({ filePath, expectedRevision: initial.revision, patch: { providers: { generation: { endpoint: "https://hosted.example.invalid", model: "x", privacy: "local" } } }, environment: {} })).rejects.toThrow("local provider must use a loopback endpoint");
  expect(await readdir(root)).toEqual([]);
 } finally { await rm(root, { recursive: true, force: true }); }
});


test("managed settings report the running installation paths without persisting runtime overrides", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-settings-runtime-paths-")), filePath = join(root, "config.json");
 await writeFile(filePath, JSON.stringify({ configVersion: 1, archiveRoot: join(root, "saved-brain"), stateRoot: join(root, "saved-state") }));
 try {
  const runtimePaths = { archiveRoot: join(root, "active-brain"), stateRoot: join(root, "active-state"), launchAgentPath: join(root, "active.plist") };
  const current = await readManagedSettings({ filePath, environment: {}, runtimePaths });
  expect(current.effective).toMatchObject(runtimePaths);
  expect(current.saved).toMatchObject({ archiveRoot: join(root, "saved-brain"), stateRoot: join(root, "saved-state") });
  const preview = await previewManagedSettings({ filePath, expectedRevision: current.revision, patch: { automation: { managedWrites: true } }, environment: {}, runtimePaths });
  expect(preview.effective).toMatchObject(runtimePaths);
  expect(preview.saved.archiveRoot).toBe(join(root, "saved-brain"));
  expect(JSON.parse(await readFile(filePath, "utf8"))).not.toHaveProperty("active-brain");
 } finally { await rm(root, { recursive: true, force: true }); }
});
