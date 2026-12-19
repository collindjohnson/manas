import { Api, HttpFailure, required, rows, segment, type Data } from "./api";
import { linearQuery } from "./auth";
import { discoverResources, pages } from "./discover";
import {
  IntegrationError,
  type RecordItem,
  type Checkpoint,
  type Selection,
} from "./types";
import type { ProviderReader } from "./native";

export function eligible(
  s: Selection,
  cp: Checkpoint,
  id: string,
  closed?: string | null,
) {
  if (!closed || s.known?.has(id)) return true;
  const stamp = Date.parse(closed);
  if (!Number.isFinite(stamp)) throw new IntegrationError("invalid_response");
  return stamp >= Date.parse(cp.started) - 90 * 86400000;
}
function githubList(api: Api, path: string) {
  return pages(async (cursor) => {
    const page = Number(cursor ?? 1);
    const items = rows(await api.json(path, { page, per_page: 100 }));
    return { items, next: items.length === 100 ? String(page + 1) : undefined };
  });
}
function discussion(comment: Data) {
  return [
    required(comment.id),
    comment.user?.login,
    comment.state,
    comment.submitted_at ?? comment.updated_at,
    comment.html_url,
    comment.body,
  ]
    .filter(Boolean)
    .join(" ");
}
export const githubReader: ProviderReader = async (api, c, s, cp) => {
  // Resolve the live name from the approved numeric repository on every page.
  const repos = await discoverResources(api, c, s.account_id);
  const repo = repos.find((r) => r.id === s.resource.id);
  if (!repo) throw new IntegrationError("revoked");
  const parts = repo.name.split("/");
  if (parts.length !== 2) throw new IntegrationError("invalid_response");
  const base = "/repos/" + parts.map(segment).join("/");
  const page = Number(cp.cursor?.page ?? 1);
  const list = rows(
    await api.json(base + "/issues", {
      state: "all",
      sort: "created",
      direction: "asc",
      per_page: 20,
      page,
    }),
  );
  const records: RecordItem[] = [];
  for (const issue of list) {
    const number = required(issue.number);
    const pull = Boolean(issue.pull_request);
    const id = repo.id + "/" + (pull ? "pull/" : "issue/") + required(issue.id);
    if (!["open", "closed"].includes(issue.state))
      throw new IntegrationError("invalid_response");
    if (
      !eligible(
        s,
        cp,
        id,
        issue.state === "closed" ? required(issue.closed_at) : null,
      )
    )
      continue;
    const comments = await githubList(
      api,
      base + "/issues/" + segment(number) + "/comments",
    );
    const body = [
      repo.name + " #" + number + " " + issue.state,
      "Assignees " +
        rows(issue.assignees ?? [])
          .map((a) => a.login)
          .join(", "),
      issue.body ?? "",
      ...comments.map(discussion),
    ];
    let github: RecordItem["github"];
    if (pull) {
      const path = base + "/pulls/" + segment(number);
      const details = await api.json(path);
      if (
        String(details.base?.repo?.id) !== repo.id ||
        String(details.number) !== number
      )
        throw new IntegrationError("incomplete");
      if (details.merged_at && /^[0-9a-f]{40}$/i.test(details.merge_commit_sha))
        github = {
          repoId: repo.id,
          commit: details.merge_commit_sha.toLowerCase(),
        };
      if (details.merged_at)
        body.push(
          "Merged " +
            details.merged_at +
            " commit " +
            required(details.merge_commit_sha),
        );
      const reviews = await githubList(api, path + "/reviews"),
        inline = await githubList(api, path + "/comments");
      body.push(...reviews.map(discussion), ...inline.map(discussion));
    }
    records.push({
      id,
      github,
      title: required(issue.title),
      kind: pull ? "pull request" : "issue",
      url: required(issue.html_url),
      updated: required(issue.updated_at),
      body: body.join("\n\n"),
    });
  }
  const complete = list.length < 20;
  return {
    records,
    complete,
    reconcile: complete,
    cursor: complete ? undefined : { page: page + 1 },
  };
};

const issueQuery = `query Work($filter: IssueFilter!, $after:String){
 issues(first:25,after:$after,filter:$filter,includeArchived:true,orderBy:updatedAt){
 pageInfo{hasNextPage endCursor}
 nodes{id identifier title description state{name type} assignee{name} project{id name} team{id name} url createdAt updatedAt completedAt canceledAt archivedAt dueDate}
 }}`;
const commentQuery = `query Discussion($id:String!,$after:String){
 issue(id:$id){id comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id body updatedAt user{name}}}}
 }`;
function nextPage(conn: Data) {
  if (typeof conn?.pageInfo?.hasNextPage !== "boolean")
    throw new IntegrationError("incomplete");
  return conn.pageInfo.hasNextPage
    ? required(conn.pageInfo.endCursor)
    : undefined;
}
export const linearReader: ProviderReader = async (api, c, s, cp) => {
  const { kind, id } = s.resource;
  if (kind !== "project" && kind !== "team")
    throw new IntegrationError("invalid_response");
  if (!cp.cursor?.after) {
    const visible = await discoverResources(api, c, s.account_id);
    if (!visible.some((r) => r.kind === kind && r.id === id))
      throw new IntegrationError("revoked");
  }
  const { issues } = await linearQuery(api, issueQuery, {
    filter: { [kind]: { id: { eq: id } } },
    after: cp.cursor?.after,
  });
  const after = nextPage(issues);
  const records: RecordItem[] = [];
  for (const item of rows(issues.nodes)) {
    if (item[kind]?.id !== id) throw new IntegrationError("incomplete");
    const uuid = required(item.id);
    const terminal = ["completed", "canceled"].includes(
      required(item.state?.type),
    );
    if (
      !eligible(
        s,
        cp,
        uuid,
        terminal
          ? required(item.completedAt ?? item.canceledAt ?? item.updatedAt)
          : null,
      )
    )
      continue;
    const notes = await pages(async (cursor) => {
      const data = await linearQuery(api, commentQuery, {
        id: uuid,
        after: cursor,
      });
      if (data.issue?.id !== uuid) throw new IntegrationError("incomplete");
      const conn = data.issue.comments;
      return { items: rows(conn?.nodes), next: nextPage(conn) };
    });
    const body = [
      item.team?.name,
      item.project?.name,
      item.assignee?.name,
      item.state.name,
      item.createdAt,
      item.completedAt,
      item.archivedAt && "Archived " + item.archivedAt,
      item.dueDate && "Due " + item.dueDate,
      item.description,
      ...notes.map((note) =>
        [note.id, note.user?.name, note.updatedAt, note.body]
          .filter(Boolean)
          .join(" "),
      ),
    ]
      .filter(Boolean)
      .join("\n");
    records.push({
      id: uuid,
      title: required(item.identifier) + " " + required(item.title),
      body,
      url: required(item.url),
      kind: "issue",
      updated: required(item.updatedAt),
    });
  }
  return {
    records,
    complete: !after,
    reconcile: !after,
    cursor: after ? { after } : undefined,
  };
};

const fields =
  "gid,name,notes,completed,completed_at,modified_at,due_on,due_at,assignee.name,permalink_url,num_subtasks,workspace.gid,projects.gid";
type Branch = { task?: string; offset?: string };
type AsanaState = {
  branches?: Branch[];
  seen?: string[];
  sync?: string;
  replay?: boolean;
  changed?: boolean;
};
export const asanaReader: ProviderReader = async (api, _c, s, cp) => {
  const state = (cp.cursor ?? {}) as AsanaState,
    project = s.resource.id,
    workspace = required(s.resource.parent);
  const base = "/api/1.0/";
  let sync = state.sync;
  if (!state.branches) {
    try {
      const p = (
        await api.json(base + "projects/" + segment(project), {
          opt_fields: "gid,workspace.gid",
        })
      ).data;
      if (p?.gid !== project || p.workspace?.gid !== workspace)
        throw new IntegrationError("incomplete");
    } catch (e) {
      if (e instanceof HttpFailure && e.status === 404)
        throw new IntegrationError("revoked");
      throw e;
    }
    const events = await api.json(base + "events", { resource: project, sync });
    sync = required(events.sync);
    const changed =
      state.changed || events.reset || rows(events.data).length > 0;
    if (events.has_more)
      return {
        records: [],
        complete: false,
        cursor: { sync, replay: state.replay, changed },
      };
    if (state.replay && !changed)
      return { records: [], complete: true, reconcile: true, cursor: { sync } };
    if (state.replay)
      return {
        records: [],
        complete: false,
        restartInventory: true,
        cursor: { sync, branches: [{}] },
      };
  }
  const branches = [...(state.branches ?? [{}])],
    seen = new Set(state.seen);
  const branch = branches.shift()!;
  const path = branch.task
    ? "tasks/" + segment(branch.task) + "/subtasks"
    : "projects/" + segment(project) + "/tasks";
  const list = await api.json(base + path, {
    limit: 25,
    offset: branch.offset,
    opt_fields: fields,
    completed_since: branch.task ? undefined : "1970-01-01T00:00:00Z",
  });
  if (list.next_page)
    branches.unshift({ ...branch, offset: required(list.next_page.offset) });
  const records: RecordItem[] = [];
  for (const task of rows(list.data)) {
    const gid = required(task.gid);
    if (
      task.workspace?.gid !== workspace ||
      typeof task.completed !== "boolean"
    )
      throw new IntegrationError("incomplete");
    if (seen.has(gid)) continue;
    seen.add(gid);
    if (task.num_subtasks > 0) branches.push({ task: gid });
    const id = workspace + "/" + gid;
    if (
      !eligible(s, cp, id, task.completed ? required(task.completed_at) : null)
    )
      continue;
    const stories = await pages(async (offset) => {
      const data = await api.json(base + "tasks/" + segment(gid) + "/stories", {
        limit: 100,
        offset,
        opt_fields: "gid,created_at,created_by.name,resource_subtype,text",
      });
      return {
        items: rows(data.data),
        next: data.next_page ? required(data.next_page.offset) : undefined,
      };
    });
    const notes = stories
      .filter((st) => st.resource_subtype === "comment_added")
      .map((st) =>
        [st.gid, st.created_at, st.created_by?.name, st.text].join(" "),
      );
    const body = [
      task.completed ? "Completed " + task.completed_at : "Open",
      task.assignee?.name,
      task.due_at ?? task.due_on,
      task.notes,
      ...notes,
    ]
      .filter(Boolean)
      .join("\n");
    records.push({
      id,
      title: required(task.name),
      kind: "task",
      body,
      url: required(task.permalink_url),
      updated: required(task.modified_at),
    });
  }
  return {
    records,
    complete: false,
    cursor: branches.length
      ? { sync, branches, seen: [...seen] }
      : { sync, replay: true },
  };
};
