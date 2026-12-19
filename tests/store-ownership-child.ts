import { acquireStoreOwnership } from "../src/brain/ownership";

async function ownStore(path: string) {
 await acquireStoreOwnership(path);
}

await ownStore(process.argv[2]!);
console.log("locked");
for await (const command of console) {
 if (command !== "confirm") throw new Error("unexpected ownership command");
 // Deliberately collect unreachable objects while the owning process remains alive.
 Bun.gc(true);
 await Bun.sleep(50);
 Bun.gc(true);
 console.log("alive");
}
