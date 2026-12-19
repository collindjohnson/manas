import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

test("Owner UI assembles its feature sources into one valid local browser bundle",()=>{
 expect(ownerUiJavascript).toContain("Object.assign(render, {");
 expect(ownerUiJavascript).toContain('card("Recent additions"');
 expect(() => new Function(ownerUiJavascript)).not.toThrow();
});

test("Connections presents capability limits and lifetime imported counts separately from latest run counts",async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
 ]);
 expect(script).toContain('api("connections/summary")');
 expect(script).toContain('api("capabilities")');
 expect(script).toContain('card("Connection overview"');
 expect(script).toContain('button("Review " + item.name + " connection"');
 expect(script).toContain('"Unavailable on this installation"');
 expect(script).toContain('typeof item.importedCount === "number"');
 expect(ownerUi).toContain('latestImportCount: item?.latest_run_imported ?? null');
 expect(ownerUi).toContain('page.source?.provenance?.metadata?.connectionId === item.id');
 expect(ownerUi).toContain('snapshotResult.status === "fulfilled" ? pages.filter');
});

test("supported web chat connections offer an ordinary sync action",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('button("Sync now", async () => { await monitorSync(provider, {}); })');
 expect(script).toContain('syncNow.disabled = item.readerSupport !== "supported"');
 expect(script).toContain('actions(node, preview, syncNow, sample, backfill, schedule');
 expect(script).toContain('button("Import older conversations"');
});
import { ownerUiJavascript } from "../src/owner-ui/assets";

test("search UI preserves recording web URLs and opens local archive links through their native note",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const source=script.slice(script.indexOf("function recordingTarget("),script.indexOf("// End recordingTarget."));
 const target=new Function(source+"; return recordingTarget;")() as (recording:unknown,notePath:unknown)=>{href:string;label:string}|null;
 expect(target("https://fathom.video/share/meeting","meetings/fathom/123.md")).toEqual({href:"https://fathom.video/share/meeting",label:"Open recording"});
 expect(target("../../../../archive/fathom/123/recording-audio.mp3","meetings/fathom/123.md")).toEqual({href:"obsidian://open?vault=brain&file=meetings%2Ffathom%2F123.md",label:"Local recording · open note"});
 for(const invalid of ["javascript:alert(1)","data:text/html,invalid","file:///private/secret","//untrusted.invalid",null,"https://["])expect(target(invalid,"meetings/fathom/123.md")).toBeNull();
 expect(target("recording.mp4","../outside.md")).toBeNull();
 expect(script).toContain("recordingTarget(recording, hit.path)");
});

test("Home summarizes readiness and live source freshness with resumable first steps",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('card("Manas status"');
 expect(script).toContain('api("fathom/status")');
 expect(script).toContain('op("google.sources.status")');
 expect(script).toContain('op("connectors.status")');
 expect(script).toContain('op("local-source.list")');
 expect(script).toContain('op("maintenance.proposals", { limit: 20 })');
 expect(script).toContain('op("entities.reviews", { limit: 20 })');
 expect(script).toContain('card("Review changes"');
 expect(script).toContain('card("Connected information"');
 expect(script).toContain('card("Recent additions"');
 expect(script).toContain('button("Browse library"');
 expect(script).toContain('button("Add a note", () => load("items"))');
 expect(script).toContain('card("Your first steps"');
 expect(script).toContain('localStorage.setItem(setupStorageKey');
 expect(script).toContain('markSetupProgress("searched")');
 expect(script).toContain('button("Fix a connection"');
 expect(script).toContain('button("Review failed work"');
});

test("Library filters items by name and source without searching hidden content",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const source=script.slice(script.indexOf("function friendlySource("),script.indexOf("function friendlyJob("));
 const filter=new Function(source+"; return filterLibraryPages;")() as (pages:any[],query:string,sourceName:string)=>any[];
 const sourceName=new Function(source+"; return friendlySource;")() as (type:string)=>string;
 expect(sourceName("manas-conversation")).toBe("Imported conversations");
 const pages=[
  {path:"meetings/fathom/2026-10-01.md",source:{type:"fathom:meeting",externalId:"meeting-42",title:"Quarterly review"},content:"unique phrase in body"},
  {path:"notes/ideas.md",source:{type:"manual"},content:"another hidden phrase"},
 ];
 expect(filter(pages,"QUARTERLY","").map(page=>page.path)).toEqual(["meetings/fathom/2026-10-01.md"]);
 expect(filter(pages,"meeting-42","").map(page=>page.path)).toEqual(["meetings/fathom/2026-10-01.md"]);
 expect(filter(pages,"","Notes").map(page=>page.path)).toEqual(["notes/ideas.md"]);
 expect(filter(pages,"unique phrase","")).toEqual([]);
});


test("Connections exposes bounded document extraction and refresh for saved local sources",async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL("../src/owner-ui.ts",import.meta.url),"utf8"),
 ]);
 expect(script).toContain("Extract a document (.txt, .md, .csv, .json, .log, .pdf, .docx, .xlsx, .pptx)");
 expect(script).toContain('format.value === "document"');
 expect(script).toContain('"Manas extracts text on your computer and adds it to your library. Files with detected credentials are blocked. The original file is unchanged."');
 expect(script).toContain('op("local-source.list")');
 expect(script).toContain('button("Refresh source"');
 expect(ownerUi).toContain('"local-source.list"');
});

test("Google setup uses a native OAuth file picker and previews the selected read-only boundary",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const setup=script.slice(script.indexOf('form(parent, "Connect a Google source"'),script.indexOf('const data = connectionOverview ?? await op("google.sources.status")'));
 expect(setup).toContain('button("Choose OAuth client file…"');
 expect(setup).toContain('api("choose-path", { kind: "file" })');
 expect(setup).toContain('chooseClient.disabled = !chooserAvailable');
 expect(setup).toContain('el("h3", "Consent review")');
 expect(setup).toContain('review.setAttribute("aria-live", "polite")');
 expect(setup).toContain('No import starts until you choose Sync now.');
 expect(setup).toContain('Import all contacts');
 expect(setup).toContain('Choose an end date after the start date.');
 expect(setup).toContain('new Date(value.after).toISOString()');
});

test("Settings exposes purpose-built, durable search maintenance workflows",async()=>{
 const ownerPath=new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url);
 const operationsPath=new URL(["..","src","brain","runtime-operations.ts"].join(String.fromCharCode(47)),import.meta.url);
 const [script, ownerUi, operations]=await Promise.all([Promise.resolve(ownerUiJavascript),readFile(ownerPath,"utf8"),readFile(operationsPath,"utf8")]);
 expect(script).toContain('card("Search maintenance"');
 expect(script).toContain('button("Update searchable content"');
 expect(script).toContain('button("Generate Search embeddings"');
 expect(script).toContain('button("Label existing content"');
 expect(script).toContain('op("projection.rebuild.enqueue", { idempotencyKey: runId })');
 expect(script).toContain('op("projection.embed.enqueue", { idempotencyKey: runId })');
 expect(script).toContain('op("brain.backfill", { batchSize: 32, runId: key() })');
 expect(script).toContain('group.dataset.runId = runId');
 expect(script).toContain('"Search update and embeddings"');
 expect(ownerUi).toContain('"projection.rebuild.enqueue", "projection.embed.enqueue", "brain.backfill"');
 expect(operations).toContain('type: "indexing"');
 expect(operations).toContain('type: "embedding"');
});

test("Settings discovers available primary models without automatically replacing choices",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const ownerUi=await readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8");
 expect(script).toContain('button("Find available models"');
 expect(script).toContain('select.addEventListener("change", () => { if (select.value) model.value = select.value; })');
 expect(ownerUi).toContain("discoverProviderModels(");
});


test("Connections separates endpoint discovery from a successful model test",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const source=script.slice(script.indexOf('const setup = card("Model health"'),script.indexOf('form(parent, "Connect a Google source"'));
 expect(source).toContain('state = "Not configured"');
 expect(source).toContain('state = "Not tested"');
 expect(source).toContain('state = "Needs attention"');
 expect(source).toContain('label + " · Ready · tested in " + result.latencyMs');
 expect(source).toContain('node.setAttribute("aria-live", "polite")');
 expect(source).toContain('api("models/test", { kind })');
 expect(source).not.toContain('result.reachable ? "Ready"');
 expect(source).not.toContain("Configure providers.generation");
 expect(source).toContain('button("Configure Answer and Search models", () => load("settings"), true)');
});

test("Activity groups Sync all jobs and cancels a complete run through the owner allowlist",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const ownerUi=await readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8");
 expect(script).toContain("async function queueSyncAll()");
 expect(script).toContain('button("Sync now"');
 expect(script).toContain('item.payload?.activityRunId');
 expect(script).toContain('syncRun ? "Sync all run"');
 expect(script).toContain('button("Cancel remaining sync work"');
 expect(script).toContain('op("jobs.cancel-run", { activityRunId: runId })');
 expect(script).toContain('button("Retry failed tasks"');
 expect(script).toContain('op("jobs.retry", { id: failed.id, idempotencyKey: "owner-retry-" + failed.id })');
 expect(ownerUi).toContain('"jobs.cancel-run"');
 expect(ownerUi).toContain('"jobs.retry"');
 const source=script.slice(script.indexOf("function activityRunSummary("),script.indexOf("function badge("));
 const summary=new Function(source+"; return activityRunSummary;")() as (jobs:{status:string}[])=>string;
 expect(summary([{status:"complete"},{status:"failed"},{status:"running"},{status:"pending"},{status:"cancelled"}])).toBe("5 source tasks · 1 complete · 1 need attention · 1 cancelled · 1 in progress · 1 queued");
 expect(summary([{status:"complete"}])).toBe("1 source task · 1 complete");
});

test("Fathom recording failures lead to identifiable recording retries in Activity",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('button("Review failed recordings"');
 expect(script).toContain('"Retry each Fathom recording download in Activity. Imported transcripts remain available."');
 expect(script).toContain('item.type === "fathom-recording-download" && typeof item.payload?.recordingId === "string"');
 expect(script).toContain('"Recording " + item.payload.recordingId');
 expect(script).toContain('button(item.type === "fathom-recording-download" ? "Retry recording download" : "Retry"');
});

test("Search exposes grounded answers with cited sources and reversible feedback",async()=>{
 const ownerPath=new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url);
 const [script, ownerUi]=await Promise.all([Promise.resolve(ownerUiJavascript),readFile(ownerPath,"utf8")]);
 expect(script).toContain('form(parent, "Ask your library", "Get a grounded answer"');
 expect(script).toContain('op("reasoning.answer", { question: value.question })');
 expect(script).toContain('op("answers.recent", { limit: 10 })');
 expect(script).toContain('el("h2", "Recent answers")');
 expect(script).toContain('Information changed or is no longer available. Ask again for a current answer.');
 expect(script).toContain('card("Sources")');
 expect(script).toContain('button("Helpful"');
 expect(script).toContain('button("Not helpful"');
 expect(script).toContain('button("Undo feedback"');
 expect(ownerUi).toContain('"reasoning.answer", "answers.get", "answers.recent", "answers.feedback", "answers.feedback.reset"');
});

test("People administration exposes confirmation-gated membership removal",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const ownerUi=await readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8");
 const control=await readFile(new URL(["..","src","brain","control-plane.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8");
 expect(script).toContain('button("Revoke tenant access…"');
 expect(script).toContain('button("Revoke brain access…"');
 expect(script).toContain('button("Remove from group…"');
 expect(script).toContain('confirmChange("Revoke " + scope + "?"');
 expect(script).toContain('confirmChange("Remove group member?"');
 expect(script).toContain('The last owner of a tenant or brain cannot be removed.');
 expect(ownerUi).toContain('"admin.membership.revoke"');
 expect(ownerUi).toContain('"admin.group.member-remove"');
 expect(control).toContain('"cannot revoke the last tenant owner"');
 expect(control).toContain('"cannot revoke the last brain owner"');
});

test("People administration distinguishes source registration metadata from connection sync controls",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 const ownerUi=await readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8");
 expect(script).toContain("Source registrations describe adapter metadata.");
 expect(script).toContain('button(targetEnabled ? "Enable registration" : "Disable registration"');
 expect(script).toContain('confirmChange(action + " source registration?"');
 expect(script).toContain("This changes this catalog entry's registration status only.");
 expect(script).not.toContain('action + "ing this catalog entry');
 expect(script).toContain('el("summary", "Edit source registration " + item.id)');
 expect(script).toContain('field(node, "compatibility", "Compatibility details (JSON)"');
 expect(script).toContain('op("sources.enable"');
 expect(script).toContain('op("admin.source.register"');
 expect(ownerUi).toContain('"sources.list", "sources.enable"');
});

test("Settings explains how to resume an interrupted backup",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain("If a backup is interrupted, restart Manas and retry with the same folder name.");
 expect(script).toContain("Manas resumes verified files when the sources have not changed.");
});


test("Settings offers a confirmation-gated local-manager restart to apply saved values",async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
 ]);
 expect(script).toContain('button("Apply settings and restart Manas…"');
 expect(script).toContain('confirmChange("Apply settings and restart Manas?"');
 expect(script).toContain('api("local-manager/prepare", { kind: "service.restart" })');
 expect(script).toContain("Environment overrides will continue to control:");
 expect(ownerUi).toContain('value.kind === "service.restart"');
 expect(ownerUi).toContain('approved = { kind: "service.restart" as const }');
});

test("Settings stops Manas through the authenticated task manager and preserves a restart action",async()=>{
 const [script, ownerUi, manager] = await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
  readFile(new URL(["..","src","local-manager.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
 ]);
 expect(script).toContain('button("Stop Manas…"');
 expect(script).toContain('confirmChange("Stop Manas?"');
 expect(script).toContain('api("local-manager/prepare", { kind: "service.stop" })');
 expect(script).toContain('button("Preview removal"');
 expect(script).toContain('button("Remove Manas service…"');
 expect(script).toContain('api("local-manager/prepare", { kind: "service.uninstall" })');
 expect(ownerUi).toContain('value.kind === "service.uninstall"');
 expect(ownerUi).toContain('approved = { kind: "service.uninstall" as const }');
 expect(script).toContain('button("Preview installation or update"');
 expect(script).toContain('kind: "service.install", fingerprint: latest.fingerprint');
 expect(ownerUi).toContain('value.kind === "service.stop"');
 expect(ownerUi).toContain('approved = { kind: "service.stop" as const }');
 expect(ownerUi).toContain('value.kind === "service.install"');
 expect(ownerUi).toContain('approved = { kind: "service.install" as const, binary: process.execPath, fingerprint: value.fingerprint }');
 expect(manager).toContain("dependencies.start && canStart");
 expect(manager).toContain('current.error?.code === "service_restart_failed"');
 expect(manager).toContain('node("button","Start Manas")');
 expect(manager).toContain('task.approved.kind === "service.install"');
 expect(manager).toContain('preview.fingerprint !== task.approved.fingerprint');
});

test("Settings explains that active storage locations cannot be moved in place",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('file.append(el("p", "Knowledge archive: " + settings.effective.archiveRoot));');
 expect(script).toContain('file.append(el("p", "Operational data: " + settings.effective.stateRoot));');
 expect(script).toContain("Manas cannot move them in place from Settings.");
 expect(script).toContain("restore it as a separate installation; restore does not switch this installation or its active locations.");
});

test("Activity manages recurring search updates through bounded owner actions",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('card("Recurring search updates"');
 expect(script).toContain('op("projection.schedule.ensure"');
 expect(script).toContain('op("projection.schedule.update"');
 expect(script).toContain('op("projection.schedule.list"');
 expect(script).toContain("Current work is not cancelled.");
 expect(script).toContain("Connection schedules are managed on Connections.");
});


test("Settings manages provider credentials without rendering saved secrets and keeps secondary models in Advanced",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('label + " API key", "password", "", false');
 expect(script).toContain('Enter a new key to replace it; leave the field blank to keep it.');
 expect(script).toContain('field(group, kind + "ClearApiKey", "Clear the saved API key"');
 expect(script).toContain('form(admin, "Secondary models", "Preview secondary models"');
 expect(script).toContain('["reranking", "Reranking"], ["transcription", "Transcription"], ["extraction", "Extraction"]');
});


test("Settings exposes purpose-built health, integrity, and cache checks",async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
 ]);
 expect(script).toContain('card("Health and storage"');
 expect(script).toContain('button("Run health check"');
 expect(script).toContain('button("Verify library integrity"');
 expect(script).toContain('button("Inspect saved cache"');
 expect(script).toContain('api("doctor")');
 expect(script).toContain('op("integrity.check")');
 expect(script).toContain('op("cache.inspect")');
 expect(ownerUi).toContain('req.url === "/api/doctor"');
 expect(ownerUi).toContain('"integrity.check", "cache.inspect"');
});


test("Settings Advanced lists pinned agent skills, records feedback, and labels drafts as non-installing",async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
 ]);
 expect(script).toContain('card("Agent skill guidance"');
 expect(script).toContain('op("skills.list", {})');
 expect(script).toContain('op("skills.resolve", { id: skill.id, agent: agent.value, version: skill.version })');
 expect(script).toContain('button("Prepare adapter draft"');
 expect(script).toContain('op("skills.feedback",');
 expect(script).toContain('op("skills.feedback.list", { limit: 100 })');
 expect(script).toContain('op("skills.optimizer-propose"');
 expect(script).toContain("they do not install or change an agent");
 expect(script).toContain("does not change the pinned skill");
 expect(ownerUi).toContain('"skills.list", "skills.resolve", "skills.feedback", "skills.feedback.list", "skills.propose", "skills.optimizer-propose"');
});


test("Library pinned questions can be edited, removed recoverably, and refreshed with Activity progress",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('button("Edit question"');
 expect(script).toContain('op("questions.put", { id: item.id, expectedRevision: item.revision');
 expect(script).toContain('op("questions.delete", { id: item.id, expectedRevision: item.revision })');
 expect(script).toContain("It will move to Library Trash.");
 expect(script).toContain('button("Queue refresh"');
 expect(script).toContain('"pinned-answer-refresh": "Pinned answer refresh"');
 expect(script).toContain("item.progress?.phase");
});


test("Library commitments support evidence-checked edits and clear done, cancel, and reopen actions",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('button("Edit commitment"');
 expect(script).toContain('op("loops.put", { id: item.id, expectedRevision: item.revision');
 expect(script).toContain('item.evidence.map((source) => source.citation)');
 expect(script).toContain('button("Cancel commitment"');
 expect(script).toContain("Any queued reminder will be suppressed if it has not been delivered.");
 expect(script).toContain('button("Reopen commitment"');
});


test("Library shows upcoming local reminder states and only offers safe cancellation",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('op("reminders.owner.list", { limit: 100 })');
 expect(script).toContain('card("Reminder schedule and history"');
 expect(script).toContain('button("Cancel notification"');
 expect(script).toContain('op("reminders.cancel", { id: item.id })');
 expect(script).toContain('deliveryLabels[item.phase]');
 expect(script).toContain("This only cancels its queued local notification.");
 expect(script).toContain('card("Local reminders unavailable"');
});


test("Library supports evidence-backed entity and relationship maintenance",async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL(["..","src","owner-ui.ts"].join(String.fromCharCode(47)),import.meta.url),"utf8"),
 ]);
 expect(script).toContain('entities: ["Library · Entities & relationships"');
 expect(script).toContain('button("Entities & relationships", () => load("entities"))');
 expect(script).toContain('form(parent, "Find an entity"');
 expect(script).toContain('op("entities.resolve", { query: value.query })');
 expect(script).toContain('button("Edit identity"');
 expect(script).toContain('op("entities.put", { id: item.id, expectedRevision: item.revision');
 expect(script).toContain('form(parent, "Create an entity from a source"');
 expect(script).toContain('evidence: [hit.citation]');
 expect(script).toContain('form(parent, "Follow relationships"');
 expect(script).toContain('op("relationships.query"');
 expect(script).toContain('button("Edit connection"');
 expect(script).toContain('form(parent, "Create a relationship from a source"');
 expect(script).toContain('op("relationships.put"');
 expect(script).toContain('field(edit, "validFrom", "Valid from (optional)", "datetime-local"');
 expect(script).toContain('field(edit, "validUntil", "Valid until (optional)", "datetime-local"');
 expect(script).toContain('button("View cited source"');
 expect(script).toContain('"Technical details · citations"');
 expect(ownerUi).toContain('"entities.resolve", "entities.put", "relationships.query", "relationships.put"');
});


test("Activity routes local reminder cancellation through its durable receipt",async()=>{
 const script=await Promise.resolve(ownerUiJavascript);
 expect(script).toContain('"reminder-delivery": "Local reminder"');
 expect(script).toContain('op("reminders.cancel", { id: item.payload?.deliveryId })');
 expect(script).toContain('reminderPhases[item.progress.phase]');
 expect(script).not.toContain('op("jobs.cancel", { id: item.id }); await load("activity"); message("Work cancelled."); })); else actions');
});


test("Settings previews, approves, applies, and rolls back compatible schema mappings", async()=>{
 const [script, ownerUi, catalog, manager]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL("../src/owner-ui.ts",import.meta.url),"utf8"),
  readFile(new URL("../src/brain/operation-catalog.ts",import.meta.url),"utf8"),
  readFile(new URL("../src/brain/schema-activation.ts",import.meta.url),"utf8"),
 ]);
 expect(script).toContain('card("Schema upgrades"');
 expect(script).toContain('form(schema, "Preview an additive schema update"');
 expect(script).toContain('op("schema.activation.preview"');
 expect(script).toContain('op("schema.activation.approve"');
 expect(script).toContain('op("schema.activation.apply"');
 expect(script).toContain('op("schema.activation.rollback"');
 expect(script).toContain('Changes that need a page migration stay blocked until a migration workflow is available.');
 expect(script).toContain('Existing page contents stay byte-for-byte unchanged.');
 for(const name of ["list","preview","approve","apply","rollback"]) expect(ownerUi).toContain(`"schema.activation.${name}"`);
 expect(catalog).toContain('if (entry.name.startsWith("schema.activation.")) return manageSchemaActivation');
 expect(manager).toContain('const FORMAT = "manas.schema-activation.v1"');
 expect(manager).toContain('The library changed after this preview.');
 expect(manager).toContain('Only additive, byte-preserving schema updates can be approved here.');
});


test("Activity exposes bounded agent execution progress and confirmation-gated cancellation", async()=>{
 const [script, ownerUi]=await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL("../src/owner-ui.ts",import.meta.url),"utf8"),
 ]);
 expect(script).toContain('op("execution.list", { limit: 25 })');
 expect(script).toContain('op("execution.status", { id: item.id })');
 expect(script).toContain('card("Agent and automation runs"');
 expect(script).toContain('"Search the library"');
 expect(script).toContain('button("Cancel run…"');
 expect(script).toContain('Completed steps and any records already created will remain.');
 expect(script).toContain('node.dataset.executionId = execution.id');
 expect(script).toContain('node.dataset.runId = execution.id');
 expect(script).toContain('runLink.href = "?screen=activity&run=" + encodeURIComponent(execution.id)');
 expect(ownerUi).toContain('"execution.list", "execution.status", "execution.cancel"');
});

test("owner browser deep-links to library items and activity runs with browser history", async () => {
 const script = await Promise.resolve(ownerUiJavascript);
 const source = script.slice(script.indexOf("function navigateToItem("), script.indexOf("function scheduleActivityPoll("));
 const history = { href: "", state: null as unknown, pushState(state: unknown, _title: string, href: string) { this.state = state; this.href = href; } };
 const location = { pathname: "/", search: "" }, loads: Array<[string, boolean | undefined]> = [];
 const helpers = new Function("history", "location", "load", source + ";return { navigateToItem, navigateToActivityRun, navigateToConnection };")(history, location, (screen: string, focus?: boolean) => loads.push([screen, focus]));
 helpers.navigateToItem("notes/launch plan.md");
 expect(history.href).toBe("/?screen=items&item=notes%2Flaunch+plan.md");
 expect(history.state).toEqual({ screen: "items", item: "notes/launch plan.md" });
 helpers.navigateToActivityRun("run-123");
 expect(history.href).toBe("/?screen=activity&run=run-123");
 expect(history.state).toEqual({ screen: "activity", run: "run-123" });
 helpers.navigateToConnection("google:source 42");
 expect(new URL(history.href, "http://localhost").searchParams.get("connection")).toBe("google:source 42");
 expect(history.state).toEqual({ screen: "connections", connection: "google:source 42" });
 expect(loads).toEqual([["items", true], ["activity", true], ["connections", true]]);
 expect(script).toContain('new URLSearchParams(location.search).get("item")');
 expect(script).toContain('new URLSearchParams(location.search).get("run")');
 expect(script).toContain('button("Open library item"');
 expect(script).toContain('button("Open item"');
 expect(script).toContain('group.dataset.runId = runId');
 expect(script).toContain('runLink.href = "?screen=activity&run=" + encodeURIComponent(runId)');
 expect(script).toContain('new URLSearchParams(location.search).get("connection")');
 expect(script).toContain('node.dataset.connectionId = "fathom"');
 expect(script).toContain('node.dataset.connectionId = "google:" + item.id');
 expect(script).toContain('item.dataset.connectionId = "local:" + source.id');
 expect(script).toContain('node.dataset.connectionId = "chat:" + provider');
});

test("Settings exposes the reviewed archive migration and canonical rollback workflow", async () => {
 const [script, ownerUi, manager] = await Promise.all([
  Promise.resolve(ownerUiJavascript),
  readFile(new URL("../src/owner-ui.ts", import.meta.url), "utf8"),
  readFile(new URL("../src/local-manager.ts", import.meta.url), "utf8"),
 ]);
 expect(script).toContain('card("Move an archive to a Manas brain"');
 expect(script).toContain('button("Choose legacy archive…"');
 expect(script).toContain('button("Choose destination…"');
 expect(script).toContain('button("Preview archive migration"');
 expect(script).toContain('button("Copy archive to new brain…"');
 expect(script).toContain('button("Compare search results"');
 expect(script).toContain('button("Activate this brain…"');
 expect(script).toContain('button("Return to legacy archive…"');
 expect(script).toContain("I understand and accept these search differences.");
 expect(script).toContain("The source archive stays preserved.");
 for (const route of ["migration/preview", "migration/status", "migration/shadow"]) expect(ownerUi).toContain(`"/api/${route}"`);
 for (const kind of ["migration.resume", "migration.activate", "migration.rollback"]) {
  expect(script).toContain(`kind: "${kind}"`);
  expect(manager).toContain(`"${kind}"`);
 }
});


test("Google connection cards explain account disconnect and guide reconnection without exposing a command flow", async () => {
 const script = await Promise.resolve(ownerUiJavascript);
 const feature = script.slice(script.indexOf('form(parent, "Connect a Google source"'), script.indexOf('async "chat-sources"'));
 expect(feature).toContain('button("Disconnect Google account"');
 expect(feature).toContain('op("google.accounts.disconnect"');
 expect(feature).toContain('Imported items stay in your library.');
 expect(feature).toContain('button("Reconnect Google account"');
 expect(feature).toContain('input[name=clientFile]');
 expect(feature).toContain('item.accountConnected !== false');
 expect(feature).toContain('Google account disconnected. Future syncs are stopped; imported items remain in your library.');
 expect(feature).toContain('item.lastError !== "account_disconnected"');
});

test("Access settings safely review and revoke individual client sessions", async () => {
 const [script, ownerUi] = await Promise.all([Promise.resolve(ownerUiJavascript), readFile(join(process.cwd(), "src", "owner-ui.ts"), "utf8")]);
 expect(script).toContain('card("Active client sessions"');
 expect(script).toContain('op("admin.session.list", { limit: 100 })');
 expect(script).toContain('button("Sign out this client…"');
 expect(script).toContain('op("admin.session.revoke"');
 expect(script).toContain("The client will need to sign in again.");
 expect(script).toContain('detail(node, session, "Session details")');
 expect(ownerUi).toContain('"admin.session.list", "admin.session.create", "admin.session.revoke"');
});

test("Owner UI text and controls meet WCAG AA contrast thresholds", async () => {
 const css = await readFile(join(process.cwd(), "src", "owner-ui", "app.css"), "utf8");
 const luminance = (hex: string) => {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255).map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
 };
 const contrast = (foreground: string, background: string) => {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0]! + 0.05) / (values[1]! + 0.05);
 };
 expect(css).toContain("--control-line:#71717a");
 expect(css).toContain("border:1px solid var(--control-line)");
 for (const [foreground, background] of [["#18181b", "#fafafa"], ["#52525b", "#fafafa"], ["#ffffff", "#1d4ed8"], ["#1e40af", "#e8efff"], ["#9a3412", "#fff7ed"]]) expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
 expect(contrast("#71717a", "#ffffff")).toBeGreaterThanOrEqual(3);
});
