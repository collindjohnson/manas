import { remember, forget } from "../src/brain/memory";
import { test, expect } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "../src/config";
import { startLocalService, callLocalService } from "../src/local-service";
import { digest, handle, parseRecall } from "../src/rakazo";
import { indexBrainRepository } from "../src/brain/pglite-indexer";

const body = {
  query: "Project café",
  types: ["observation", "world", "experience"],
  budget: "mid",
  max_tokens: 4096,
};
test("Rakazo v0.30 request validation, revocation and write rejection", async () => {
  const spaceBank = "rakazo-" + digest("one");
  const g = { spaceBank, brainId: "b", visibility: [], keyHash: digest("k") };
  const call = (
    method: string,
    path: string,
    data?: string,
    gate = async () => true,
  ) =>
    handle(
      new Request("http://local/v1/default/banks/" + spaceBank + "/" + path, {
        method,
        headers: { authorization: "Bearer k" },
        body: data,
      }),
      g,
      gate,
      async () => [{ text: "never release" }],
    );
  for (const [method, path] of [
    ["POST", "memories"],
    ["PUT", "documents/a"],
    ["PATCH", "config"],
    ["POST", "memories/bulk"],
    ["DELETE", "documents/a"],
    ["POST", "admin"],
  ]) {
    expect((await call(method, path, "invalid-marker")).status).toBe(
      method === "DELETE" ? 404 : 405,
    );
  }
  expect(await (await call("GET", "documents?tag=x")).json()).toEqual({
    items: [],
  });
  expect(await (await call("POST", "reflect")).json()).toEqual({ text: "" });
  expect((await call("POST", "memories/recall", "!".repeat(8193))).status).toBe(
    413,
  );
  expect((await call("POST", "memories/recall", "{")).status).toBe(400);
  let n = 0;
  expect(
    (
      await call(
        "POST",
        "memories/recall",
        JSON.stringify(body),
        async () => ++n === 1,
      )
    ).status,
  ).toBe(403);
  for (const extra of [
    { query: "x".repeat(801) },
    { tags: [] },
    { types: ["unknown"] },
    { budget: "constructor" },
    { max_tokens: 0 },
    { min_scores: { other: 1 } },
  ])
    expect(parseRecall({ ...body, ...extra })).toBeUndefined();
  expect(
    parseRecall({ ...body, min_scores: { reranker: 0.25 } })?.threshold,
  ).toBe(0.25);
});
test("service owns two independent Space keys on private Serve, restart and revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "rakazo-"));
  const config = { ...defaultConfig({}), stateRoot: join(root, "state") };
  const host = "brain.example.ts.net",
    hp = host + ":9443";
  let socket = "",
    machine = "selected",
    serve: any = {};
  const runner = async (args: string[]) => {
    if (args[0] === "status")
      return JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: host, ID: "self" },
        Peer: { a: { ID: "selected" } },
      });
    if (args[0] === "whois")
      return JSON.stringify({
        Node: { MachineAuthorized: true, StableID: machine },
      });
    if (args[1] === "status") return JSON.stringify(serve);
    const proxy = args.at(-1)!;
    socket = proxy.slice(5);
    serve =
      proxy === "off"
        ? {}
        : {
            TCP: { 9443: { HTTPS: true } },
            Web: { [hp]: { Handlers: { "/manas": { Proxy: proxy } } } },
          };
    return "";
  };
  const start = () =>
    startLocalService({
      config,
      repositoryRoot: join(root, "brain"),
      storePath: join(root, "store"),
      tailscaleRunner: runner,
      rakazoServe: true,
      worker: false,
    });
  let service = await start();
  try {
    const manage = async (action: string, input = {}) =>
      (await callLocalService(config, "rakazo." + action, input)) as any;
    const settings = { spaceId: "private-id", deviceIds: ["selected"] };
    const plan = await manage("preview", settings);
    expect(plan.conflict).toBe(false);
    const { repository, store } = service.engine;
    await expect(manage("enable", settings)).rejects.toThrow();
    await repository.putPage("notes/cafe.md", "# Project café\n\nApproved amber. Bearer forbidden /Users/test/private https://example.org/recording", undefined,
      {type:"manual", externalId:"x", updatedAt:"2026-01-01T00:00:00Z", visibilityLabels:["personal"]});
    const old = await repository.putPage("notes/change.md","Project café original");
    const approvedCommit = (await repository.snapshot()).commit;
    const a = await manage("enable", {...settings,approvedCommit}),
      b = await manage("enable", { spaceId: "second",approvedCommit });
    const call = async (key: string, path: string, data?: string, extra = {}) =>
      fetch("http://localhost/v1/default/banks" + path, {
        unix: socket,
        method: data ? "POST" : "GET",
        body: data,
        headers: {
          authorization: "Bearer " + key,
          "x-forwarded-host": hp,
          "x-forwarded-proto": "https",
          "x-forwarded-for": "100.64.0.2",
          ...extra,
        },
      });
    expect((await call(a.key, "?limit=1")).status).toBe(200);
    expect((await call(a.key, "/" + b.spaceBank + "/config")).status).toBe(403);
    expect((await call(b.key, "/" + b.spaceBank + "/config")).status).toBe(200);
    machine = "wrong";
    expect((await call(a.key, "?limit=1")).status).toBe(403);
    machine = "selected";
    expect(
      (
        await call(a.key, "?limit=1", undefined, {
          "tailscale-funnel-request": "?1",
        })
      ).status,
    ).toBe(403);
    await expect(
      callLocalService(config, "service.status", {}, { token: a.key }),
    ).rejects.toThrow();
    const profile = await repository.putPage("organizations/river.md", "River company profile. Founded in May.");
    const approval = { spaceBank: a.spaceBank, expectedCommit: approvedCommit,
      approvedCommit: (await repository.snapshot()).commit, path: profile.path };
    await expect(manage("approve-page", { ...approval, path: "notes/wrong.md" })).rejects.toThrow();
    await expect(manage("approve-page", { ...approval, visibility: [] })).rejects.toThrow();
    await expect(manage("approve-page", approval)).resolves.toMatchObject({ path: profile.path });
    await expect(manage("approve-page", approval)).rejects.toThrow();
    expect((await manage("status")).approvedCommits).toEqual({
      [a.spaceBank]: approval.approvedCommit, [b.spaceBank]: approvedCommit,
    });
    await repository.putPage(old.path,"Project café forbiddenedit",old.revision);
    await repository.putPage("notes/later.md","Project café forbiddenlater");
    const owner = {
      scope: "admin" as const,
      tenantId: "local",
      principal: "owner",
    };
    const provenance = { sourceType: "user" };
    const forgotten = await remember(repository, owner, {
      idempotencyKey: "forgetme",
      text: "Project café forbiddenwithdrawn",
      provenance,
    });
    await remember(repository, owner, {
      idempotencyKey: "expired",
      text: "Project café forbiddenexpired",
      provenance,
      validUntil: "2020-01-01T00:00:00Z",
    });
    const removed = await repository.putPage(
      "notes/removed.md",
      "Project café forbiddendeleted",
    );
    const relabeled = await repository.putPage(
      "notes/moved.md",
      "Project café forbiddenrelabeled",
    );
    await indexBrainRepository(store!, repository);
    await repository.deletePage(removed.path, removed.revision);
    await repository.setPageAccessLabels(
      relabeled.path,
      ["restricted"],
      relabeled.revision,
    );
    await forget(repository, owner, {
      id: forgotten.id,
      expectedRevision: forgotten.revision,
      idempotencyKey: "withdraw",
    });
    await expect(manage("approve-page", { ...approval, expectedCommit: approval.approvedCommit,
      approvedCommit: (await repository.snapshot()).commit, path: "notes/later.md" })).rejects.toThrow();
    for (const grant of [a, b]) {
      const response = await call(grant.key, "/" + grant.spaceBank + "/memories/recall",
        JSON.stringify({ query: "River company profile" }));
      expect(JSON.stringify(await response.json()).includes("Founded in May")).toBe(grant === a);
    }
    const fingerprint = async () => {
      const tables = await store!.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
      );
      return Promise.all(
        tables.map(async ({ tablename }) => {
          if (!/^[a-zA-Z_0-9]+$/.test(tablename))
            throw Error("Unexpected test table");
          return [
            tablename,
            await store!.query(
              `SELECT md5(string_agg(row_to_json(t)::text,'' ORDER BY row_to_json(t)::text)) AS hash FROM "${tablename}" t`,
            ),
          ];
        }),
      );
    };
    const initial = await fingerprint();
    const before = await repository.snapshot();
    const recall = (suffix: string) =>
      call(
        a.key,
        "/" + a.spaceBank + suffix + "/memories/recall",
        JSON.stringify(body),
      );
    const [shared, own] = await Promise.all([
      recall(""),
      recall("-" + digest("bot")),
    ]);
    expect(await own.json()).toEqual({ results: [] });
    expect(shared.headers.get("cache-control")).toBe("no-store");
    const result = (await shared.json()) as any;
    expect(result.results).toHaveLength(1);
    expect(result.results[0].text).toContain("Approved amber");
    expect(result.results[0].text).not.toMatch(/forbidden|Users|example.org/);
    expect(result.results[0].mentioned_at).toBe("2026-01-01T00:00:00.000Z");
    expect(result.results[0].scores.final).toBeGreaterThan(0);
    expect(
      (await call(a.key, "/" + a.spaceBank + "/memories", "write-marker"))
        .status,
    ).toBe(405);
    for (const data of [
      '{"query":"malformed-marker"',
      JSON.stringify({ query: "synthetic-query-marker" }),
    ]) {
      const res = await call(
        a.key,
        "/" + a.spaceBank + "/memories/recall",
        data,
      );
      expect(await res.text()).not.toContain("marker");
    }
    expect(await fingerprint()).toEqual(initial);
    expect(await repository.snapshot()).toEqual(before);
    const state = await readFile(
      join(config.stateRoot, "rakazo-serve/device-access/banks.json"),
      "utf8",
    );
    for (const value of [a.key, "private-id", "write-marker", "café"])
      expect(state).not.toContain(value);
    await service.close();
    service = await start();
    expect(await manage("verify")).toMatchObject({
      ready: true,
      protocol: true,
    });
    const rotated = await manage("rotate-key", { spaceBank: a.spaceBank });
    expect((await call(a.key, "?limit=1")).status).toBe(401);
    expect((await call(rotated.key, "?limit=1")).status).toBe(200);
    await manage("disable", { spaceBank: a.spaceBank });
    expect((await call(rotated.key, "?limit=1")).status).toBe(401);
    expect((await call(b.key, "?limit=1")).status).toBe(200);
    await manage("disable");
    expect(serve).toEqual({});
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
