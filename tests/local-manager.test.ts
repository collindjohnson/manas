import { afterEach, expect } from "bun:test";
import { maintenanceTests, waitForMaintenance } from "./maintenance-test-support";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "../src/config";
import { startLocalService, callLocalService } from "../src/local-service";
import { BrainRepository } from "../src/brain/repository";
import { openPgliteBrainStore } from "../src/brain/store";
import { indexBrainRepository } from "../src/brain/pglite-indexer";
import { acquireStoreOwnership } from "../src/brain/ownership";
import { createRuntimeBackup, verifyRuntimeBackup } from "../src/runtime-backup";
import { prepareLocalManagerTask, runLocalManagerTask, markLocalManagerHandoff, waitForLocalManagerOrigin, localManagerTaskStatus } from "../src/local-manager";
import { installService, previewServiceInstallation, serviceInstallationStatus, type LaunchctlRunner } from "../src/service-installation";
import { previewArchiveMigration } from "../src/archive-migration";
import { loadCanonicalSelection, shadowArchiveMigration } from "../src/canonical-runtime";
const exec = promisify(execFile), roots: string[] = [];
const { test, track, drain, cleanup } = maintenanceTests();
afterEach(async () => { await drain(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); }, 90_000);

test("task-scoped local manager authenticates once, stops the service, backs up offline, and restarts", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-")); roots.push(root);
 const repository = new BrainRepository(join(root, "brain")); await repository.initialize();
 await exec("git", ["-C", repository.root, "config", "user.name", "Test"]); await exec("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
 await repository.putPage("notes/backup.md", "A local manager task creates this backup.");
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") }, storePath = join(root, "store");
 const store = await openPgliteBrainStore(storePath);
 try { await indexBrainRepository(store, repository); } finally { await store.close(); }
 const task = await prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: repository.root, storePath }, { kind: "backup.create", repositoryRoot: repository.root, storePath, destination: join(root, "backup") });
 let serviceRunning = true, serviceStarts = 0;
 const mainLocks = [await acquireStoreOwnership(join(config.stateRoot, "service"))];
 cleanup(() => { for (const release of mainLocks.reverse()) release(); });
 mainLocks.push(await acquireStoreOwnership(storePath));
 let locksReleased = false;
 const releaseMainLocks = () => { if (locksReleased) return; locksReleased = true; for (const release of mainLocks.reverse()) release(); };
 const launchctl: LaunchctlRunner = async (args) => ({ exitCode: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; setTimeout(releaseMainLocks, 5_500); return { stopping: true }; }
  if (operation === "ui.open") return { url: "http://127.0.0.1:8181/#ticket=fresh-owner-login" };
  throw new Error("unexpected service operation");
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { expect(locksReleased).toBe(true); serviceStarts++; serviceRunning = true; }, launchctl, keepAliveMs: 10_000 }));
 const origin = await waitForLocalManagerOrigin(config, task.id);
 expect(await (await fetch(origin + String.fromCharCode(47) + "app.js")).text()).toContain('message.textContent="Task page closed. Return to Manas when ready."');
 const loginResponse = await fetch(origin + "/api/login", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket: task.ticket }) });
 const login = await loginResponse.json() as any, cookie = loginResponse.headers.get("set-cookie")!.split(";")[0]!;
 expect(loginResponse.status).toBe(200);
 expect((await fetch(origin + "/api/login", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket: task.ticket }) })).status).toBe(400);
 const post = (path: string, csrf: string) => fetch(origin + "/api/" + path, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-CSRF": csrf }, body: "{}" });
 expect((await (await post("status", login.data.csrf)).json() as any).data.phase).toBe("waiting");
 expect((await post("status", "wrong-csrf")).status).toBe(400);
 await markLocalManagerHandoff(config.stateRoot, task.id);
 await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete");
 expect(await localManagerTaskStatus(config, task.id)).toMatchObject({ kind: "backup.create", phase: "complete", result: { credentialsIncluded: false } });
 expect(serviceRunning).toBe(true); expect(serviceStarts).toBe(1);
 expect((await verifyRuntimeBackup(join(root, "backup"))).entries.length).toBeGreaterThan(0);
 expect((await (await post("status", login.data.csrf)).json() as any).data.phase).toBe("complete");
 const reopen = await post("reopen", login.data.csrf); expect((await reopen.json() as any).data.url).toContain("fresh-owner-login");
 await post("close", login.data.csrf);
 await running;
 releaseMainLocks();
}, 90_000);

test("local manager resumes an interrupted backup at the same approved destination", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-resume-")); roots.push(root);
 const repository = new BrainRepository(join(root, "brain")); await repository.initialize();
 await exec("git", ["-C", repository.root, "config", "user.name", "Test"]); await exec("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
 await repository.putPage("notes/resume.md", "Resume the exact approved backup destination.");
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") }, storePath = join(root, "store"), destination = join(root, "backup");
 const store = await openPgliteBrainStore(storePath);
 try { await indexBrainRepository(store, repository); } finally { await store.close(); }
 let interrupted = false;
 await expect(createRuntimeBackup(config, { repositoryRoot: repository.root, storePath, destination }, { onEntryCopied: () => { if (!interrupted) { interrupted = true; throw new Error("simulated process interruption"); } } })).rejects.toThrow("simulated process interruption");
 const task = await prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: repository.root, storePath }, { kind: "backup.create", repositoryRoot: repository.root, storePath, destination });
 let serviceRunning = true, starts = 0;
 const launchctl: LaunchctlRunner = async (args) => ({ exitCode: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; return { stopping: true }; }
  throw new Error("unexpected service operation");
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { starts++; serviceRunning = true; }, launchctl, keepAliveMs: 5 }));
 await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id); await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete"); await running;
 expect(await localManagerTaskStatus(config, task.id)).toMatchObject({ phase: "complete", result: { message: "Backup created and verified." } });
 expect((await verifyRuntimeBackup(destination)).entries.length).toBeGreaterThan(0);
 expect(serviceRunning).toBe(true); expect(starts).toBe(1);
});

test("local manager never accepts arbitrary maintenance commands", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-")); roots.push(root);
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 await expect(prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: root, storePath: join(root, "store") }, { kind: "shell.exec", command: "whoami" } as never)).rejects.toThrow("unsupported local maintenance operation");
});

test("service.restart is an enumerated task that stops and restarts the original service", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-apply-")); roots.push(root);
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const context = { configPath: join(root, "config.json"), repositoryRoot: join(root, "brain"), storePath: join(root, "store") };
 const task = await prepareLocalManagerTask(config, context, { kind: "service.restart" });
 let serviceRunning = true, starts = 0, stops = 0;
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { stops++; serviceRunning = false; return { stopping: true }; }
  if (operation === "ui.open") return { url: "http://127.0.0.1:8181/#ticket=fresh-owner-login" };
  throw new Error("unexpected service operation: " + operation);
 };
 const launchctl: LaunchctlRunner = async () => ({ exitCode: 113, stdout: "", stderr: "" });
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async (received) => { expect(received).toEqual(context); starts++; serviceRunning = true; }, launchctl, keepAliveMs: 5 }));
 await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id); await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete"); await running;
 expect(await localManagerTaskStatus(config, task.id)).toMatchObject({ kind: "service.restart", phase: "complete", restartRequired: true, result: { message: "Manas restarted using its current configuration." } });
 expect({ serviceRunning, starts, stops }).toEqual({ serviceRunning: true, starts: 1, stops: 1 });
});

test("service.stop leaves a task-scoped page that can restart the service", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-stop-")); roots.push(root);
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const context = { configPath: join(root, "config.json"), repositoryRoot: join(root, "brain"), storePath: join(root, "store") };
 const task = await prepareLocalManagerTask(config, context, { kind: "service.stop" });
 let serviceRunning = true, starts = 0;
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; return { stopping: true }; }
  throw new Error("unexpected service operation: " + operation);
 };
 const launchctl: LaunchctlRunner = async () => ({ exitCode: 113, stdout: "", stderr: "" });
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async (received) => { expect(received).toEqual(context); starts++; await new Promise((resolve) => setTimeout(resolve, 100)); serviceRunning = true; }, launchctl, keepAliveMs: 10_000 }));
 const origin = await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id);
 await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete");
 const stopped = await localManagerTaskStatus(config, task.id);
 expect(stopped).toMatchObject({ kind: "service.stop", phase: "complete", restartRequired: false, canStart: true, result: { message: "Manas has stopped. This task page can start it again when you are ready." } });
 const loginUrl = new URL("api/login", origin), loginResponse = await fetch(loginUrl, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket: task.ticket }) });
 const login = await loginResponse.json() as any, cookie = loginResponse.headers.get("set-cookie")!.split(";")[0]!;
 const startUrl = new URL("api/start", origin), startInput = { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-CSRF": login.data.csrf }, body: "{}" };
 const startPending = fetch(startUrl, startInput);
 await new Promise((resolve) => setTimeout(resolve, 20));
 const duplicateStart = await fetch(startUrl, startInput), startResponse = await startPending;
 expect(duplicateStart.status).toBe(400);
 expect(startResponse.status).toBe(200);
 expect(await startResponse.json()).toMatchObject({ ok: true, data: { canStart: false, restartRequired: true, result: { restarted: true, message: "Manas started using its current configuration." } } });
 expect({ serviceRunning, starts }).toEqual({ serviceRunning: true, starts: 1 });
 await fetch(new URL("api/close", origin), { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-CSRF": login.data.csrf }, body: "{}" });
 await running;
});

test("service.install applies the reviewed owned LaunchAgent through the offline manager", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-install-")); roots.push(root);
 const config = { ...defaultConfig({}), stateRoot: join(root, "state"), launchAgentPath: join(root, "agents", "legacy.plist") };
 const context = { configPath: join(root, "config.json"), repositoryRoot: join(root, "brain"), storePath: join(root, "store") };
 const binary = join(root, "manas"); await writeFile(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 }); await writeFile(context.configPath, "{}"); await mkdir(context.repositoryRoot);
 const target = { installedBinary: binary, configPath: context.configPath, repositoryRoot: context.repositoryRoot, storePath: context.storePath };
 const preview = await previewServiceInstallation(config, target);
 const task = await prepareLocalManagerTask(config, context, { kind: "service.install", binary, fingerprint: preview.fingerprint });
 let serviceRunning = true, loaded = false, stops = 0;
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { stops++; serviceRunning = false; return { stopping: true }; }
  throw new Error("unexpected service operation: " + operation);
 };
 const launchctl: LaunchctlRunner = async (args) => {
  if (args[0] === "print") return { exitCode: loaded ? 0 : 113, stdout: "", stderr: "" };
  if (args[0] === "bootstrap") { loaded = true; serviceRunning = true; }
  if (args[0] === "bootout") { loaded = false; serviceRunning = false; }
  return { exitCode: 0, stdout: "", stderr: "" };
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { throw new Error("successful launchd activation must not spawn a second service"); }, launchctl, keepAliveMs: 2_000 }));
 await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id);
 await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete");
 expect(await localManagerTaskStatus(config, task.id)).toMatchObject({ kind: "service.install", phase: "complete", restartRequired: true, result: { installed: true, changed: true, message: "Manas service is installed and running." } });
 expect(await serviceInstallationStatus(config, launchctl)).toMatchObject({ installed: true, owned: true, loaded: true });
 expect({ loaded, serviceRunning, stops }).toEqual({ loaded: true, serviceRunning: true, stops: 1 });
 await running;
});

test("service.uninstall removes only the owned LaunchAgent and leaves Manas stopped", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-uninstall-")); roots.push(root);
 const config = { ...defaultConfig({}), stateRoot: join(root, "state"), launchAgentPath: join(root, "agents", "legacy.plist") };
 const context = { configPath: join(root, "config.json"), repositoryRoot: join(root, "brain"), storePath: join(root, "store") };
 const binary = join(root, "manas"); await writeFile(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 }); await writeFile(context.configPath, "{}"); await mkdir(context.repositoryRoot);
 const target = { installedBinary: binary, configPath: context.configPath, repositoryRoot: context.repositoryRoot, storePath: context.storePath };
 let loaded = false, serviceRunning = false, starts = 0;
 const launchctl: LaunchctlRunner = async (args) => {
  if (args[0] === "print") return { exitCode: loaded ? 0 : 113, stdout: "", stderr: "" };
  if (args[0] === "bootstrap") { loaded = true; serviceRunning = true; }
  if (args[0] === "bootout") { loaded = false; serviceRunning = false; }
  return { exitCode: 0, stdout: "", stderr: "" };
 };
 await installService(config, target, launchctl);
 const task = await prepareLocalManagerTask(config, context, { kind: "service.uninstall" });
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  throw new Error("unexpected service operation: " + operation);
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { starts++; serviceRunning = true; }, launchctl, keepAliveMs: 5 }));
 await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id); await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete"); await running;
 expect(await localManagerTaskStatus(config, task.id)).toMatchObject({ kind: "service.uninstall", phase: "complete", restartRequired: false, result: { removed: true, preserved: false, message: "The owned Manas service was removed." } });
 expect(await serviceInstallationStatus(config, launchctl)).toMatchObject({ installed: false, owned: false, loaded: false });
 expect({ loaded, serviceRunning, starts }).toEqual({ loaded: false, serviceRunning: false, starts: 0 });
});

test("offline manager applies, activates, and rolls back a reviewed archive migration", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-migration-")); roots.push(root);
 const source = join(root, "legacy"), target = join(root, "new-brain"), stateRoot = join(root, "state");
 await mkdir(source, { recursive: true });
 await writeFile(join(source, "note.md"), "---\nmanas_id: migration-note\n---\n\nThe telescope migration is verified.");
 const config = { ...defaultConfig({}), stateRoot, archiveRoot: source, launchAgentPath: join(root, "launch", "config.json") };
 const context = { configPath: join(root, "config.json"), repositoryRoot: join(root, "current-brain"), storePath: join(root, "current-store") };
 await mkdir(context.repositoryRoot); await writeFile(context.configPath, JSON.stringify({ stateRoot }));
 const preview = await previewArchiveMigration(source, target, stateRoot);
 let serviceRunning = false, loaded = false, starts = 0, bootstraps = 0;
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; return { stopping: true }; }
  throw new Error("unexpected service operation: " + operation);
 };
 const launchctl: LaunchctlRunner = async (args) => {
  if (args[0] === "print") return { exitCode: loaded ? 0 : 113, stdout: "", stderr: "" };
  if (args[0] === "bootout") { loaded = false; serviceRunning = false; }
  if (args[0] === "bootstrap") { loaded = true; serviceRunning = true; bootstraps++; }
  return { exitCode: 0, stdout: "", stderr: "" };
 };
 await installService(config, { installedBinary: process.execPath, configPath: context.configPath, repositoryRoot: context.repositoryRoot, storePath: context.storePath }, launchctl);
 const runTask = async (input: Parameters<typeof prepareLocalManagerTask>[2]) => {
  const task = await prepareLocalManagerTask(config, context, input);
  const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { starts++; serviceRunning = true; }, launchctl, keepAliveMs: 5 }));
  await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id); await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete"); await running;
  return await localManagerTaskStatus(config, task.id);
 };
 expect(await runTask({ kind: "migration.resume", migrationId: preview.id })).toMatchObject({ kind: "migration.resume", phase: "complete", result: { status: "verified", migrationId: preview.id, files: 1 } });
 const shadow = await shadowArchiveMigration(config, preview.id, ["telescope"]);
 expect(shadow.queries).toHaveLength(1);
 expect(await runTask({ kind: "migration.activate", migrationId: preview.id, expectedCommit: shadow.commit, acceptShadowDifferences: true })).toMatchObject({ kind: "migration.activate", phase: "complete", result: { mode: "canonical", migrationId: preview.id } });
 expect(await loadCanonicalSelection(config)).toMatchObject({ mode: "canonical", migrationId: preview.id, repositoryRoot: await realpath(target) });
 expect(await readFile(join(root, "launch", "com.collindjohnson.manas.service.plist"), "utf8")).toContain(await realpath(target));
 expect(await runTask({ kind: "migration.rollback", migrationId: preview.id })).toMatchObject({ kind: "migration.rollback", phase: "complete", result: { mode: "legacy", migrationId: preview.id } });
 expect(await loadCanonicalSelection(config)).toMatchObject({ mode: "legacy", migrationId: preview.id });
 expect(await readFile(join(root, "launch", "com.collindjohnson.manas.service.plist"), "utf8")).toContain(context.repositoryRoot);
 expect({ serviceRunning, starts, bootstraps }).toEqual({ serviceRunning: true, starts: 0, bootstraps: 4 });
}, 90_000);

test("a failed offline operation still restarts the stopped service", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-restart-")); roots.push(root);
 const repository = new BrainRepository(join(root, "brain")); await repository.initialize();
 await exec("git", ["-C", repository.root, "config", "user.name", "Test"]); await exec("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
 await repository.putPage("notes/restart.md", "Restart after a failed task.");
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") }, storePath = join(root, "store"), destination = join(root, "existing-backup");
 const store = await openPgliteBrainStore(storePath);
 try { await indexBrainRepository(store, repository); } finally { await store.close(); }
 const { mkdir } = await import("node:fs/promises"); await mkdir(destination);
 const task = await prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: repository.root, storePath }, { kind: "backup.create", repositoryRoot: repository.root, storePath, destination });
 let serviceRunning = true, starts = 0;
 const launchctl: LaunchctlRunner = async (args) => ({ exitCode: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; return { stopping: true }; }
  throw new Error("unexpected service operation");
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { starts++; serviceRunning = true; }, launchctl, keepAliveMs: 5 }));
 await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id); await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "failed"); await running;
 const status = await localManagerTaskStatus(config, task.id);
 expect(status).toMatchObject({ phase: "failed", error: { code: "destination_exists", message: "That destination already exists. Manas preserves existing folders." } });
 expect(JSON.stringify(status)).not.toContain(root);
 expect(serviceRunning).toBe(true); expect(starts).toBe(1);
});

test("a restored maintenance task offers retry after the original service fails to restart", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-restart-failure-")); roots.push(root);
 const repository = new BrainRepository(join(root, "brain")); await repository.initialize();
 await exec("git", ["-C", repository.root, "config", "user.name", "Test"]); await exec("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
 await repository.putPage("notes/restart-failure.md", "Keep the manager available if restart fails.");
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") }, storePath = join(root, "store"), backupPath = join(root, "source-backup"), destination = join(root, "restored");
 const store = await openPgliteBrainStore(storePath);
 try { await indexBrainRepository(store, repository); } finally { await store.close(); }
 await createRuntimeBackup(config, { repositoryRoot: repository.root, storePath, destination: backupPath });
 const task = await prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: repository.root, storePath }, { kind: "backup.restore", backupPath, destination });
 let serviceRunning = true, starts = 0;
 const launchctl: LaunchctlRunner = async (args) => ({ exitCode: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; return { stopping: true }; }
  if (operation === "ui.open") return { url: "http://127.0.0.1:8181/#ticket=fresh-owner-login" };
  throw new Error("unexpected service operation");
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { starts++; if (starts < 3) throw Object.assign(new Error("service spawn failed"), { code: "spawn_failed" }); serviceRunning = true; }, launchctl, keepAliveMs: 10_000 }));
 const origin = await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id);
 const status = await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "failed");
 expect(status).toMatchObject({ phase: "failed", result: { message: "A separate restored installation was created. Reconnect credentials and review paused work before using it." }, error: { code: "service_restart_failed", message: "The maintenance action finished, but Manas did not restart.", suggestedFix: "Start Manas from its normal launcher." }, nextStep: "Manas could not restart. Choose Start Manas here to retry; after it starts, open Manas and sign in for a fresh owner sign-in.", canStart: true });
 expect(JSON.stringify(status)).not.toContain(root);
 expect(serviceRunning).toBe(false);
 const script = await (await fetch(origin + "/app.js")).text(); expect(script).toContain("v.error?.code===\"service_restart_failed\")"); expect(script).toContain("if(v.canStart");
 const loginResponse = await fetch(origin + "/api/login", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket: task.ticket }) });
 const login = await loginResponse.json() as any, cookie = loginResponse.headers.get("set-cookie")!.split(";")[0]!;
 const startInput = { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-CSRF": login.data.csrf }, body: "{}" };
 const startUrl = new URL("api/start", origin);
 const restoreReceipt = await readFile(join(destination, "restore-receipt.json"), "utf8");
 const retry = await fetch(startUrl, startInput); expect(retry.status).toBe(200); expect(await retry.json()).toMatchObject({ ok: true, data: { phase: "failed", canStart: true, error: { code: "service_restart_failed" } } });
 const start = await fetch(startUrl, startInput); expect(start.status).toBe(200); expect(await start.json()).toMatchObject({ ok: true, data: { phase: "complete", canStart: false, restartRequired: true, result: { restarted: true, message: "A separate restored installation was created. Reconnect credentials and review paused work before using it.", restartMessage: "Manas started using its current configuration." } } });
 expect(script).toContain("v.result?.restartMessage");
 expect({ starts, serviceRunning }).toEqual({ starts: 3, serviceRunning: true });
 expect(await readFile(join(destination, "restore-receipt.json"), "utf8")).toBe(restoreReceipt);
 const reopen = await fetch(origin + "/api/reopen", startInput);
 expect(reopen.status).toBe(200);
 expect((await reopen.json() as any).data.url).toContain("fresh-owner-login");
 await fetch(origin + "/api/close", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-CSRF": login.data.csrf }, body: "{}" });
 await running;
}, 90_000);


test("task-scoped restore creates a separate installation and keeps the original active", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-local-manager-restore-")); roots.push(root);
 const repository = new BrainRepository(join(root, "brain")); await repository.initialize();
 await exec("git", ["-C", repository.root, "config", "user.name", "Test"]); await exec("git", ["-C", repository.root, "config", "user.email", "test@example.invalid"]);
 await repository.putPage("notes/restore.md", "Restore into a new installation.");
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") }, storePath = join(root, "store"), backupPath = join(root, "backup");
 const store = await openPgliteBrainStore(storePath);
 try { await indexBrainRepository(store, repository); } finally { await store.close(); }
 await createRuntimeBackup(config, { repositoryRoot: repository.root, storePath, destination: backupPath });
 const destination = join(root, "restored"), task = await prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: repository.root, storePath }, { kind: "backup.restore", backupPath, destination });
 let serviceRunning = true, starts = 0;
 const launchctl: LaunchctlRunner = async (args) => ({ exitCode: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
 const callService = async (operation: string) => {
  if (operation === "service.status") { if (!serviceRunning) throw Object.assign(new Error("service unavailable"), { code: "service_unavailable" }); return { running: true }; }
  if (operation === "service.stop") { serviceRunning = false; return { stopping: true }; }
  throw new Error("unexpected service operation");
 };
 const running = track(runLocalManagerTask(config, task.id, { callService, startService: async () => { starts++; serviceRunning = true; }, launchctl, keepAliveMs: 5 }));
 await waitForLocalManagerOrigin(config, task.id); await markLocalManagerHandoff(config.stateRoot, task.id); await waitForMaintenance(() => localManagerTaskStatus(config, task.id), "complete"); await running;
 const status = await localManagerTaskStatus(config, task.id);
 expect(status).toMatchObject({ phase: "complete", kind: "backup.restore", result: { credentialsReconnectionRequired: true, clientsReinstallationRequired: true, jobsRequireReview: true } });
 const receipt = JSON.parse(await readFile(join(destination, "restore-receipt.json"), "utf8")), realDestination = await realpath(destination);
 expect(receipt).toMatchObject({ repositoryRoot: join(realDestination, "brain"), storePath: join(realDestination, "operational"), credentialsReconnectionRequired: true });
 expect(repository.root).toBe(join(root, "brain")); expect(serviceRunning).toBe(true); expect(starts).toBe(1);
});


async function recordedPid(path: string) {
 try { return Number(await readFile(path, "utf8")); }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function processAlive(pid: number) {
 try { process.kill(pid, 0); return true; }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}
async function waitForProcessExit(pid: number, timeoutMs = 10_000) {
 const deadline = performance.now() + timeoutMs;
 while (processAlive(pid) && performance.now() < deadline) await Bun.sleep(100);
 return !processAlive(pid);
}
async function stopTestProcess(pid: number | undefined) {
 if (!pid || !processAlive(pid)) return;
 process.kill(pid, "SIGTERM");
 if (await waitForProcessExit(pid, 3_000)) return;
 process.kill(pid, "SIGKILL");
 expect(await waitForProcessExit(pid)).toBe(true);
}

test("owner browser launches the separate manager, hands off a backup task, and returns a fresh owner sign-in", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-manager-browser-")); roots.push(root);
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") }, configPath = join(root, "config.json"), repositoryRoot = join(root, "brain"), storePath = join(root, "store");
 await (await import("node:fs/promises")).writeFile(configPath, JSON.stringify({ configVersion: 1, stateRoot: config.stateRoot }));
 const bun = Bun.which("bun")!;
 const managerPidPath = join(config.stateRoot, "test-manager.pid"), servicePidPath = join(config.stateRoot, "test-restarted-service.pid");
 const service = await startLocalService({ config, configFilePath: configPath, managerExecutable: [bun, resolve(process.cwd(), "tests/local-manager-child.ts")], repositoryRoot, storePath, worker: false });
 try {
  await exec("git", ["-C", service.engine.repository.root, "config", "user.name", "Test"]); await exec("git", ["-C", service.engine.repository.root, "config", "user.email", "test@example.invalid"]);
  await service.engine.repository.putPage("notes/manager.md", "The browser launched the offline manager.");
  const opened = await callLocalService(config, "ui.open") as { url: string }, url = new URL(opened.url), ticket = new URLSearchParams(url.hash.slice(1)).get("ticket")!;
  let cookie = "", csrf = "";
  const request = async (origin: string, path: string, body: unknown, headers: Record<string, string> = {}) => fetch(origin + "/api/" + path, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie, "X-Manas-CSRF": csrf, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  const ownerLogin = await request(url.origin, "login", { ticket }); cookie = ownerLogin.headers.get("set-cookie")!.split(";")[0]!; csrf = (await ownerLogin.json() as any).data.csrf;
  const prepared = await request(url.origin, "local-manager/prepare", { kind: "backup.create", destinationParent: root, directoryName: "browser-backup" });
  expect(prepared.status).toBe(200);
  const manager = await prepared.json() as any, managerUrl = new URL(manager.data.url), managerTicket = new URLSearchParams(managerUrl.hash.slice(1)).get("ticket")!;
  cookie = ""; csrf = "";
  const managerLogin = await request(managerUrl.origin, "login", { ticket: managerTicket }); cookie = managerLogin.headers.get("set-cookie")!.split(";")[0]!; csrf = (await managerLogin.json() as any).data.csrf;
  const status = await waitForMaintenance(async () => {
   const response = await request(managerUrl.origin, "status", {});
   expect(response.status).toBe(200);
   return (await response.json() as any).data;
  }, "complete");
  expect(status).toMatchObject({ phase: "complete", kind: "backup.create", result: { credentialsIncluded: false } });
  expect((await verifyRuntimeBackup(join(root, "browser-backup"))).entries.length).toBeGreaterThan(0);
  const newLogin = await request(managerUrl.origin, "reopen", {}); expect((await newLogin.json() as any).data.url).toContain("#ticket=");
  await request(managerUrl.origin, "close", {});
  const managerPid = await recordedPid(managerPidPath), restartedPid = await recordedPid(servicePidPath);
  expect(managerPid).toBeGreaterThan(0); expect(restartedPid).toBeGreaterThan(0);
  await callLocalService(config, "service.stop", {}, { timeoutMs: 2000 });
  expect(await waitForProcessExit(managerPid!, 30_000)).toBe(true);
  expect(await readFile(join(config.stateRoot, "test-restarted-service-exit"), "utf8")).toBe("0");
  expect(processAlive(restartedPid!)).toBe(false);
  (await acquireStoreOwnership(join(config.stateRoot, "service")))();
  (await acquireStoreOwnership(storePath))();
 } finally {
  await service.close();
  await stopTestProcess(await recordedPid(servicePidPath));
  await stopTestProcess(await recordedPid(managerPidPath));
 }
}, 90_000);
