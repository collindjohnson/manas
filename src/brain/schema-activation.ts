import { randomUUID } from "node:crypto";
import { assertSchemaPack, type SchemaPack } from "./schema";
import { SchemaUpgradeCoordinator, type SchemaUpgradeExecutionPlan, type SchemaUpgradeRepository } from "./schema-upgrades";
import type { AuthoritativeBrainRepository, BrainPage } from "./repository";
import type { BrainStore } from "./store";
import type { OperationContext } from "./operation-registry";

const FORMAT = "manas.schema-activation.v1";
type StoredPlan = { format: typeof FORMAT; plan: SchemaUpgradeExecutionPlan; targetPack: SchemaPack; createdAt: string; createdBy: string; details?: Array<{ path: string; from?: string; to: string; byteChange: boolean }>; installedByPlan?: boolean; appliedCommit?: string; rollbackCommit?: string };
type PlanRow = { id: string; status: SchemaUpgradeExecutionPlan["status"]; changes: unknown; approval: unknown; created_at: string | Date; updated_at: string | Date };
const locks = new Map<string, Promise<void>>();

async function withPlanLock<T>(id: string, action: () => Promise<T>): Promise<T> {
 const previous = locks.get(id) ?? Promise.resolve(); let release!: () => void;
 const current = new Promise<void>((resolve) => { release = resolve; }); locks.set(id, current); await previous;
 try { return await action(); } finally { release(); if (locks.get(id) === current) locks.delete(id); }
}
function stored(value: unknown): StoredPlan {
 if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Schema upgrade plan is unavailable.");
 const result = value as StoredPlan;
 if (result.format !== FORMAT || !result.plan || !result.targetPack) throw new Error("Schema upgrade plan is unavailable.");
 return { ...result, targetPack: assertSchemaPack(result.targetPack), plan: { ...result.plan, pageHashes: [...result.plan.pageHashes] } };
}
function summary(row: PlanRow, value: StoredPlan) {
 const { pageHashes: _pageHashes, expectedHead: _expectedHead, ...plan } = value.plan;
 return { id: row.id, status: row.status, plan, targetPack: value.targetPack, ...(value.details ? { details: value.details } : {}), createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(), ...(value.appliedCommit ? { appliedCommit: value.appliedCommit } : {}), ...(value.rollbackCommit ? { rollbackCommit: value.rollbackCommit } : {}), ...(row.approval ? { approval: row.approval } : {}) };
}
async function ownerSnapshot(repository: AuthoritativeBrainRepository, context: OperationContext) {
 if (context.scope !== "admin" || (context.tenantId ?? "local") !== "local") throw new Error("Local owner administration is required for schema changes.");
 const snapshot = await repository.snapshot();
 if (context.brainId && context.brainId !== snapshot.brainId) throw new Error("Schema upgrade brain scope is unavailable.");
 return snapshot;
}
async function pageContents(repository: AuthoritativeBrainRepository, snapshot: Awaited<ReturnType<AuthoritativeBrainRepository["snapshot"]>>): Promise<BrainPage[]> {
 return Promise.all(snapshot.pages.map((page) => repository.readPage(snapshot, page.id)));
}

export async function manageSchemaActivation(input: { repository: AuthoritativeBrainRepository & SchemaUpgradeRepository; store: BrainStore; context: OperationContext; action: "list" | "preview" | "approve" | "apply" | "rollback"; input?: Record<string, unknown> }): Promise<unknown> {
 const { repository, store, context, action } = input, args = input.input ?? {};
 const snapshot = await ownerSnapshot(repository, context), tenantId = "local", brainId = snapshot.brainId;
 if (action === "list") {
  const rows = await store.query<PlanRow>("SELECT id,status,changes,approval,created_at,updated_at FROM brain_schema_upgrade_plans WHERE tenant_id=$1 AND brain_id=$2 AND changes->>'format'=$3 ORDER BY created_at DESC,id DESC LIMIT 100", [tenantId, brainId, FORMAT]);
  const packs = await repository.listSchemaPacks(), current = packs.find((pack) => pack.id === snapshot.settings.schemaPack.id && pack.version === snapshot.settings.schemaPack.version);
  if (!current) throw new Error("The active schema pack is not available in this installation.");
  return { current, plans: rows.map((row) => summary(row, stored(row.changes))) };
 }
 if (action === "preview") {
  const targetPack = assertSchemaPack(args.targetPack as SchemaPack);
  if (targetPack.id === snapshot.settings.schemaPack.id && targetPack.version === snapshot.settings.schemaPack.version) throw new Error("Choose a schema pack version different from the active version.");
  const packs = await repository.listSchemaPacks(), fromPack = packs.find((pack) => pack.id === snapshot.settings.schemaPack.id && pack.version === snapshot.settings.schemaPack.version);
  if (!fromPack) throw new Error("The active schema pack is not available in this installation.");
  const installed = packs.find((pack) => pack.id === targetPack.id && pack.version === targetPack.version);
  if (installed && JSON.stringify(assertSchemaPack(installed)) !== JSON.stringify(targetPack)) throw new Error("That schema pack version already exists with different mappings.");
  const pages = await pageContents(repository, snapshot), coordinator = new SchemaUpgradeCoordinator(repository);
  const plan = coordinator.plan(fromPack, targetPack, pages); plan.id = randomUUID(); plan.expectedHead = snapshot.commit;
  const details = [...plan.added.map((path) => ({ path, to: targetPack.pathTypes[path]!, byteChange: false })), ...plan.removed.map((path) => ({ path, from: fromPack.pathTypes[path]!, to: "(unmapped)", byteChange: false })), ...plan.changed.map((change) => ({ path: change.prefix, from: change.from, to: change.to, byteChange: false }))];
  const value: StoredPlan = { format: FORMAT, plan, targetPack, details, createdAt: new Date().toISOString(), createdBy: context.principal ?? "owner" };
  await store.query("INSERT INTO brain_schema_upgrade_plans (id,tenant_id,brain_id,from_version,to_version,status,changes) VALUES ($1,$2,$3,$4,$5,'planned',$6::jsonb)", [plan.id, tenantId, brainId, fromPack.version, targetPack.version, JSON.stringify({ ...value, details })]);
  return { id: plan.id, status: plan.status, plan: { from: plan.from, to: plan.to, added: plan.added, removed: plan.removed, changed: plan.changed, compatible: plan.compatible, requiresMigration: plan.requiresMigration }, targetPack, details, createdAt: value.createdAt };
 }
 if (typeof args.id !== "string" || !args.id.trim()) throw new Error("Schema upgrade plan ID is required.");
 const id = args.id;
 return withPlanLock(id, async () => {
  const rows = await store.query<PlanRow>("SELECT id,status,changes,approval,created_at,updated_at FROM brain_schema_upgrade_plans WHERE id=$1 AND tenant_id=$2 AND brain_id=$3 AND changes->>'format'=$4", [id, tenantId, brainId, FORMAT]);
  const row = rows[0]; if (!row) throw new Error("Schema upgrade plan is unavailable.");
  const value = stored(row.changes), coordinator = new SchemaUpgradeCoordinator(repository);
  if (action === "approve") {
   if (row.status !== "planned") throw new Error("Schema upgrade plan is no longer pending approval.");
   if (value.plan.requiresMigration) throw new Error("This schema change needs a page migration. Only additive, byte-preserving schema updates can be approved here.");
   if (await repository.head() !== value.plan.expectedHead) throw new Error("The library changed after this preview. Create a new schema preview, then review it again.");
   coordinator.restore(value.plan); value.plan = coordinator.approve(id, value.plan.expectedHead);
   const approval = { principal: context.principal ?? "owner", at: new Date().toISOString() };
   const updated = await store.query<PlanRow>("UPDATE brain_schema_upgrade_plans SET status='approved',changes=$3::jsonb,approval=$4::jsonb,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='planned' RETURNING id,status,changes,approval,created_at,updated_at", [id, tenantId, JSON.stringify(value), JSON.stringify(approval)]);
   if (!updated[0]) throw new Error("Schema upgrade plan changed during approval.");
   return summary(updated[0], stored(updated[0].changes));
  }
  if (action === "apply") {
   if (row.status === "applied") return summary(row, value);
   if (row.status !== "approved") throw new Error("Approve this schema preview before applying it.");
   if (value.plan.requiresMigration) throw new Error("This schema change needs an explicit page migration and cannot be applied from this screen.");
   let expectedHead = await repository.head();
   if (expectedHead !== value.plan.expectedHead) throw new Error("The library changed after approval. Create a new schema preview and approve it again.");
   let installedByPlan = false;
   const packs = await repository.listSchemaPacks(), existing = packs.find((pack) => pack.id === value.targetPack.id && pack.version === value.targetPack.version);
   if (!existing) { const installed = await repository.installSchemaPack(value.targetPack, expectedHead); expectedHead = installed.commit; installedByPlan = true; }
   else if (JSON.stringify(assertSchemaPack(existing)) !== JSON.stringify(value.targetPack)) throw new Error("The target schema pack changed after approval. Create a new preview.");
   const fresh = await repository.snapshot(), pages = await pageContents(repository, fresh);
   coordinator.restore(value.plan); coordinator.updateApprovedHead(id, expectedHead ?? "");
   const result = await coordinator.apply(id, { to: value.targetPack, pages });
   value.plan = result.plan; value.appliedCommit = result.commit; value.installedByPlan = installedByPlan;
   const updated = await store.query<PlanRow>("UPDATE brain_schema_upgrade_plans SET status='applied',changes=$3::jsonb,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='approved' RETURNING id,status,changes,approval,created_at,updated_at", [id, tenantId, JSON.stringify(value)]);
   if (!updated[0]) throw new Error("Schema activation completed, but its receipt could not be saved. Reload Settings to inspect the current schema pack.");
   return summary(updated[0], stored(updated[0].changes));
  }
  if (action === "rollback") {
   if (row.status === "rolled_back") return summary(row, value);
   if (row.status !== "applied" || !value.appliedCommit) throw new Error("Only an applied schema update can be rolled back.");
   if (await repository.head() !== value.appliedCommit) throw new Error("The library changed after this schema update. Rollback is available only when this update is still the latest library change.");
   coordinator.restore({ ...value.plan, status: "applied", expectedHead: value.appliedCommit });
   const result = await coordinator.rollback(id, value.appliedCommit); value.plan = { ...value.plan, status: "rolled_back" }; value.rollbackCommit = result.commit;
   const updated = await store.query<PlanRow>("UPDATE brain_schema_upgrade_plans SET status='rolled_back',changes=$3::jsonb,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='applied' RETURNING id,status,changes,approval,created_at,updated_at", [id, tenantId, JSON.stringify(value)]);
   if (!updated[0]) throw new Error("Schema rollback completed, but its receipt could not be saved. Reload Settings to inspect the current schema pack.");
   return summary(updated[0], stored(updated[0].changes));
  }
  throw new Error("Unsupported schema activation action.");
 });
}
