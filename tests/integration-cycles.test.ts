import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPgliteBrainStore } from "../src/brain/store";
import { BrainRepository } from "../src/brain/repository";
import { defaultConfig } from "../src/config";
import { createRuntimeJobHandlers } from "../src/brain/runtime-jobs";
import { runOneJob } from "../src/brain/jobs";
import {
  requestIntegrationSync,
  setIntegrationSchedule,
} from "../src/brain/integration-schedules";
import { providerNames, type Reader } from "../src/integrations/types";
import {
  relatedBrainPages,
  searchVerifiedBrainRepository,
} from "../src/brain/pglite-indexer";

test("all provider selections run two daily worker cycles across restart and coalesce downtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-cycles-"));
  const db = join(root, "db");
  let store = await openPgliteBrainStore(db);
  const repository = new BrainRepository(join(root, "brain"));
  try {
    await repository.initialize();
    for (const [name, value] of [
      ["user.name", "Test"],
      ["user.email", "test@example.invalid"],
    ])
      await Bun.$`git -C ${repository.root} config ${name} ${value}`;
    const { brainId } = await repository.getIdentity();
    const target = (sourceId: string) => ({
      sourceId,
      brainId,
      revision: "v1",
    });
    const start = Date.now() + 60000;
    const config = defaultConfig({
      MANAS_STATE: join(root, "state"),
      MANAS_ARCHIVE: join(root, "archive"),
    });
    let clock = new Date(start);
    const visits = new Map<string, number>();
    const read: Reader = async (s) => {
      visits.set(s.provider, (visits.get(s.provider) ?? 0) + 1);
      const github = ["github", "vercel"].includes(s.provider)
        ? { repoId: "42", commit: "a".repeat(40) }
        : undefined;
      return {
        complete: true,
        reconcile: true,
        records: [
          {
            id: "shared",
            title: s.provider + " report",
            body:
              "Sequoia " +
              (clock.getTime() === start ? "initial" : "corrected"),
            kind: "record",
            github,
            url: "https://example.invalid/" + s.provider,
          },
        ],
      };
    };
    const cycle = async (day: number) => {
      clock = new Date(start + day * 86400000);
      const handlers = createRuntimeJobHandlers({
        store,
        repository,
        workerId: "test",
        providers: {},
        config,
        integrations: { read, now: () => clock },
      });
      for (let j = 0; j < 100; j++) {
        const job = await runOneJob(store, "test", handlers, { now: clock });
        if (!job) return;
        expect([job.type, job.lastError, job.status]).toEqual([
          job.type,
          undefined,
          "complete",
        ]);
      }
      throw Error("Worker did not drain");
    };
    for (const p of providerNames) {
      await store.query(
        "INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name) VALUES ($1,$2,$1,'owner','work','Owner')",
        [p, brainId],
      );
      await store.query(
        "INSERT INTO brain_integration_sources(id,brain_id,provider,connection_id,alias,client,resource_id,resource,revision) VALUES ($1,$2,$1,$1,'same','alpha','folder','{}','v1')",
        [p, brainId],
      );
      await requestIntegrationSync(store, target(p), true, clock);
    }
    await cycle(0);
    expect(await repository.listPages()).toHaveLength(10);
    await store.close();
    store = await openPgliteBrainStore(db);
    await cycle(1);
    const corrected = await repository.snapshot();
    await cycle(5);
    expect((await repository.snapshot()).commit).toBe(corrected.commit);
    expect([...visits.values()]).toEqual(Array(10).fill(3));
    const hits = await searchVerifiedBrainRepository(
      store,
      repository,
      "Sequoia",
      30,
      brainId,
      ["client:alpha"],
    );
    expect(hits).toHaveLength(10);
    expect(
      hits.every(
        (h) =>
          h.text.includes("corrected") &&
          h.metadata?.sourceUrl ===
            "https://example.invalid/" + h.metadata?.source,
      ),
    ).toBe(true);
    const deploy = hits.find((h) => h.metadata?.source === "vercel")!;
    expect(
      await relatedBrainPages(
        store,
        deploy.path,
        brainId,
        "local",
        ["client:alpha"],
        repository,
      ),
    ).toMatchObject([
      {
        path: hits.find((h) => h.metadata?.source === "github")!.path,
        relation: "outbound",
      },
    ]);
    await store.transaction((tx) =>
      setIntegrationSchedule(tx, target("stripe"), false, clock),
    );
    await cycle(6);
    expect(visits.get("stripe")).toBe(3);
    expect(visits.get("ga4")).toBe(4);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
