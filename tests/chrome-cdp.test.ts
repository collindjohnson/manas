import { expect, test } from "bun:test";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromeProfileIsRunning } from "../src/brain/chrome-cdp";

test("a stale Chrome debugging port marker is cleared after the browser exits", async () => {
 const profile = await mkdtemp(join(tmpdir(), "manas-stale-chrome-profile-"));
 const marker = join(profile, "DevToolsActivePort");
 try {
  await writeFile(marker, "1\n/devtools/browser/stale\n");
  expect(await chromeProfileIsRunning(profile)).toBe(false);
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
 } finally {
  await rm(profile, { recursive: true, force: true });
 }
});
