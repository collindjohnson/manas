import { test, expect } from "bun:test";
import { Api } from "../src/integrations/api";
import { startScan } from "../src/brain/integration-worker";
import { vercelReader, sentryReader } from "../src/integrations/engineering";
import type { Selection } from "../src/integrations/types";
const now = new Date("2026-12-18T00:00:00Z");
const cp = startScan(null, now);
const sha = "abcd".repeat(10);
test("Vercel updates an unfinished deployment by stable ID, keeps environments and requires verified repository identity", async () => {
  const s = {
    account_id: "team",
    account_name: "team-slug",
    provider: "vercel",
    resource: { id: "project" },
  } as Selection;
  const credential = { provider: "vercel" as const, team: "team" };
  let daily = false;
  const paths: string[] = [];
  const deployment = {
    uid: "deploy",
    projectId: "project",
    created: +now - 500,
    state: "QUEUED",
    gitSource: { type: "github", repoId: 42, sha, ref: "main" },
    logs: "private",
    env: { password: "private" },
  };
  const api = new Api("vercel", "fixture", async (input) => {
    const url = new URL(input);
    if (url.searchParams.get("teamId") !== "team") throw Error();
    paths.push(url.pathname);
    if (url.pathname === "/v9/projects/project")
      return Response.json({
        id: "project",
        accountId: "team",
        name: "site",
        link: { type: "github", repoId: 42 },
      });
    if (url.pathname === "/v13/deployments/deploy")
      return Response.json({ ...deployment, state: "READY" });
    return Response.json({
      deployments: daily
        ? []
        : [
            deployment,
            {
              ...deployment,
              uid: "other",
              target: "production",
              state: "ERROR",
              gitSource: { type: "github", repoId: 43, sha },
            },
          ],
    });
  });
  const first = await vercelReader(api, credential, s, cp);
  expect(first.records[0].github).toEqual({ repoId: "42", commit: sha });
  expect(first.records[1].github).toBeUndefined();
  expect(first.records[1].body).toContain("production");
  expect(first.records[0].body).toContain("preview");
  expect(JSON.stringify(first)).not.toContain("private");
  daily = true;
  const second = await vercelReader(api, credential, s, {
    ...cp,
    cursor: first.cursor,
  });
  expect(paths).toContain("/v13/deployments/deploy");
  expect(second.records[0].id).toBe(first.records[0].id);
  expect(second.records[0].body).toContain("READY");
  expect(second.cursor?.unfinished).toEqual([]);
});

test("Sentry scrubs interpolated titles and keeps a single identity across resolution and regression", async () => {
  const s = {
    provider: "sentry",
    account_id: "org",
    resource: { name: "web", id: "23" },
  } as Selection;
  const credential = {
    provider: "sentry" as const,
    organization: "acme",
    region: "de",
  };
  const old = "2011-01-01T00:00:00Z";
  async function scan(status: string) {
    const api = new Api("sentry", "fixture", async (input) => {
      const url = new URL(input);
      if (
        url.hostname !== "de.sentry.io" ||
        url.searchParams.get("project") !== "23"
      )
        throw Error();
      return Response.json(
        url.searchParams.get("query") === "is:" + status
          ? [
              {
                id: "91",
                status,
                project: { id: 23 },
                firstSeen: old,
                lastSeen: status === "resolved" ? now.toISOString() : old,
                count: "4",
                title: "TypeError: private@example.invalid",
                user: "private",
                request: { body: "private" },
                breadcrumbs: ["private"],
                lastRelease: { version: "1.2.3" },
              },
            ]
          : [],
      );
    });
    const records = [];
    let cursor;
    for (let i = 0; i < 3; i++) {
      const page = await sentryReader(api, credential, s, { ...cp, cursor });
      expect(JSON.stringify(page)).not.toContain("private");
      records.push(...page.records);
      cursor = page.cursor;
    }
    expect(records).toHaveLength(1);
    expect(records[0].title).toContain("TypeError");
    expect(records[0].body).toContain(status);
    return records[0].id;
  }
  expect(await scan("unresolved")).toEqual(await scan("resolved"));
});
