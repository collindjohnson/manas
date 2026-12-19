import { HttpFailure, required, rows, segment, type Data } from "./api";
import { sentryHost } from "./auth";
import { sentryCursor } from "./discover";
import { IntegrationError, type RecordItem } from "./types";
import type { ProviderReader } from "./native";

const day = 86400000;
function instant(v: unknown) {
  const t = typeof v === "number" ? v : Date.parse(required(v));
  if (!Number.isFinite(t)) throw new IntegrationError("invalid_response");
  return new Date(t).toISOString();
}
function safeRef(value: unknown) {
  return typeof value === "string" &&
    /^[\w./-]{1,150}$/.test(value) &&
    !value.includes("..")
    ? value
    : undefined;
}
type DeployCursor = {
  until?: number;
  since?: number;
  unfinished?: string[];
  pending?: string[];
  seen?: string[];
};
export const vercelReader: ProviderReader = async (api, c, s, cp) => {
  const teamId = required(c.team),
    projectId = s.resource.id;
  if (teamId !== s.account_id) throw new IntegrationError("auth_required");
  let project:Data;
  try {
    project = await api.json("/v9/projects/" + segment(projectId), { teamId });
  } catch (e) {
    if (e instanceof HttpFailure && e.status === 404)
      throw new IntegrationError("revoked");
    throw e;
  }
  if (project.id !== projectId || project.accountId !== teamId)
    throw new IntegrationError("incomplete");
  const state = (cp.cursor ?? {}) as DeployCursor;
  const since =
    state.since ??
    (s.last_success_at
      ? Date.parse(s.last_success_at) - 2 * day
      : Date.parse(cp.started) - 90 * day);
  const pending = new Set(state.pending),
    seen = new Set(state.seen),
    records: RecordItem[] = [],
    removed: string[] = [];
  let missing = 0;
  function add(d: Data) {
    const uid = required(d.uid ?? d.id);
    if (d.projectId !== projectId || (d.teamId && d.teamId !== teamId))
      throw new IntegrationError("incomplete");
    if (seen.has(uid)) return;
    seen.add(uid);
    const created = instant(d.createdAt ?? d.created),
      status = required(d.readyState ?? d.state);
    if (!["READY", "ERROR", "CANCELED", "DELETED"].includes(status))
      pending.add(uid);
    const id = teamId + "/" + projectId + "/" + uid;
    if (status === "DELETED") {
      removed.push(id);
      return;
    }
    const sha = d.gitSource?.sha ?? d.meta?.githubCommitSha;
    const commit =
      typeof sha === "string" && /^[a-f0-9]{40}$/i.test(sha)
        ? sha.toLowerCase()
        : undefined;
    if (!commit) missing++;
    const branch = safeRef(d.gitSource?.ref ?? d.meta?.githubCommitRef);
    const repoId =
      project.link?.type === "github" &&
      d.gitSource?.type === "github" &&
      project.link.repoId &&
      String(d.gitSource.repoId) === String(project.link.repoId)
        ? String(project.link.repoId)
        : undefined;
    const url =
      "https://vercel.com/" +
      segment(s.account_name) +
      "/" +
      segment(project.name) +
      "/" +
      segment(uid);
    const environment = safeRef(d.target) ?? "preview";
    const lines = [
      "Deployment " + uid,
      "Project " + projectId,
      "Environment " + environment,
      "Status " + status,
      "Created " + created,
      d.ready && "Ready " + instant(d.ready),
      branch && "Branch " + branch,
      commit ? "Commit " + commit : "Commit unavailable",
      repoId && commit && "GitHub repository ID " + repoId,
    ];
    records.push({
      id,
      title:
        required(project.name) + " " + environment + " " + status + " " + uid,
      url,
      kind: "deployment",
      body: lines.filter(Boolean).join("\n"),
      updated: instant(d.updatedAt ?? d.ready ?? created),
      ...(commit && repoId ? { github: { repoId, commit } } : {}),
    });
  }
  const d = await api.json("/v6/deployments", {
    teamId,
    projectId,
    limit: 100,
    since,
    until: state.until ?? Date.parse(cp.started) + 1,
  });
  for (const deployment of rows(d.deployments)) add(deployment);
  const until = d.pagination?.next;
  if (
    until &&
    (!Number.isSafeInteger(until) ||
      until >= (state.until ?? Date.parse(cp.started) + 1))
  )
    throw new IntegrationError("incomplete");
  if (!until)
    for (const uid of state.unfinished ?? []) {
      if (seen.has(uid)) continue;
      try {
        add(await api.json("/v13/deployments/" + segment(uid), { teamId }));
      } catch (e) {
        if (!(e instanceof HttpFailure) || e.status !== 404) throw e;
        removed.push(teamId + "/" + projectId + "/" + uid);
      }
    }
  const first = records
    .map((r) => r.body.match(/Created (\S+)/)?.[1])
    .sort()[0];
  return {
    records,
    removed,
    complete: !until,
    cursor: until
      ? {
          until,
          since,
          unfinished: state.unfinished,
          seen: [...seen],
          pending: [...pending],
        }
      : { unfinished: [...pending] },
    coverage: { first, gaps: missing ? ["Missing commit metadata"] : [] },
  };
};

type ErrorCursor = { phase?: number; page?: string; seen?: string[] };
const states = ["unresolved", "resolved", "ignored"];
function errorTitle(data: Data) {
  // Provider titles may interpolate customer input. Retain only a class name.
  const candidate = data.metadata?.type ?? data.title?.split(":")[0];
  return typeof candidate === "string" &&
    /^[a-zA-Z][\w.]{0,70}(Error|Exception|Failure|Warning)$/.test(candidate)
    ? candidate
    : "Error group";
}
export const sentryReader: ProviderReader = async (api, c, s, cp) => {
  const host = sentryHost(c.region),
    org = required(c.organization),
    project = s.resource.id;
  const base = "/api/0/organizations/" + segment(org) + "/";
  const state = (cp.cursor ?? {}) as ErrorCursor,
    phase = state.phase ?? 0;
  const seen = new Set(state.seen);
  const records: RecordItem[] = [],
    removed: string[] = [];
  const environment = s.resource.environment;
  const prefix =
    s.account_id + "/" + project + "/" + (environment ?? "all") + "/";
  function add(d: Data) {
    const id = required(d.id);
    if (
      !/^\d+$/.test(id) ||
      required(d.project?.id) !== project ||
      !states.includes(d.status)
    )
      throw new IntegrationError("invalid_response");
    if (seen.has(id)) return;
    seen.add(id);
    const last = instant(d.lastSeen),
      first = instant(d.firstSeen);
    if (
      d.status !== "unresolved" &&
      Date.parse(last) < Date.parse(cp.started) - 90 * day &&
      !s.known?.has(prefix + id)
    )
      return;
    const count = required(d.count);
    if (!/^\d+$/.test(count)) throw new IntegrationError("invalid_response");
    const release = safeRef(d.lastRelease?.version ?? d.firstRelease?.version);
    const body = [
      "Project " + s.resource.name,
      "Group " + id,
      "Status " + d.status,
      "First seen " + first,
      "Last seen " + last,
      "Group count " + count + " (not a 90-day total)",
      environment && "Environment " + environment,
      release && "Release " + release,
    ];
    records.push({
      id: prefix + id,
      title: errorTitle(d) + " " + id,
      kind: "error group",
      body: body.filter(Boolean).join("\n"),
      updated: last,
      url:
        "https://" +
        host +
        "/organizations/" +
        segment(org) +
        "/issues/" +
        id +
        "/",
    });
  }
  const r = await api.request(
    base + "issues/",
    {
      project,
      environment,
      query: "is:" + states[phase],
      statsPeriod: phase ? "90d" : undefined,
      cursor: state.page,
      limit: 100,
    },
    undefined,
    host,
  );
  let groups;
  try {
    groups = rows(JSON.parse(r.bytes.toString()));
  } catch {
    throw new IntegrationError("invalid_response");
  }
  for (const group of groups) add(group);
  const page = sentryCursor(r.headers.get("link"));
  const next = page ? phase : phase + 1;
  if (next < states.length)
    return {
      records,
      complete: false,
      cursor: { phase: next, page, seen: [...seen] },
    };
  for (const key of s.known ?? []) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (seen.has(id)) continue;
    try {
      add(
        await api.json(
          base + "issues/" + segment(id) + "/",
          { environment },
          undefined,
          host,
        ),
      );
    } catch (e) {
      if (!(e instanceof HttpFailure) || e.status !== 404) throw e;
      removed.push(key);
    }
  }
  return {
    records,
    removed,
    complete: true,
    coverage: {
      gaps: ["History depends on project retention and issue visibility"],
    },
  };
};
