import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createBrainEngine } from "../src/engine";
import { defaultConfig } from "../src/config";
import { currentProcessingSummary } from "../src/brain/processing-summary";
import { contentDigest, sourceText } from "../src/brain/topic-labeling";

test("Settings counts current source labels, external labels and current model embeddings without stale revisions", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-processing-summary-"));
 const engine = await createBrainEngine({ config: defaultConfig({ MANAS_STATE: join(root, "state") }), repositoryRoot: join(root, "brain"), storePath: join(root, "store") });
 try {
  execFileSync("git", ["-C", engine.repository.root, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", engine.repository.root, "config", "user.email", "test@example.invalid"]);
  const current = await engine.repository.putPage("notes/current.md", "Updated source text", undefined, { type: "test", externalId: "current", contentHash: "source-current" });
  const external = await engine.repository.putPage("notes/external.md", "Luna reviewed note", undefined, { type: "test", externalId: "external", contentHash: "external-source", provenance: { sourceType: "test", retrievedAt: "2026-11-03T00:00:00Z", metadata: { labelingStatus: "complete", labelingSourceHash: "external-source", labelingModel: "gpt-6-luna-high" } } });
  const fallback = await engine.repository.putPage("notes/fallback.md", "---\ntags: [manual]\n---\n\nSource without an explicit upstream hash");
  const stale = await engine.repository.putPage("notes/stale.md", "Changed since labeling", undefined, { type: "test", externalId: "stale", contentHash: "new-source", provenance: { sourceType: "test", retrievedAt: "2026-11-03T00:00:00Z", metadata: { labelingStatus: "complete", labelingSourceHash: "old-source" } } });
  const snapshot = await engine.repository.snapshot();
  const insert = async (id: string, kind: string, hash: string, model: string, status: string) => {
   await engine.store!.query("INSERT INTO brain_document_processing (tenant_id,brain_id,document_id,kind,content_hash,model_identity,status) VALUES ('local',$1,$2,$3,$4,$5,$6)", [snapshot.brainId, id, kind, hash, model, status]);
  };
  await insert(current.id, "embedding", current.contentHash, "embed-current", "complete");
  await insert(current.id, "embedding", "old-note", "embed-current", "failed");
  await insert(current.id, "embedding", current.contentHash, "embed-old", "failed");
  await insert(current.id, "labeling", "source-current", "label-current", "pending");
  await insert(current.id, "labeling", current.contentHash, "label-current", "failed");
  await insert(current.id, "labeling", "source-current", "label-old", "complete");
  await insert(external.id, "labeling", "external-source", "label-current", "pending");
  await insert(fallback.id, "labeling", contentDigest(sourceText(fallback)), "label-current", "complete");
  await insert(stale.id, "labeling", "old-source", "label-current", "complete");
  await insert("deleted-document", "labeling", "deleted-source", "label-current", "failed");
  expect(await currentProcessingSummary(engine.repository, snapshot, engine.store!, { embedding: "embed-current", labeling: "label-current" })).toEqual({ "embedding.complete": 1, "labeling.pending": 1, "labeling.complete": 2 });
 } finally { await engine.close(); await rm(root, { recursive: true, force: true }); }
}, 30000);
