import { createHash, timingSafeEqual } from "node:crypto";
import { recallTopic, machineRecord, businessTopic } from "./brain/business-retrieval";
import { basename } from "node:path";
import { redactSecrets } from "./utils";
import type { BrainEngine } from "./engine";
import {
  currentCitationVisible,
  searchVerifiedHybridBrainRepository,
} from "./brain/pglite-indexer";
import { OpenAiCompatibleEmbeddingProvider } from "./brain/providers";

export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export interface Grant {
  brainId: string;
  spaceBank: string;
  visibility: string[];
  keyHash: string;
  approvedCommit?: string;
}
const limits = {
  low: [3, 12, 600, 1],
  mid: [5, 24, 1200, 2],
  high: [8, 40, 2000, 2],
} as const;
function clean(value: string) {
  return redactSecrets(value)
    .text.replace(
      /(?:Bearer\s+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*)\S+|\b(?:sk-|ghp_|rakazo_key_)\S+/gi,
      "[redacted]",
    )
    .replace(/https?:\/\/\S+|(?:^|\s)\/(?:[^\s/]+\/)+\S*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}
export function parseRecall(b: any) {
  if (
    !b ||
    typeof b.query !== "string" ||
    b.query.length > 800 ||
    Object.keys(b).some(
      (k) =>
        !["query", "max_tokens", "budget", "types", "min_scores"].includes(k),
    )
  )
    return;
  const query = clean(b.query.normalize("NFC"));
  const budget = b.budget === undefined ? "mid" : b.budget;
  const tokens = b.max_tokens === undefined ? 4096 : b.max_tokens;
  if (
    !query ||
    typeof budget !== "string" ||
    !Object.hasOwn(limits, budget) ||
    !Number.isSafeInteger(tokens) ||
    tokens < 1
  )
    return;
  if (
    b.types !== undefined &&
    (!Array.isArray(b.types) ||
      !b.types.length ||
      b.types.some(
        (t: unknown) =>
          !["observation", "world", "experience"].includes(t as string),
      ))
  )
    return;
  if (
    b.min_scores !== undefined &&
    (!b.min_scores ||
      Object.keys(b.min_scores).join() !== "reranker" ||
      !Number.isFinite(b.min_scores.reranker) ||
      b.min_scores.reranker < 0 ||
      b.min_scores.reranker > 1)
  )
    return;
  const [count, limit, cap, perDoc] = limits[budget as keyof typeof limits];
  return {
    query,
    count,
    limit,
    perDoc,
    bytes: Math.min(tokens, cap) * 3,
    threshold: b.min_scores?.reranker ?? 0,
  };
}
type Recall = NonNullable<ReturnType<typeof parseRecall>>;
// Cache only the immutable approval manifest. Always recheck live HEAD.
const liveViews = new WeakMap<BrainEngine["repository"], Awaited<ReturnType<BrainEngine["repository"]["snapshot"]>>>();
const approvals = new WeakMap<BrainEngine["repository"], {commit: string, brain: string, entries: Map<string,string>}>();
export async function retrieve(
  engine: BrainEngine,
  g: Grant,
  r: Recall,
  signal: AbortSignal,
  fallback: () => void,
) {
  const { store, repository } = engine;
  if (!g.approvedCommit || !/^[a-f0-9]{40}$/.test(g.approvedCommit)) return [];
  let cached = approvals.get(repository);
  if (!cached || cached.commit !== g.approvedCommit || cached.brain !== g.brainId) {
    const approved = await repository.snapshot(g.approvedCommit);
    if (approved.brainId !== g.brainId || approved.commit !== g.approvedCommit) return [];
    liveViews.set(repository, approved);
    cached = { commit: approved.commit, brain: approved.brainId,
      entries: new Map(approved.pages.filter(p => !p.deleted && !p.stale)
        .map(p => [p.id, JSON.stringify(p)] as const)) };
    approvals.set(repository, cached);
  }
  const permitted = cached.entries;
  if (
    !store ||
    !(
      await store.query(
        "SELECT 1 FROM brain_active_projection_runs WHERE tenant_id='local' AND brain_id=$1",
        [g.brainId],
      )
    ).length
  )
    throw Error();
  const config = engine.config.providers?.embedding;
  const local = config?.privacy === "local" && engine.providers.embedding;
  const embeddingProvider =
    local && config
      ? new OpenAiCompatibleEmbeddingProvider(
          local.model,
          config.endpoint,
          config.apiKey,
          "local",
          {
            timeoutMs: 1800,
            fetcher: ((url, init) =>
              fetch(url, {
                ...init,
                redirect: "error",
                signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
              })) as typeof fetch,
          },
        )
      : undefined;
  const lexicalQuery = recallTopic(r.query);
  const business = businessTopic(r.query);
  // Share immutable Git reads only for this request. Check fresh HEAD again before release.
  const snapshots = new Map<string, ReturnType<typeof repository.snapshot>>();
  async function current() {
    const head = await repository.head();
    if (!head) throw Error("Missing HEAD");
    const previous = liveViews.get(repository);
    if (previous?.commit === head) return previous;
    const next = await repository.snapshot(head);
    if (next.commit !== head) throw Error("Invalid snapshot");
    liveViews.set(repository, next);
    return next;
  }
  const view = {
    snapshot(ref = "HEAD") {
      signal.throwIfAborted();
      const result = snapshots.get(ref) ?? (ref === "HEAD" ? current() : repository.snapshot(ref));
      snapshots.set(ref, result);
      return result;
    },
    readPage: repository.readPage.bind(repository),
  };
  const search = (semantic: boolean) =>
    searchVerifiedHybridBrainRepository(store, view, r.query, {
      brainId: g.brainId,
      allowedAccessLabels: g.visibility,
      limit: r.limit,
      candidateLimit: r.limit,
      directRecall: true,
      lexicalQuery: lexicalQuery || r.query,
      embeddingProvider: semantic ? embeddingProvider : undefined,
      maxSemanticDistance: 0.34,
      autocut: false,
    });
  signal.throwIfAborted();
  if (!embeddingProvider) fallback();
  const hits = await search(!!embeddingProvider).catch((e) => {
    if (!embeddingProvider || signal.aborted) throw e;
    fallback();
    return search(false);
  });
  signal.throwIfAborted();
  const snapshot = await current();
  const results = [],
    seen = new Set<string>(),
    counts = new Map<string, number>();
  let left = r.bytes;
  for (const hit of hits) {
    if (
      (business && machineRecord(hit.path)) ||
      (!hit.lexicalRank && !hit.semanticRank) ||
      (hit.lexicalRank ? 1 : (hit.semanticSimilarity ?? 0)) < r.threshold ||
      !currentCitationVisible(snapshot, hit.citation, g.visibility)
    )
      continue;
    const page = snapshot.pages.find((p) => p.id === hit.citation.documentId)!;
    if (permitted.get(page.id) !== JSON.stringify(page)) continue;
    const n = counts.get(page.id) ?? 0;
    if (n >= r.perDoc) continue;
    const body = clean(
      hit.verifiedText
        .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/gi, "$1")
        .replace(/^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/, "")
        .replace(
          /^(?:source|recording|metadata|externalId|revision|accessLabels):.*$/gim,
          "",
        ),
    );
    if (!body || seen.has(body)) continue;
    const prefix =
      "[Manas · " +
      clean(page.source?.type?.startsWith("fathom:") ? "Fathom" : page.source?.type ?? "Note").slice(0, 32) +
      " · " +
      clean(basename(page.path, ".md").replace(/--[a-f0-9-]{36}$/i, "")).slice(0, 64) +
      " · historical evidence] ";
    let text = prefix;
    let room = Math.min(left, 900) - Buffer.byteLength(prefix);
    for (const c of body) {
      if ((room -= Buffer.byteLength(c)) < 0) break;
      text += c;
    }
    if (text === prefix) break;
    left -= Buffer.byteLength(text);
    seen.add(body);
    counts.set(page.id, n + 1);
    const date = page.source?.updatedAt;
    results.push({
      text,
      scores: { final: hit.score },
      ...(date && Number.isFinite(Date.parse(date))
        ? { mentioned_at: new Date(date).toISOString() }
        : {}),
    });
    if (results.length === r.count) break;
  }
  return results;
}
export const reply = (status: number, data: unknown = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
export async function handle(
  req: Request,
  g: Grant,
  authorized: () => Promise<boolean>,
  search: (r: Recall) => Promise<unknown[]>,
) {
  const auth = req.headers.get("authorization") ?? "";
  if (
    !auth.startsWith("Bearer ") ||
    !timingSafeEqual(Buffer.from(digest(auth.slice(7))), Buffer.from(g.keyHash))
  )
    return reply(401);
  if (!(await authorized())) return reply(403);
  const url = new URL(req.url),
    path = url.pathname,
    method = req.method;
  if (
    method === "GET" &&
    path === "/v1/default/banks" &&
    url.search === "?limit=1"
  )
    return reply(200, { banks: [{ bank_id: g.spaceBank }] });
  const match = path.match(/^\/v1\/default\/banks\/([^/]+)\/(.+)$/);
  if (!match) return reply(405);
  const [, bank, route] = match;
  const bot =
    bank.startsWith(g.spaceBank + "-") &&
    /^[a-f0-9]{64}$/.test(bank.slice(g.spaceBank.length + 1));
  if (!bot && bank !== g.spaceBank) return reply(403);
  if (method === "GET" && route === "config")
    return reply(200, { bank_id: bank });
  if (method === "GET" && route === "documents")
    return reply(200, { items: [] });
  if (method === "DELETE" && /^documents\/[^/]+$/.test(route))
    return reply(404);
  if (method === "POST" && route === "reflect") return reply(200, { text: "" });
  if (method !== "POST" || route !== "memories/recall") return reply(405);
  if (url.search) return reply(400);
  let input;
  try {
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > 8192) return reply(413);
    input = parseRecall(
      JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
    );
  } catch {
    return reply(400);
  }
  if (!input) return reply(400);
  const results = bot ? [] : await search(input);
  return (await authorized()) ? reply(200, { results }) : reply(403);
}
