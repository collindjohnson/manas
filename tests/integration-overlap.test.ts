import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPgliteBrainStore } from "../src/brain/store";
import { BrainRepository } from "../src/brain/repository";
import { defaultConfig } from "../src/config";
import { createRuntimeJobHandlers } from "../src/brain/runtime-jobs";
import { runOneJob } from "../src/brain/jobs";
import { requestIntegrationSync } from "../src/brain/integration-schedules";
import {
  searchVerifiedBrainRepository,
  searchVerifiedHybridBrainRepository,
} from "../src/brain/pglite-indexer";
import { asanaReader } from "../src/integrations/work";
import { Api } from "../src/integrations/api";
import type { Reader } from "../src/integrations/types";

test("overlapping Asana memberships preserve client isolation, labels and embeddings through removal, reopening and recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-overlap-"));
  const store = await openPgliteBrainStore("memory://");
  const repository = new BrainRepository(join(root, "brain"));
  try {
    await repository.initialize();
    for (const [name, value] of [
      ["user.name", "Test"],
      ["user.email", "test@example.invalid"],
    ])
      await Bun.$`git -C ${repository.root} config ${name} ${value}`;
    const { brainId } = await repository.getIdentity();
    const config = defaultConfig({
      MANAS_STATE: join(root, "state"),
      MANAS_ARCHIVE: join(root, "archive"),
    });
    const clock = new Date(Date.now() + 60000);
    const membership = new Set(["a", "b", "c"]);
    let changed = false,
      labels = 0;
    const read: Reader = async (s, checkpoint) => {
      const api = new Api("asana", "fixture", async (input) => {
        const url = new URL(input);
        if (url.pathname.endsWith("/events"))
          return Response.json({ data: [], sync: "cursor", has_more: false });
        if (url.pathname.endsWith("/stories"))
          return Response.json({
            data: [
              {
                resource_subtype: "comment_added",
                gid: "note",
                text: changed ? "Reopened" : "Accepted",
              },
            ],
          });
        if (url.pathname.endsWith("/tasks"))
          return Response.json({
            data: membership.has(s.id)
              ? [
                  {
                    gid: "one",
                    name: "Bayberry",
                    notes: "Estimate",
                    workspace: { gid: "workspace" },
                    completed: !changed,
                    completed_at: changed ? null : clock.toISOString(),
                    modified_at: clock.toISOString(),
                    permalink_url: "https://app.asana.com/one",
                  },
                ]
              : [],
          });
        return Response.json({
          data: { gid: s.id, workspace: { gid: "workspace" } },
        });
      });
      return asanaReader(api, { provider: "asana" }, s, checkpoint);
    };
    const embedding = {
      model: { id: "fixture", dimensions: 2 },
      embed: async (texts: string[]) => texts.map(() => [1, 0]),
    };
    const generation = {
      id: "fixture-model",
      async generate() {
        labels++;
        return JSON.stringify({ tags: ["Estimates"] });
      },
    };
    const handlers = createRuntimeJobHandlers({
      store,
      repository,
      workerId: "owner",
      providers: { embedding, generation },
      config,
      integrations: { read, now: () => clock },
    });
    await store.query(
      "INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name) VALUES ('x',$1,'asana','owner','work','Owner')",
      [brainId],
    );
    for (const id of membership)
      await store.query(
        "INSERT INTO brain_integration_sources(id,brain_id,provider,connection_id,alias,client,resource_id,resource,revision) VALUES ($1,$2,'asana','x',$1,$3,$1,$4::jsonb,'v1')",
        [
          id,
          brainId,
          id === "c" ? "beta" : "alpha",
          JSON.stringify({ id, parent: "workspace", kind: "project" }),
        ],
      );
    async function sync(sourceId: string) {
      await requestIntegrationSync(
        store,
        { sourceId, brainId, revision: "v1" },
        false,
        clock,
      );
      for (let n = 0; n < 50; n++) {
        const job = await runOneJob(store, "owner", handlers, { now: clock });
        if (!job) return;
        if (job.status !== "complete" && job.status !== "pending")
          throw Error(job.type + " " + job.status + " " + job.lastError);
      }
      throw Error("Did not drain");
    }
    const search = (client: string) =>
      searchVerifiedBrainRepository(
        store,
        repository,
        "Bayberry",
        20,
        brainId,
        ["client:" + client],
      );
    await sync("a");
    const first = await repository.snapshot();
    expect(first.pages[0].source?.provenance?.metadata?.labelingStatus).toBe(
      "complete",
    );
    expect(labels).toBeGreaterThan(0);
    await sync("b");
    expect((await repository.snapshot()).commit).toBe(first.commit);
    await sync("c");
    expect(await search("alpha")).toHaveLength(1);
    expect(await search("beta")).toHaveLength(1);
    membership.delete("a");
    await sync("a");
    expect(await search("alpha")).toHaveLength(1);
    changed = true;
    await sync("b");
    expect((await search("alpha"))[0].verifiedText).toContain("Reopened");
    expect((await search("beta"))[0].verifiedText).not.toContain("Reopened");
    membership.delete("b");
    await sync("b");
    expect(await search("alpha")).toHaveLength(0);
    expect(await search("beta")).toHaveLength(1);
    membership.add("a");
    await sync("a");
    const restored = await searchVerifiedHybridBrainRepository(
      store,
      repository,
      "semantic",
      {
        brainId,
        mode: "semantic",
        embeddingProvider: embedding,
        allowedAccessLabels: ["client:alpha"],
      },
    );
    expect(restored.map((r) => r.id)).toEqual([first.pages[0].id]);
    expect(await repository.listPages()).toHaveLength(2);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45000);
