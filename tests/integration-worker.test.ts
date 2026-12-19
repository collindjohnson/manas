import {
  indexBrainRepository,
  searchVerifiedHybridBrainRepository,
  searchBrainRepository,
} from "../src/brain/pglite-indexer";
import { indexLocalEmbeddings } from "../src/brain/local-embeddings";
import { getAnswer, createAnswer } from "../src/brain/maintained-answers";
import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPgliteBrainStore } from "../src/brain/store";
import { BrainRepository } from "../src/brain/repository";
import {
  claimJob,
  completeJob,
  materializeDueSchedules,
} from "../src/brain/jobs";
import { requestIntegrationSync } from "../src/brain/integration-schedules";
import { runIntegrationJob } from "../src/brain/integration-worker";
import { IntegrationError, type Reader } from "../src/integrations/types";

test("replays a normalized page after a Git crash and restores confirmed access once", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-test-"));
  const store = await openPgliteBrainStore("memory://"),
    repository = new BrainRepository(join(root, "brain"));
  try {
    await repository.initialize();
    for (const [name, value] of [
      ["user.name", "Test"],
      ["user.email", "test@example.invalid"],
    ])
      await Bun.$`git -C ${repository.root} config ${name} ${value}`;
    const { brainId } = await repository.getIdentity();
    const target = { sourceId: "a", brainId, revision: "v1" };
    const now = () => new Date("2025-01-01T00:00:00Z");
    await store.query(
      "INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name) VALUES ('c',$1,'drive','owner','work','Owner')",
      [brainId],
    );
    await store.query(
      "INSERT INTO brain_integration_sources(id,brain_id,provider,connection_id,alias,client,resource_id,resource,revision) VALUES ('a',$1,'drive','c','folder','alpha','folder','{}','v1')",
      [brainId],
    );
    await requestIntegrationSync(store, target, true, now());
    let reads = 0;
    const read: Reader = async () => {
      reads++;
      return {
        records: [
          {
            id: "one",
            title: "Roadmap",
            body: "Unique phrase",
            url: "https://example.invalid/one",
            kind: "document",
          },
        ],
        complete: true,
        reconcile: true,
      };
    };
    const deps = { store, repository, workerId: "test", read, now };
    const job = (await claimJob(store, "test"))!;
    await expect(
      runIntegrationJob(
        {
          ...deps,
          afterWrite: async () => {
            throw Error("private");
          },
        },
        job,
      ),
    ).rejects.toThrow("persistence_failed");
    const before = await repository.snapshot();
    expect(before.pages).toHaveLength(1);
    expect(before.pages[0].accessLabels).toEqual(["client:alpha"]);
    expect(
      (
        await store.query(
          "SELECT last_success_at,last_error FROM brain_integration_sources",
        )
      )[0],
    ).toEqual({ last_success_at: null, last_error: "persistence_failed" });
    await runIntegrationJob(deps, job);
    await runIntegrationJob(deps, job); // the same job after a checkpoint/acknowledgment crash
    expect(reads).toBe(1);
    expect((await repository.snapshot()).commit).toBe(before.commit);
    await indexBrainRepository(store, repository);
    const context = {
      scope: "read" as const,
      principal: "client",
      allowedAccessLabels: ["client:alpha"],
    };
    const embeddingProvider = {
      model: { id: "local-test", dimensions: 2 },
      embed: async (texts: string[]) => texts.map(() => [1, 0]),
    };
    await indexLocalEmbeddings(store, embeddingProvider, 32, {
      brainId,
      tenantId: "local",
    });
    const semantic = () =>
      searchVerifiedHybridBrainRepository(store, repository, "semantic-only", {
        mode: "semantic",
        embeddingProvider,
        brainId,
        allowedAccessLabels: context.allowedAccessLabels,
      });
    const keyword = () =>
      searchBrainRepository(
        store,
        "Unique",
        20,
        brainId,
        context.allowedAccessLabels,
      );
    expect(await keyword()).toMatchObject([
      {
        metadata: {
          sourceUrl: "https://example.invalid/one",
          project: "alpha",
        },
      },
    ]);
    expect((await semantic())[0]?.citation.documentId).toBe(before.pages[0].id);
    expect(
      await searchBrainRepository(store, "Unique", 20, brainId, [
        "client:beta",
      ]),
    ).toHaveLength(0);
    const answers = {
      store,
      repository,
      provider: {
        generate: async (prompt: string) => {
          const data = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
          return JSON.stringify({
            answer: "Unique phrase",
            citations: [data.evidence[0].chunkId],
            knowledgeGaps: [],
          });
        },
      },
    };
    const answer = await createAnswer(answers, context, "Unique phrase");
    expect(answer.outcome).toBe("answered");
    await completeJob(store, job.id, "test");
    expect(
      await materializeDueSchedules(store, "local", new Date("2025-01-04")),
    ).toHaveLength(1);
    const next = async () => {
      let j = await claimJob(store, "test");
      while (j?.type === "projection") {
        await completeJob(store, j.id, "test");
        j = await claimJob(store, "test");
      }
      return j!;
    };
    const scheduled = await next();
    await expect(
      runIntegrationJob(
        {
          ...deps,
          read: async () => {
            throw new IntegrationError("unavailable");
          },
        },
        scheduled,
      ),
    ).rejects.toThrow("unavailable");
    expect((await repository.listPages())[0].stale).toBeFalsy();
    await expect(
      runIntegrationJob(
        {
          ...deps,
          read: async () => {
            throw new IntegrationError("revoked");
          },
        },
        scheduled,
      ),
    ).rejects.toThrow("revoked");
    expect(
      await store.query(
        "SELECT daily_requested FROM brain_integration_sources WHERE id=$1",
        [target.sourceId],
      ),
    ).toEqual([{ daily_requested: false }]);
    expect((await repository.listPages())[0].stale).toBe(true);
    expect(await getAnswer(answers, context, answer.answerId)).toMatchObject({
      freshness: "stale",
    });
    await indexBrainRepository(store, repository);
    expect(await keyword()).toHaveLength(0);
    expect(await semantic()).toHaveLength(0);
    await completeJob(store, scheduled.id, "test");
    await requestIntegrationSync(store, target, true, now());
    await runIntegrationJob(deps, await next());
    await indexBrainRepository(store, repository);
    expect(await keyword()).toHaveLength(1);
    expect(await semantic()).toHaveLength(1);
    expect(await repository.listPages()).toEqual([
      expect.objectContaining({ id: before.pages[0].id, stale: false }),
    ]);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

import { nativeProviders } from "../src/integrations/native";
import { startScan } from "../src/brain/integration-worker";

test("Stripe journals only aggregates across a crash and rechecks the verified account before replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "stripe-journal-"));
  const store = await openPgliteBrainStore("memory://"),
    repository = new BrainRepository(join(root, "brain"));
  try {
    await repository.initialize();
    await Bun.$`git -C ${repository.root} config user.name Test`;
    await Bun.$`git -C ${repository.root} config user.email test@example.invalid`;
    const { brainId } = await repository.getIdentity();
    const now = () => new Date("2025-01-03T15:00Z");
    const cp = startScan(null, now());
    cp.cursor = { next: "2025-01-02", rangeEnd: "2025-01-02" };
    await store.query(
      "INSERT INTO brain_integration_connections(id,brain_id,provider,account_id,alias,account_name) VALUES ('c',$1,'stripe','acct_fixture/test','work','Fixture')",
      [brainId],
    );
    await store.query(
      "INSERT INTO brain_integration_sources(id,brain_id,provider,connection_id,alias,client,resource_id,resource,revision,checkpoint) VALUES ('a',$1,'stripe','c','sales','alpha','acct_fixture',$2::jsonb,'v1',$3::jsonb)",
      [
        brainId,
        JSON.stringify({ id: "acct_fixture", mode: "test", kind: "account" }),
        JSON.stringify(cp),
      ],
    );
    let reads = 0,
      account = "acct_fixture";
    const native = nativeProviders(
      {
        get: async () => ({ provider: "stripe", token: "rk_test_forbidden" }),
        put: async () => {},
        remove: async () => {},
      },
      async (url) => {
        if (url.endsWith("/v1/account")) return Response.json({ id: account });
        if (url.endsWith("/v1/balance"))
          return Response.json({ livemode: false });
        if (!url.includes("/v1/balance_transactions?")) throw Error();
        reads++;
        return Response.json({
          data: [
            {
              id: "txn_forbidden",
              customer: "forbidden",
              description: "forbidden",
              reporting_category: "charge",
              amount: 2000,
              fee: 100,
              net: 1900,
              currency: "usd",
              created: Date.parse("2025-01-02T13:00Z") / 1000,
            },
          ],
          has_more: false,
        });
      },
    );
    const deps = {
      store,
      repository,
      workerId: "test",
      now,
      read: native.read,
      assertAccess: native.assertAccess,
    };
    await requestIntegrationSync(
      store,
      { brainId, sourceId: "a", revision: "v1" },
      false,
      now(),
    );
    const job = (await claimJob(store, "test"))!;
    await expect(
      runIntegrationJob(
        {
          ...deps,
          afterWrite: async () => {
            throw Error("forbidden");
          },
        },
        job,
      ),
    ).rejects.toThrow("persistence_failed");
    const state = JSON.stringify(
      await store.query("SELECT * FROM brain_integration_sources"),
    );
    expect(state).toContain("net 19.00");
    expect(state).not.toContain("forbidden");
    account = "acct_another";
    await expect(runIntegrationJob(deps, job)).rejects.toThrow("auth_required");
    account = "acct_fixture";
    await runIntegrationJob(deps, job);
    expect(reads).toBe(1);
    expect(
      JSON.stringify(await store.query("SELECT * FROM brain_jobs")),
    ).not.toContain("forbidden");
    const history = await Bun.$`git -C ${repository.root} log --all -p`.text();
    expect(history).toContain("net 19.00");
    expect(history).not.toContain("forbidden");
    expect(await repository.listPages()).toHaveLength(1);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
