import {
  HttpFailure,
  required,
  rows,
  segment,
  type Api,
  type Data,
} from "./api";
import type { ProviderReader } from "./native";
import { IntegrationError, type RecordItem } from "./types";
import { pdfText } from "./pdf";
import { OfficeDocumentExtractor } from "../sources/extractors";

const folder = "application/vnd.google-apps.folder";
const formats = new Map([
  [
    "application/vnd.google-apps.document",
    [
      "docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
  ],
  [
    "application/vnd.google-apps.spreadsheet",
    [
      "xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
  ],
  [
    "application/vnd.google-apps.presentation",
    [
      "pptx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ],
  ],
  ["application/pdf", ["pdf", "application/pdf"]],
]);
type State = {
  phase: "inventory" | "changes" | "ready";
  token: string;
  folders?: string[];
  tree?: string[];
  page?: string;
  dirty?: boolean;
};
function fileId(value: unknown) {
  if (!/^[a-zA-Z0-9_-]+$/.test(required(value)))
    throw new IntegrationError("invalid_response");
  return String(value);
}
async function extract(api: Api, file: Data): Promise<RecordItem | undefined> {
  const id = fileId(file.id),
    format = formats.get(file.mimeType);
  if (!format) return;
  const [ext, mimeType] = format,
    pdf = ext === "pdf";
  const limit = (pdf ? 24 : 10) * 1024 * 1024;
  if (pdf && Number(file.size) > limit) return;
  let data;
  try {
    data = await api.request(
      "/drive/v3/files/" + segment(id) + (pdf ? "" : "/export"),
      pdf ? { alt: "media", supportsAllDrives: "true" } : { mimeType },
      undefined,
      undefined,
      limit,
    );
  } catch (e) {
    if (e instanceof IntegrationError && e.code === "incomplete") return;
    if (
      e instanceof HttpFailure &&
      e.status === 403 &&
      Number(file.size) > limit
    )
      return;
    throw e;
  }
  let body;
  try {
    if (pdf) body = await pdfText(data.bytes);
    else {
      const extractor = new OfficeDocumentExtractor();
      const doc = await extractor.extract({
        path: id + "." + ext,
        bytes: data.bytes,
      });
      body = doc.markdown.replace(/^# [^\n]+\n+/, "").trim();
    }
  } catch {
    return;
  }
  if (!body || Buffer.byteLength(body) > 12 * 1024 * 1024) return;
  return {
    id,
    title: required(file.name),
    url: "https://drive.google.com/open?id=" + id,
    kind: ext,
    updated: required(file.modifiedTime),
    version: required(file.version),
    body,
  };
}

// A change anywhere on this drive can be a move of an ancestor. A fresh scoped
// inventory handles those moves without ever exporting an unselected change.
export const driveReader: ProviderReader = async (api, _c, s, cp) => {
  const root = fileId(s.resource.id);
  const driveId = s.resource.kind === "drive" ? root : s.resource.parent;
  const opts = { supportsAllDrives: "true", driveId };
  const base = "/drive/v3/";
  const state = cp.cursor as State | undefined;
  let meta;
  try {
    meta = await api.json(base + "files/" + root, {
      supportsAllDrives: "true",
      fields: "id,mimeType,trashed,driveId",
    });
  } catch (e) {
    if (e instanceof HttpFailure && e.status === 404)
      throw new IntegrationError("revoked");
    throw e;
  }
  if (meta.trashed === true) throw new IntegrationError("revoked");
  if (meta.id !== root || meta.mimeType !== folder || meta.driveId !== driveId)
    throw new IntegrationError("incomplete");
  const start = async () => {
    const d = await api.json(base + "changes/startPageToken", opts);
    return {
      phase: "inventory" as const,
      token: required(d.startPageToken),
      folders: [root],
      page: undefined,
    };
  };
  const cursor: State = state ?? (await start());
  if (cursor.phase !== "inventory") {
    try {
      const d = await api.json(base + "changes", {
        ...opts,
        includeItemsFromAllDrives: "true",
        pageToken: cursor.token,
        fields:
          "changes(fileId,removed,file(parents)),nextPageToken,newStartPageToken",
        pageSize: 1000,
      });
      const tree = new Set(cursor.tree ?? [root]);
      const dirty =
        cursor.dirty ||
        rows(d.changes).some((change) => {
          if (!change.fileId) return true;
          if (tree.has(change.fileId) || s.versions?.has(change.fileId))
            return true;
          if (!Array.isArray(change.file?.parents))
            return !change.removed || !s.versions;
          return change.file.parents.some((parent: string) => tree.has(parent));
        });
      if (d.nextPageToken)
        return {
          records: [],
          complete: false,
          cursor: { ...cursor, token: required(d.nextPageToken), dirty },
        };
      const token = required(d.newStartPageToken);
      if (!dirty)
        return {
          records: [],
          complete: true,
          reconcile: cursor.phase === "changes",
          cursor: { phase: "ready", token, tree: [...tree] },
        };
      return {
        records: [],
        complete: false,
        restartInventory: true,
        cursor: { phase: "inventory", token, folders: [root] },
      };
    } catch (e) {
      if (!(e instanceof HttpFailure) || e.status !== 410) throw e;
      return {
        records: [],
        complete: false,
        restartInventory: true,
        cursor: await start(),
      };
    }
  }
  const folders = [...cursor.folders!];
  const tree = new Set(cursor.tree ?? [root]);
  const parent = fileId(folders[0]);
  // A descendant can move while a large inventory is paused. Reconfirm its
  // ancestry before listing children instead of trusting a stored queue.
  if (parent !== root) {
    let node = parent;
    const seen = new Set<string>();
    while (node !== root) {
      if (seen.has(node) || seen.size >= 256)
        throw new IntegrationError("incomplete");
      seen.add(node);
      let folderMeta;
      try {
        folderMeta = await api.json(base + "files/" + node, {
          supportsAllDrives: "true",
          fields: "id,parents,trashed,driveId",
        });
      } catch (error) {
        if (error instanceof HttpFailure && error.status === 404)
          return {
            records: [],
            complete: false,
            restartInventory: true,
            cursor: await start(),
          };
        throw error;
      }
      if (
        folderMeta.id !== node ||
        folderMeta.trashed ||
        folderMeta.driveId !== driveId ||
        folderMeta.parents?.length !== 1 ||
        !tree.has(folderMeta.parents[0])
      )
        return {
          records: [],
          complete: false,
          restartInventory: true,
          cursor: await start(),
        };
      node = fileId(folderMeta.parents[0]);
    }
  }
  const d = await api.json(base + "files", {
    ...opts,
    includeItemsFromAllDrives: "true",
    corpora: driveId ? "drive" : "user",
    q: "'" + parent + "' in parents and trashed=false",
    pageToken: cursor.page,
    pageSize: 2,
    fields:
      "incompleteSearch,nextPageToken,files(id,name,parents,mimeType,size,modifiedTime,version,driveId,trashed)",
  });
  if (d.incompleteSearch || !Array.isArray(d.files))
    throw new IntegrationError("incomplete");
  const records: RecordItem[] = [],
    retained: string[] = [];
  const gaps = new Set<string>();
  let skips = 0;
  for (const file of rows(d.files)) {
    if (
      !Array.isArray(file.parents) ||
      !file.parents.includes(parent) ||
      file.trashed ||
      file.driveId !== driveId
    )
      throw new IntegrationError("incomplete");
    const id = fileId(file.id);
    if (file.mimeType === folder) {
      if (!tree.has(id)) {
        tree.add(id);
        folders.push(id);
      }
      continue;
    }
    if (
      file.version &&
      s.versions?.get(id) === String(file.version) &&
      formats.has(file.mimeType)
    ) {
      retained.push(id);
      continue;
    }
    const item = await extract(api, file);
    if (item) records.push(item);
    else {
      skips++;
      if (formats.has(file.mimeType)) {
        retained.push(id);
        gaps.add("Unreadable, image-only or oversized content");
      } else gaps.add("Unsupported file or shortcut excluded");
    }
  }
  if (!d.nextPageToken) folders.shift();
  const reconcile = folders.length === 0;
  return {
    records,
    retained,
    coverage: { skips, gaps: [...gaps] },
    complete: false,
    cursor: reconcile
      ? { phase: "changes", token: cursor.token, tree: [...tree] }
      : {
          phase: "inventory",
          folders,
          tree: [...tree],
          page: d.nextPageToken,
          token: cursor.token,
        },
  };
};
