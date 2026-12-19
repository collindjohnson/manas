import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api } from "../src/integrations/api";
import { driveReader } from "../src/integrations/drive";
import { startScan } from "../src/brain/integration-worker";
import type { Selection } from "../src/integrations/types";

test("Drive inventory covers all exports, ignores shortcuts and replays drive changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "integration-office-"));
  try {
    const zip = async (files: Record<string, string>) => {
      for (const [name, body] of Object.entries(files))
        await Bun.write(join(root, name), body);
      return (await Bun.$`zip -q - ${Object.keys(files)}`.cwd(root).quiet())
        .stdout;
    };
    const exports: Record<string, Buffer> = {
      doc: await zip({ "word/document.xml": "<w:t>Doc text</w:t>" }),
      sheet: await zip({
        "xl/sharedStrings.xml": "<sst><si><t>Second tab phrase</t></si></sst>",
        "xl/worksheets/sheet1.xml": '<c r="A1"><v>22</v></c>',
        "xl/worksheets/sheet2.xml": '<c r="B2" t="s"><v>0</v></c>',
      }),
      slides: await zip({ "ppt/slides/slide1.xml": "<a:t>Deck</a:t>" }),
      pdf: pdfFixture(),
    };
    const folder = "application/vnd.google-apps.folder";
    const file = (id: string, kind: string, parent = "root") => ({
      id,
      name: id,
      mimeType:
        kind === "pdf"
          ? "application/pdf"
          : "application/vnd.google-apps." + kind,
      parents: [parent],
      modifiedTime: "2024-02-01T00:00:00Z",
      version: "1",
    });
    const calls: string[] = [];
    let changed = false;
    const api = new Api("drive", "test", async (input) => {
      const u = new URL(input),
        path = u.pathname.split("/v3/")[1];
      calls.push(path);
      if (path === "files/child")
        return Response.json({ id: "child", parents: ["root"] });
      if (path === "files/root")
        return Response.json({ id: "root", mimeType: folder });
      if (path === "changes/startPageToken")
        return Response.json({ startPageToken: "baseline" });
      if (path === "changes")
        return Response.json({
          changes: changed ? [{ fileId: "outside" }] : [],
          newStartPageToken: "daily",
        });
      if (path === "files") {
        if (u.searchParams.get("q")!.includes("child"))
          return Response.json({
            files: [
              file("sheet", "spreadsheet", "child"),
              file("pdf", "pdf", "child"),
            ],
          });
        return Response.json(
          u.searchParams.has("pageToken")
            ? {
                files: [
                  file("shortcut", "shortcut"),
                  file("slides", "presentation"),
                ],
              }
            : {
                files: [file("doc", "document"), file("child", "folder")],
                nextPageToken: "p2",
              },
        );
      }
      const bytes = exports[path.split("/")[1]];
      if (!bytes) throw Error("Unexpected download");
      return new Response(new Uint8Array(bytes));
    });
    const s = { resource: { id: "root", kind: "folder" } } as Selection;
    let cp = startScan(null, new Date());
    const items = [];
    for (let i = 0; i < 4; i++) {
      const batch = await driveReader(api, { provider: "drive" }, s, cp);
      items.push(...batch.records);
      cp = { ...cp, cursor: batch.cursor, complete: batch.complete };
      expect(batch.reconcile === true).toBe(i === 3);
    }
    expect(calls.indexOf("changes/startPageToken")).toBeLessThan(
      calls.indexOf("files"),
    );
    expect(items.map((r) => r.id)).toEqual(["doc", "slides", "sheet", "pdf"]);
    expect(items[2].body).toContain("sheet2\nB2 Second tab phrase");
    expect(items[3].body).toContain("Private brief");
    expect(cp.complete).toBe(true);
    const next = await driveReader(
      api,
      { provider: "drive" },
      s,
      startScan(cp, new Date()),
    );
    expect(next.reconcile).toBe(false);
    changed = true;
    const replay = await driveReader(
      api,
      { provider: "drive" },
      s,
      startScan(cp, new Date()),
    );
    expect(replay.restartInventory).toBe(true);
    expect(replay.cursor?.folders).toEqual(["root"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function pdfFixture() {
  const stream = "BT /F1 16 Tf 20 120 Td (Private brief) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 250 250] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let pdf = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((obj, i) => {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += i + 1 + " 0 obj\n" + obj + "\nendobj\n";
  });
  return Buffer.from(
    pdf +
      xref +
      "trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n" +
      pdf.length +
      "\n%%EOF",
  );
}
