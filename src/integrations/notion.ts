import { HttpFailure, required, rows, segment, type Data } from "./api";
import { notionTitle, pages } from "./discover";
import { IntegrationError, type RecordItem } from "./types";
import type { ProviderReader } from "./native";

type Node = {
  kind: "page" | "database" | "source";
  id: string;
  path: string[];
  cursor?: string;
};
type Tree = { queue: Node[]; seen: string[]; partial: boolean };
const plain = (v: unknown) =>
  rows(v ?? [])
    .map((t) => t.plain_text ?? "")
    .join("");
function properties(data: Data) {
  const lines: string[] = [];
  for (const [name, p] of Object.entries(data.properties ?? {}) as [
    string,
    Data,
  ][]) {
    let value;
    switch (p.type) {
      case "rich_text":
        value = plain(p.rich_text);
        break;
      case "date":
        value = [p.date?.start, p.date?.end].filter(Boolean).join(" – ");
        break;
      case "status":
      case "select":
        value = p[p.type]?.name;
        break;
      case "checkbox":
      case "number":
        value = p[p.type];
        break;
      case "multi_select":
        value = rows(p.multi_select)
          .map((o) => o.name)
          .join(", ");
        break;
    }
    if (value != null && value !== "") lines.push(name + " — " + value);
  }
  return lines;
}
function next(data: Data) {
  if (typeof data.has_more !== "boolean")
    throw new IntegrationError("incomplete");
  return data.has_more ? required(data.next_cursor) : undefined;
}
export const notionReader: ProviderReader = async (api, _c, s, cp) => {
  const { kind, id } = s.resource;
  if (kind !== "page" && kind !== "database")
    throw new IntegrationError("invalid_response");
  const state = cp.cursor as Tree | undefined;
  const queue: Node[] = [...(state?.queue ?? [{ kind, id, path: [] }])];
  const seen = new Set(state?.seen ?? [id]);
  const node = queue.shift()!;
  const records: RecordItem[] = [];
  let readingPage = false;
  const removed: string[] = [];
  let skips = 0,
    partial = state?.partial ?? false;
  const gaps = new Set<string>();
  function enqueue(kind: Node["kind"], id: string, path: string[]) {
    required(id);
    if (seen.has(id)) return;
    seen.add(id);
    queue.push({ kind, id, path });
  }
  try {
    if (node.kind === "database") {
      const db = await api.json("/v1/databases/" + segment(node.id));
      if (db.id !== node.id) throw new IntegrationError("invalid_response");
      if (!db.archived && !db.in_trash)
        for (const source of rows(db.data_sources))
          enqueue("source", source.id, [...node.path, notionTitle(db)]);
    } else if (node.kind === "source") {
      const data = await api.json(
        "/v1/data_sources/" + segment(node.id) + "/query",
        {},
        { page_size: 100, start_cursor: node.cursor },
      );
      for (const item of rows(data.results)) {
        if (item.object === "page") enqueue("page", item.id, node.path);
        else if (item.object === "data_source")
          enqueue("source", item.id, node.path);
        else throw new IntegrationError("incomplete");
      }
      const cursor = next(data);
      if (cursor) queue.unshift({ ...node, cursor });
    } else {
      readingPage = true;
      const item = await api.json("/v1/pages/" + segment(node.id));
      readingPage = false;
      if (item.id !== node.id) throw new IntegrationError("incomplete");
      if (!item.archived && !item.in_trash) {
        const title = notionTitle(item),
          path = [...node.path, title];
        const lines = [path.join(" / "), ...properties(item)];
        const visited = new Set<string>();
        async function blocks(parent: string, depth: number) {
          if (depth > 64 || visited.has(parent))
            throw new IntegrationError("incomplete");
          visited.add(parent);
          const children = await pages(async (start_cursor) => {
            const d = await api.json(
              "/v1/blocks/" + segment(parent) + "/children",
              { page_size: 100, start_cursor },
            );
            return { items: rows(d.results), next: next(d) };
          });
          for (const child of children) {
            if (child.archived || child.in_trash) continue;
            const type = required(child.type),
              block = child[type];
            if (type === "child_page" || type === "child_database") {
              enqueue(
                type === "child_page" ? "page" : "database",
                child.id,
                path,
              );
              continue;
            }
            if (
              (type === "synced_block" && block?.synced_from) ||
              type === "link_to_page"
            ) {
              skips++;
              gaps.add("External relations not followed");
              continue;
            }
            if (type === "table_row")
              lines.push(block.cells.map(plain).join(" | "));
            else if (Array.isArray(block?.rich_text)) {
              const prefix = type.startsWith("heading_")
                ? "#".repeat(Number(type.at(-1)) || 1) + " "
                : type === "to_do"
                  ? block.checked
                    ? "[x] "
                    : "[ ] "
                  : type.endsWith("list_item")
                    ? "- "
                    : "";
              lines.push("  ".repeat(depth) + prefix + plain(block.rich_text));
            } else if (
              ![
                "divider",
                "column",
                "column_list",
                "table",
                "synced_block",
              ].includes(type)
            ) {
              skips++;
              gaps.add("Unsupported blocks");
            }
            if (child.has_children) await blocks(required(child.id), depth + 1);
          }
        }
        await blocks(node.id, 0);
        records.push({
          id: node.id,
          title,
          body: lines.join("\n"),
          url: required(item.url),
          kind: "page",
          updated: required(item.last_edited_time),
        });
      }
    }
  } catch (e) {
    if (!(e instanceof HttpFailure) || ![403, 404].includes(e.status)) throw e;
    if (
      node.id === id &&
      e.status === 404 &&
      (readingPage || node.kind === "database")
    )
      throw new IntegrationError("revoked");
    if (node.id === id) throw e;
    if (readingPage && e.status === 404) removed.push(node.id);
    partial = true;
    skips++;
    gaps.add("Inaccessible branch. Inventory incomplete.");
  }
  const complete = !queue.length;
  return {
    records,
    removed,
    complete,
    reconcile: complete && !partial,
    coverage: { skips, gaps: [...gaps] },
    cursor: complete ? undefined : { queue, seen: [...seen], partial },
  };
};
