import { resolve } from "node:path";
import { loadConfig } from "../src/config";
import { callLocalService } from "../src/local-service";
import { runLocalManagerTask } from "../src/local-manager";
import { executableCommand } from "../src/executable";
import type { LaunchctlRunner } from "../src/service-installation";
function option(name: string) { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined; }
const task = option("--task"), configPath = option("--config");
if (!task || !configPath) throw new Error("task and config are required");
const config = await loadConfig({ filePath: configPath });
const launchctl: LaunchctlRunner = async (args) => ({ exitCode: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" });
await runLocalManagerTask(config, task, {
 callService: (operation) => callLocalService(config, operation, {}, { timeoutMs: 2000 }),
 startService: async (input) => {
  const executable = executableCommand({ execPath: process.execPath, bunPath: Bun.which("bun") ?? undefined, entrypoint: resolve(process.cwd(), "src/cli.ts") });
  const child = Bun.spawn([...executable, "service", "start", "--config", input.configPath, "--repo", input.repositoryRoot, "--store", input.storePath], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  child.unref();
 },
 launchctl,
});
