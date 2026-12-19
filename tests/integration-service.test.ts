import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config";
import { callLocalService, startLocalService } from "../src/local-service";
import { providerNames } from "../src/integrations/types";

test("CLI uses the authenticated canonical service and never forwards supplied credentials or remote targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "manas-int-"));
  try {
    const config = {
      ...defaultConfig({}),
      stateRoot: join(root, "state"),
      archiveRoot: join(root, "archive"),
    };
    const path = join(root, "config.json");
    await Bun.write(path, JSON.stringify(config));
    const service = await startLocalService({
      config,
      repositoryRoot: join(root, "brain"),
      storePath: join(root, "store"),
      worker: false,
    });
    try {
      const run = async (...args: string[]) => {
        const child = Bun.spawn(
          [
            process.execPath,
            "src/cli.ts",
            "--config",
            path,
            "integrations",
            ...args,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, code };
      };
      for (const p of providerNames) {
        const result = await run(p, "status", "--json");
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: true,
          data: { provider: p, connections: [], sources: [] },
        });
      }
      for (const args of [
        ["connect", "--name", "a", "--token", "private-credential"],
        ["status", "--mcp-url", "https://example.invalid"],
        ["connect", "--name", "a", "--input", "private-credential"],
      ]) {
        const result = await run("github", ...args);
        expect(result.code).not.toBe(0);
        expect(JSON.stringify(result)).not.toContain("private-credential");
      }
      await expect(
        callLocalService(
          config,
          "integrations.status",
          { provider: "drive" },
          { token: "invalid" },
        ),
      ).rejects.toMatchObject({ code: "unauthorized" });
      await expect(
        callLocalService(
          config,
          "integrations.status",
          { provider: "drive" },
          { context: { scope: "read" } },
        ),
      ).rejects.toThrow();
      await expect(
        callLocalService(config, "integrations.connect", {
          provider: "drive",
          name: "a",
          token: "private-credential",
        }),
      ).rejects.toThrow();
      const store = service.engine.store!;
      const { brainId } = await service.engine.repository.getIdentity();
      await store.query(
        "INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name) VALUES ('c',$1,'drive','owner','work','Owner')",
        [brainId],
      );
      await store.query(
        "INSERT INTO brain_integration_sources(id,brain_id,provider,connection_id,alias,client,resource_id,resource,revision) VALUES ('a',$1,'drive','c','docs','alpha','folder','{}','v1')",
        [brainId],
      );
      const manual = await run("drive", "sync", "--source", "docs");
      expect(JSON.parse(manual.stdout).data.jobId).toBeString();
      const schedule = await run(
        "drive",
        "schedule",
        "--source",
        "docs",
        "--daily",
      );
      expect(JSON.parse(schedule.stdout).data).toMatchObject({
        enabled: false,
        waitingForBaseline: true,
      });
      expect(
        await store.query(
          "SELECT payload FROM brain_jobs WHERE type='integration-sync'",
        ),
      ).toEqual([{ payload: { brainId, sourceId: "a", revision: "v1" } }]);
      expect(
        JSON.parse(
          (await run("drive", "schedule", "--source", "docs", "--off")).stdout,
        ).data,
      ).toMatchObject({ enabled: false, waitingForBaseline: false });
    } finally {
      await service.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
