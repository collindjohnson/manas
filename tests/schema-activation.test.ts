import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SCHEMA_PACK } from "../src/brain/schema";
import { manageSchemaActivation } from "../src/brain/schema-activation";
import { BrainRepository } from "../src/brain/repository";
import { openPgliteBrainStore } from "../src/brain/store";

const owner = { scope: "admin" as const, tenantId: "local", principal: "schema-owner" };

test("schema activation persists preview, approval, byte-preserving apply, and guarded rollback", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-schema-activation-")), repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore();
 try {
  await repository.initialize();
  execFileSync("git", ["-C", repository.root, "config", "user.name", "Schema Test"]);
  execFileSync("git", ["-C", repository.root, "config", "user.email", "schema@example.invalid"]);
  const original = "Project notes stay byte-for-byte unchanged.\r\n";
  const page = await repository.putPage("notes/project.md", original);
  const targetPack = { ...DEFAULT_SCHEMA_PACK, version: "2", pathTypes: { ...DEFAULT_SCHEMA_PACK.pathTypes, "projects/": "project" } };
  const dependencies = { repository, store, context: owner };
  const preview = await manageSchemaActivation({ ...dependencies, action: "preview", input: { targetPack } }) as any;
  expect(preview).toMatchObject({ status: "planned", plan: { compatible: true, requiresMigration: false, added: ["projects/"] } });
  const approved = await manageSchemaActivation({ ...dependencies, action: "approve", input: { id: preview.id } }) as any;
  expect(approved).toMatchObject({ status: "approved" });
  const applied = await manageSchemaActivation({ ...dependencies, action: "apply", input: { id: preview.id } }) as any;
  expect(applied).toMatchObject({ status: "applied", plan: { to: { id: "default", version: "2" } } });
  expect((await repository.snapshot()).settings.schemaPack).toEqual({ id: "default", version: "2" });
  expect((await repository.readPage(await repository.snapshot(), page.id)).content).toBe(original);
  expect((await manageSchemaActivation({ ...dependencies, action: "list" }) as any).plans).toMatchObject([{ id: preview.id, status: "applied" }]);
  const rolledBack = await manageSchemaActivation({ ...dependencies, action: "rollback", input: { id: preview.id } }) as any;
  expect(rolledBack).toMatchObject({ status: "rolled_back" });
  expect((await repository.snapshot()).settings.schemaPack).toEqual({ id: "default", version: "1" });
  expect((await repository.readPage(await repository.snapshot(), page.id)).content).toBe(original);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("schema activation refuses stale and migration-requiring plans", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-schema-stale-")), repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore();
 try {
  await repository.initialize();
  execFileSync("git", ["-C", repository.root, "config", "user.name", "Schema Test"]);
  execFileSync("git", ["-C", repository.root, "config", "user.email", "schema@example.invalid"]);
  const page = await repository.putPage("notes/project.md", "Original content.");
  const targetPack = { ...DEFAULT_SCHEMA_PACK, version: "2", pathTypes: { ...DEFAULT_SCHEMA_PACK.pathTypes, "projects/": "project" } };
  const dependencies = { repository, store, context: owner };
  const stale = await manageSchemaActivation({ ...dependencies, action: "preview", input: { targetPack } }) as any;
  await repository.putPage(page.path, "Changed after preview.", page.revision);
  await expect(manageSchemaActivation({ ...dependencies, action: "approve", input: { id: stale.id } })).rejects.toThrow("changed after this preview");
  const current = await repository.snapshot();
  const breakingPack = { ...DEFAULT_SCHEMA_PACK, version: "3", pathTypes: { ...DEFAULT_SCHEMA_PACK.pathTypes, "notes/": "project" } };
  const breaking = await manageSchemaActivation({ ...dependencies, action: "preview", input: { targetPack: breakingPack } }) as any;
  expect(breaking.plan.requiresMigration).toBe(true);
  await expect(manageSchemaActivation({ ...dependencies, action: "approve", input: { id: breaking.id } })).rejects.toThrow("needs a page migration");
  expect((await repository.snapshot()).settings.schemaPack).toEqual(current.settings.schemaPack);
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("schema activation refuses rollback after a later library change", async () => {
 const root = await mkdtemp(join(tmpdir(), "manas-schema-rollback-stale-")), repository = new BrainRepository(join(root, "brain")), store = await openPgliteBrainStore();
 try {
  await repository.initialize();
  execFileSync("git", ["-C", repository.root, "config", "user.name", "Schema Test"]);
  execFileSync("git", ["-C", repository.root, "config", "user.email", "schema@example.invalid"]);
  await repository.putPage("notes/project.md", "Original content.");
  const targetPack = { ...DEFAULT_SCHEMA_PACK, version: "2", pathTypes: { ...DEFAULT_SCHEMA_PACK.pathTypes, "projects/": "project" } };
  const dependencies = { repository, store, context: owner };
  const preview = await manageSchemaActivation({ ...dependencies, action: "preview", input: { targetPack } }) as any;
  await manageSchemaActivation({ ...dependencies, action: "approve", input: { id: preview.id } });
  await manageSchemaActivation({ ...dependencies, action: "apply", input: { id: preview.id } });
  await repository.putPage("notes/newer.md", "A later change.");
  await expect(manageSchemaActivation({ ...dependencies, action: "rollback", input: { id: preview.id } })).rejects.toThrow("latest library change");
  expect((await repository.snapshot()).settings.schemaPack).toEqual({ id: "default", version: "2" });
 } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
