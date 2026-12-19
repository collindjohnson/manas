import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPgliteBrainStore } from "../src/brain/store";
import { BrainRepository } from "../src/brain/repository";
import { createFullOperationRegistry } from "../src/brain/operation-catalog";
import { integrationCli } from "../src/integrations/cli";
import type { Credential, Vault } from "../src/integrations/credentials";
import {
  manageIntegration,
  type NativeProviders,
} from "../src/brain/integration-management";

test("guided setup previews only the selected account, permits cancellation and binds daily sync to baseline", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-cli-"));
  const store = await openPgliteBrainStore("memory://"),
    repository = new BrainRepository(join(root, "brain"));
  try {
    await repository.initialize();
    const owner = { scope: "admin" as const, tenantId: "local" };
    const registry = createFullOperationRegistry({ repository, store });
    const operation = registry.get("integrations.status");
    expect(operation.requiredScope).toBe("admin");
    expect(operation.trustBoundary).toBe("local-only");
    const items = new Map<string, Credential>();
    const vault: Vault = {
      get: async (id) => items.get(id)!,
      put: async (id, c) => {
        items.set(id, c);
      },
      remove: async (id) => {
        items.delete(id);
      },
    };
    const reads: string[] = [];
    const native: NativeProviders = {
      verify: async (c) => ({ id: c.team!, name: "Same name" }),
      discover: async (p, id, account) => [
        { kind: "project", name: "Project", id: "project-" + account },
      ],
      read: async (s) => {
        reads.push(s.account_id);
        return {
          complete: true,
          records: [
            {
              id: "doc",
              title: "private-title",
              body: "private-body",
              url: "https://example.invalid",
              kind: "task",
            },
          ],
        };
      },
    };
    const deps = { store, repository, vault, native };
    const outputs: unknown[] = [];
    const call = async (op: string, input: Record<string, unknown>) => {
      outputs.push(input);
      return manageIntegration(deps, owner, op.split(".")[1], input);
    };
    const run = (args: string[], answers: string[] = [], team = "A") =>
      integrationCli(["asana", ...args], call, {
        vault,
        collect: async (provider) => ({
          provider,
          token: "private-credential",
          team,
        }),
        prompt: async () => answers.shift()!,
        show: (value) => outputs.push(value),
      });
    await expect(
      manageIntegration(deps, { ...owner, allowedAccessLabels: [] }, "status", {
        provider: "asana",
      }),
    ).rejects.toThrow();
    await expect(
      run(["connect", "--name", "a", "--token", "secret"]),
    ).rejects.toThrow();
    await run(["connect", "--name", "b"], [], "B");
    await expect(
      run(["setup"], ["a", "project-A", "client-a", "src", "n"]),
    ).resolves.toMatchObject({ cancelled: true });
    expect(reads).toEqual(["A"]);
    expect(await repository.listPages()).toHaveLength(0);
    expect(
      await store.query("SELECT id FROM brain_job_schedules"),
    ).toHaveLength(0);
    expect(await store.query("SELECT id FROM brain_jobs")).toHaveLength(0);
    await expect(
      run([
        "select",
        "--connection",
        "b",
        "--client",
        "client-b",
        "--project",
        "project-A",
        "--as",
        "src2",
      ]),
    ).rejects.toThrow("verified");
    await run(["setup"], ["a", "project-A", "client-a", "src", "y"]);
    expect(
      await store.query("SELECT enabled FROM brain_job_schedules"),
    ).toEqual([{ enabled: false }]);
    const jobs = await store.query("SELECT payload FROM brain_jobs");
    expect(jobs).toHaveLength(1);
    outputs.push(jobs, await run(["status", "--source", "src", "--json"]));
    expect(JSON.stringify(outputs)).not.toContain("private-");
    expect([...items.keys()].every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
    await run(["disconnect", "--connection", "a"], ["a"]);
    expect(items.size).toBe(1);
    expect(await store.query("SELECT status FROM brain_jobs")).toEqual([
      { status: "cancelled" },
    ]);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
