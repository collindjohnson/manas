import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config";
import { prepareLocalManagerTask, startLocalManagerServer, markLocalManagerHandoff, localManagerTaskStatus } from "../src/local-manager";

test("maintenance handoff and concurrent ticket redemption preserve a single session", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-manager-race-"));
 const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
 const task = await prepareLocalManagerTask(config, { configPath: join(root, "config.json"), repositoryRoot: join(root, "brain"), storePath: join(root, "store") }, { kind: "service.stop" });
 const server = await startLocalManagerServer(config, task.id);
 try {
  const login = () => fetch(server.origin + "/api/login", { method: "POST", headers: { Origin: server.origin, "Content-Type": "application/json" }, body: JSON.stringify({ ticket: task.ticket }) });
  const [first, second] = await Promise.all([login(), login(), markLocalManagerHandoff(config.stateRoot, task.id)]);
  expect([first.status, second.status].sort()).toEqual([200, 400]);
  expect((await localManagerTaskStatus(config, task.id)).phase).toBe("waiting");
  const recordPath = join(config.stateRoot, "local-manager", "tasks", task.id + ".json");
  const before = await readFile(recordPath, "utf8");
  expect(JSON.parse(before).handoffAt).toBeString();
  expect(JSON.parse(before).ticketUsedAt).toBeString();
  const accepted = first.status === 200 ? first : second, csrf = (await accepted.json() as any).data.csrf;
  const status = await fetch(server.origin + "/api/status", { method: "POST", headers: { Origin: server.origin, "Content-Type": "application/json", Cookie: accepted.headers.get("set-cookie")!.split(";")[0]!, "X-Manas-CSRF": csrf }, body: "{}" });
  expect(status.status).toBe(200);
  expect(await readFile(recordPath, "utf8")).toBe(before);
 } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});
