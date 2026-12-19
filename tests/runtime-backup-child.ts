import { writeSync } from "node:fs";
import { createRuntimeBackup } from "../src/runtime-backup";

const fixture = JSON.parse(process.argv[2]!);
await createRuntimeBackup(fixture.config, fixture, {
 onEntryCopied() {
  writeSync(1, "copied\n");
  // Suspend after a durable checkpoint and a copied entry, allowing the parent
  // to terminate this process before backup completion.
  process.kill(process.pid, "SIGSTOP");
 },
});
