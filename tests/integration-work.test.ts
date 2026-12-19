import { test, expect } from "bun:test";
import { Api, type Data } from "../src/integrations/api";
import { startScan } from "../src/brain/integration-worker";
import { notionReader } from "../src/integrations/notion";
import {
  githubReader,
  linearReader,
  asanaReader,
} from "../src/integrations/work";
import type { ProviderReader } from "../src/integrations/native";
import type {
  Provider,
  Selection,
  RecordItem,
} from "../src/integrations/types";

const old = "2018-02-15T00:00:00Z",
  now = "2026-12-18T00:00:00Z";
const item = { id: "p", kind: "project", name: "Approved", parent: "w" };
async function scan(
  provider: Provider,
  reader: ProviderReader,
  respond: (path: string, url: URL, body: Data) => unknown,
  overrides: Partial<Selection> = {},
) {
  const s = {
    provider,
    resource: item,
    account_id: "user",
    ...overrides,
  } as Selection;
  let cp = startScan(null, new Date(now));
  const api = new Api(provider, "credential", async (input, init) => {
    const url = new URL(input);
    const result = respond(
      url.pathname,
      url,
      JSON.parse(String(init.body ?? "{}")),
    );
    if (result instanceof Response) return result;
    return Response.json(result);
  });
  const records: RecordItem[] = [];
  for (let i = 0; i < 12; i++) {
    const batch = await reader(api, { provider }, s, cp);
    records.push(...batch.records);
    if (batch.complete)
      return { records, reconcile: batch.reconcile, coverage: batch.coverage };
    cp = { ...cp, cursor: batch.cursor };
  }
  throw Error("Pagination did not terminate");
}

test("Notion walks only selected descendants and database entries, with nested block pagination", async () => {
  const list = (results: Data[]) => ({ results, has_more: false });
  const page = (id: string) => ({
    id,
    properties: { Title: { type: "title", title: [{ plain_text: id }] } },
    url: "https://notion.so/" + id,
    last_edited_time: old,
  });
  const handler = (path: string, url: URL) => {
    switch (path) {
      case "/v1/pages/root":
        return page("root");
      case "/v1/blocks/root/children":
        return url.searchParams.has("start_cursor")
          ? list([
              { id: "db", type: "child_database" },
              {
                id: "link",
                type: "link_to_page",
                link_to_page: { page_id: "private" },
              },
            ])
          : {
              results: [
                {
                  id: "nest",
                  type: "heading_2",
                  has_children: true,
                  heading_2: { rich_text: [{ plain_text: "Heading" }] },
                },
              ],
              has_more: true,
              next_cursor: "more",
            };
      case "/v1/blocks/nest/children":
        return list([
          {
            type: "to_do",
            to_do: { checked: true, rich_text: [{ plain_text: "Approved" }] },
          },
        ]);
      case "/v1/databases/db":
        return {
          id: "db",
          data_sources: [{ id: "abc" }],
          title: [{ plain_text: "Records" }],
        };
      case "/v1/data_sources/abc/query":
        return list([{ object: "page", id: "child" }]);
      case "/v1/pages/child":
        return page("child");
      case "/v1/blocks/child/children":
        return list([]);
      default:
        throw Error("Out of scope");
    }
  };
  const selection = { resource: { id: "root", kind: "page", name: "root" } };
  const result = await scan("notion", notionReader, handler, selection);
  expect(result.records[0].body).toContain("## Heading\n  [x] Approved");
  expect(result.records[1].body).toContain("root / Records / child");
  expect(result.reconcile).toBe(true);
  const partial = await scan(
    "notion",
    notionReader,
    (p, u) =>
      p === "/v1/pages/child"
        ? new Response(null, { status: 403 })
        : handler(p, u),
    selection,
  );
  expect(partial.reconcile).toBe(false);
});

test("Asana renews a 412 cursor and retains an old open subtask, comments and previously imported completed tasks", async () => {
  const task = (gid: string, completed = false) => ({
    gid,
    name: gid,
    workspace: { gid: "w" },
    num_subtasks: gid === "parent" ? 1 : 0,
    completed,
    completed_at: completed ? old : null,
    modified_at: old,
    permalink_url: "https://app.asana.com/" + gid,
  });
  const reply = (path: string, url: URL) => {
    if (path.endsWith("/projects/p"))
      return { data: { gid: "p", workspace: { gid: "w" } } };
    if (path.endsWith("/events"))
      return url.searchParams.has("sync")
        ? { sync: "new", data: [], has_more: false }
        : Response.json({ sync: "initial" }, { status: 412 });
    if (path.endsWith("/projects/p/tasks"))
      return {
        data: [task("parent", true), task("retained", true), task("old", true)],
      };
    if (path.endsWith("/parent/subtasks")) return { data: [task("child")] };
    if (path.endsWith("/stories"))
      return {
        data: [
          {
            gid: "1",
            resource_subtype: "comment_added",
            text: "A late comment",
          },
          { resource_subtype: "system", text: "private" },
        ],
      };
    throw Error("Unselected workspace");
  };
  const result = await scan("asana", asanaReader, reply, {
    known: new Set(["w/retained"]),
  });
  expect(result.records.map((r) => r.id)).toEqual(["w/retained", "w/child"]);
  expect(result.records[1].body).toContain("A late comment");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.reconcile).toBe(true);
});

test("Linear pages discussions independently and rejects GraphQL errors on HTTP success", async () => {
  const conn = (nodes: Data[], next = false) => ({
    nodes,
    pageInfo: { hasNextPage: next, endCursor: "cursor" },
  });
  const reply = (_p: string, _u: URL, b: Data) => {
    if (b.query.includes("Resources"))
      return { data: { teams: conn([]), projects: conn([item]) } };
    if (b.query.includes("Work"))
      return {
        data: {
          issues: conn([
            {
              id: "i",
              identifier: "AC-1",
              title: "Old issue",
              project: item,
              updatedAt: old,
              state: { name: "Open", type: "started" },
              url: "https://linear.app/i",
            },
          ]),
        },
      };
    return {
      data: {
        issue: {
          id: "i",
          comments: conn(
            [{ id: "c", body: b.variables.after ? "Second" : "First" }],
            !b.variables.after,
          ),
        },
      },
    };
  };
  const result = await scan("linear", linearReader, reply);
  expect(result.records[0].body).toContain("First\nc Second");
  await expect(
    scan("linear", linearReader, (p, u, b) =>
      b.query.includes("Discussion")
        ? { errors: [{ message: "private" }] }
        : reply(p, u, b),
    ),
  ).rejects.toThrow("incomplete");
});

test("GitHub checks the installation and keeps issue, PR and review decisions without diffs", async () => {
  const repo = { resource: { id: "42", name: "old/repo", kind: "repo" } };
  const issue = {
    id: 1,
    number: 1,
    state: "open",
    title: "Old issue",
    updated_at: old,
    html_url: "https://github.com/new/repo/issues/1",
  };
  const reply = (path: string) => {
    switch (path) {
      case "/installation/repositories":
        return {
          total_count: 1,
          repositories: [{ id: 42, full_name: "new/repo" }],
        };
      case "/repos/new/repo/issues":
        return [
          issue,
          {
            ...issue,
            id: 2,
            number: 2,
            title: "Linked PR",
            pull_request: {},
            body: "Fixes #1",
            html_url: "https://github.com/new/repo/pull/2",
          },
          { ...issue, id: 3, state: "closed", closed_at: old },
        ];
      case "/repos/new/repo/pulls/2":
        return {
          number: 2,
          base: { repo: { id: 42 } },
          merged_at: now,
          merge_commit_sha: "abc123",
        };
      case "/repos/new/repo/pulls/2/reviews":
        return [
          { id: 5, state: "APPROVED", body: "Ship it", diff_hunk: "private" },
        ];
      default:
        if (path.endsWith("/comments"))
          return [{ id: 4, body: "Reviewed", diff_hunk: "private" }];
        throw Error("Unexpected");
    }
  };
  const result = await scan("github", githubReader, reply, repo);
  expect(result.records.map((r) => r.id)).toEqual(["42/issue/1", "42/pull/2"]);
  expect(result.records[1].body).toContain("APPROVED");
  expect(result.records[1].body).toContain("Fixes #1");
  expect(result.records[1].body).toContain("abc123");
  expect(JSON.stringify(result)).not.toContain("private");
  await expect(
    scan(
      "github",
      githubReader,
      () => ({ total_count: 0, repositories: [] }),
      repo,
    ),
  ).rejects.toThrow("revoked");
});
