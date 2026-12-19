import {expect,test} from "bun:test";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {BrainRepository} from "../src/brain/repository";
import {FilesystemSourceAdapter} from "../src/sources/filesystem";
import {isPrimaryEvidence} from "../src/brain/evidence-contract";

test("generated Brain Index and Obsidian workspaces stay outside ingestion and evidence",async()=>{
 const root=await mkdtemp(join(tmpdir(),"manas-vault-exclusions-"));
 try {
  const brain=new BrainRepository(join(root,"brain"));await brain.initialize();
  for(const path of ["Brain Index.md",".obsidian/workspace.md","notes/../Brain Index.md"])await expect(brain.putPage(path,"generated content")).rejects.toThrow("excluded from canonical ingestion");
  await writeFile(join(brain.root,"Brain Index.md"),"<!-- manas:index:start -->\nGenerated index.");
  await mkdir(join(brain.root,".obsidian"));await writeFile(join(brain.root,".obsidian/workspace.md"),"Workspace content.");
  await writeFile(join(brain.root,"personal.md"),"A personal note about <!-- manas:index:start --> markers.");
  const documents=await new FilesystemSourceAdapter(brain.root).list();
  expect(documents.map(document=>document.suggestedPath)).toEqual(["files/personal.md"]);
  expect(isPrimaryEvidence({path:"Brain Index.md"})).toBe(false);
  expect(isPrimaryEvidence({path:".obsidian/workspace.md"})).toBe(false);
  expect(isPrimaryEvidence({path:"notes/personal.md"})).toBe(true);
  const repaired=await brain.reconcileManifest(await brain.head());
  expect(repaired).toMatchObject({created:1,renamed:0,warnings:[]});
  expect((await brain.listPages()).map(page=>page.path)).toEqual(["personal.md"]);
  expect((await brain.getPage("personal.md"))!.content).toContain("A personal note");
  const personal=(await brain.getPage("personal.md"))!;
  await writeFile(join(brain.root,"personal.md"),'---\ntags: ["my-tag"]\n---\n\n'+personal.content+'\n\n## Notes\nA saved Obsidian annotation.');
  expect(await brain.reconcileManifest(await brain.head())).toMatchObject({created:0,renamed:0,warnings:[]});
  const edited=(await brain.getPage("personal.md"))!;
  expect(edited.id).toBe(personal.id);expect(edited.revision).not.toBe(personal.revision);
  expect(edited.content).toContain('tags: ["my-tag"]');expect(edited.content).toContain("A saved Obsidian annotation.");
 }finally{await rm(root,{recursive:true,force:true});}
});
