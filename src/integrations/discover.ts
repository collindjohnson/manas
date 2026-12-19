import { Api, rows, required, segment, type Data } from "./api";
import { linearQuery, sentryHost } from "./auth";
import type { Credential } from "./credentials";
import { IntegrationError, type Resource } from "./types";

export async function pages(
  load: (cursor?: string) => Promise<{ items: Data[]; next?: string | null }>,
) {
  const result: Data[] = [],
    seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const { items, next } = await load(cursor);
    result.push(...items);
    if (!next) break;
    cursor = required(next);
    if (seen.has(cursor) || seen.size >= 10000)
      throw new IntegrationError("incomplete");
    seen.add(cursor);
  } while (true);
  return result;
}
export function notionTitle(data: Data) {
  const title =
    data.title ??
    (Object.values(data.properties ?? {}) as Data[]).find(
      (p) => p.type === "title",
    )?.title;
  return (title ?? []).map((t: Data) => t.plain_text).join("") || "Untitled";
}
export function sentryCursor(link: string | null) {
  const part = link
    ?.split(",")
    .find((p) => p.includes('rel="next"') && p.includes('results="true"'));
  return part ? required(part.match(/cursor="([^"]+)"/)?.[1]) : undefined;
}
export async function discoverResources(
  api: Api,
  c: Credential,
  account: string,
  direct?: { kind: string; id: string },
): Promise<Resource[]> {
  const results: Resource[] = [];
  function add(
    kind: string,
    id: unknown,
    name: unknown,
    extra: Partial<Resource> = {},
  ) {
    results.push({ kind, id: required(id), name: required(name), ...extra });
  }
  switch (api.provider) {
    case "drive": {
      const drives = await pages(async (pageToken) => {
        const data = await api.json("/drive/v3/drives", {
          pageToken,
          pageSize: 100,
        });
        return { items: rows(data.drives ?? []), next: data.nextPageToken };
      });
      const folders = new Map<string, Data>();
      for (const drive of drives) {
        add("drive", drive.id, drive.name);
        folders.set(drive.id, drive);
      }
      for (const drive of [undefined, ...drives]) {
        const list = await pages(async (pageToken) => {
          const data = await api.json("/drive/v3/files", {
            pageToken,
            pageSize: 1000,
            q: "trashed=false and mimeType='application/vnd.google-apps.folder'",
            corpora: drive ? "drive" : "user",
            driveId: drive?.id,
            includeItemsFromAllDrives: "true",
            supportsAllDrives: "true",
            fields:
              "files(id,name,parents,driveId),nextPageToken,incompleteSearch",
          });
          if (data.incompleteSearch) throw new IntegrationError("incomplete");
          return { items: rows(data.files ?? []), next: data.nextPageToken };
        });
        for (const item of list) folders.set(item.id, item);
      }
      for (const [id, item] of folders) {
        if (drives.some((d) => d.id === id)) continue;
        const path = [required(item.name)],
          seen = new Set([id]);
        let parent = item.parents?.[0];
        while (parent && folders.has(parent) && !seen.has(parent)) {
          seen.add(parent);
          const p = folders.get(parent)!;
          path.unshift(required(p.name));
          parent = p.parents?.[0];
        }
        add("folder", id, path.join(" / "), { parent: item.driveId });
      }
      break;
    }
    case "ga4": {
      const accounts = await pages(async (pageToken) => {
        const data = await api.json("/v1beta/accountSummaries", {
          pageToken,
          pageSize: 200,
        });
        return {
          items: rows(data.accountSummaries),
          next: data.nextPageToken,
        };
      });
      for (const a of accounts)
        for (const prop of rows(a.propertySummaries ?? [])) {
          const id = required(
            required(prop.property).match(/^properties\/(\d+)$/)?.[1],
          );
          if (direct && direct.id !== id) continue;
          const meta = await api.json("/v1beta/properties/" + id);
          add(
            "property",
            id,
            required(a.displayName) + " / " + required(prop.displayName),
            { zone: required(meta.timeZone), parent: a.account },
          );
        }
      break;
    }
    case "gsc": {
      const data = await api.json("/webmasters/v3/sites");
      for (const site of rows(data.siteEntry))
        if (site.permissionLevel !== "siteUnverifiedUser")
          add("site", site.siteUrl, site.siteUrl, {
            parent: site.permissionLevel,
          });
      break;
    }
    case "stripe": {
      const [id, mode] = account.split("/");
      add("account", id, account, {
        mode: mode === "live" ? "live" : "test",
        zone: "UTC",
      });
      break;
    }
    case "notion": {
      if (direct) {
        const id = required(
          direct.id
            .replaceAll("-", "")
            .match(/[a-fA-F0-9]{32}(?=\?|#|$|\/)/)?.[0],
        );
        const kind = direct.kind === "database" ? "database" : "page";
        const item = await api.json("/v1/" + kind + "s/" + id);
        if (
          item.archived ||
          item.in_trash ||
          required(item.id).replaceAll("-", "").toLowerCase() !==
            id.toLowerCase()
        )
          throw new IntegrationError("revoked");
        add(kind, item.id, notionTitle(item));
        break;
      }
      const items = await pages(async (start_cursor) => {
        const d = await api.json(
          "/v1/search",
          {},
          { start_cursor, page_size: 100 },
        );
        return {
          items: rows(d.results),
          next: d.has_more ? required(d.next_cursor) : undefined,
        };
      });
      for (const item of items) {
        if (item.object === "page") add("page", item.id, notionTitle(item));
        else if (
          item.object === "data_source" &&
          !results.some((r) => r.id === item.parent?.database_id)
        )
          add("database", item.parent?.database_id, notionTitle(item));
      }
      break;
    }
    case "github": {
      let count: number | undefined;
      const repos = await pages(async (page) => {
        const n = Number(page ?? 1);
        const d = await api.json("/installation/repositories", {
          per_page: 100,
          page: n,
        });
        if (
          !Number.isSafeInteger(d.total_count) ||
          d.total_count < 0 ||
          (count !== undefined && d.total_count !== count)
        )
          throw new IntegrationError("incomplete");
        count = d.total_count;
        return {
          items: rows(d.repositories),
          next: n * 100 < d.total_count ? String(n + 1) : undefined,
        };
      });
      if (new Set(repos.map((r) => required(r.id))).size !== count)
        throw new IntegrationError("incomplete");
      for (const repo of repos) add("repo", repo.id, repo.full_name);
      break;
    }
    case "asana": {
      const list = (path: string, opt_fields: string) =>
        pages(async (offset) => {
          const d = await api.json("/api/1.0/" + path, {
            offset,
            limit: 100,
            opt_fields,
          });
          return { items: rows(d.data), next: d.next_page?.offset };
        });
      for (const w of await list("workspaces", "name"))
        for (const p of await list(
          "workspaces/" + segment(w.gid) + "/projects",
          "name,team.name",
        ))
          add(
            "project",
            p.gid,
            [w.name, p.team?.name, p.name].filter(Boolean).join(" / "),
            { parent: w.gid },
          );
      break;
    }
    case "linear": {
      for (const kind of ["team", "project"]) {
        const list = await pages(async (after) => {
          const d = await linearQuery(
            api,
            `query Resources($after:String){ ${kind}s(first:100,after:$after){nodes{id name} pageInfo{hasNextPage endCursor}} }`,
            { after },
          );
          const conn = d[kind + "s"];
          if (typeof conn?.pageInfo?.hasNextPage !== "boolean")
            throw new IntegrationError("incomplete");
          return {
            items: rows(conn.nodes),
            next: conn.pageInfo.hasNextPage
              ? required(conn.pageInfo.endCursor)
              : undefined,
          };
        });
        for (const item of list) add(kind, item.id, item.name);
      }
      break;
    }
    case "sentry": {
      const list = await pages(async (cursor) => {
        const r = await api.request(
          "/api/0/organizations/" + segment(c.organization) + "/projects/",
          { cursor },
          undefined,
          sentryHost(c.region),
        );
        return {
          items: rows(JSON.parse(r.bytes.toString())),
          next: sentryCursor(r.headers.get("link")),
        };
      });
      for (const item of list)
        add("project", item.id, item.slug, { parent: c.organization });
      break;
    }
    case "vercel": {
      const list = await pages(async (until) => {
        const d = await api.json("/v9/projects", {
          teamId: c.team,
          limit: 100,
          until,
        });
        return {
          items: rows(d.projects),
          next: d.pagination?.next ? String(d.pagination.next) : undefined,
        };
      });
      for (const item of list)
        if (item.accountId === c.team)
          add("project", item.id, item.name, { parent: c.team });
      break;
    }
  }
  return results;
}
