// Measure only backup creation and verification, with a synthetic large file.
import { mkdtemp, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BrainRepository } from "../src/brain/repository";
import { createRuntimeBackup, verifyRuntimeBackup } from "../src/runtime-backup";
import { defaultConfig } from "../src/config";

const root = await mkdtemp(join(tmpdir(), "manas-backup-benchmark-"));
try {
	const repository = new BrainRepository(join(root, "brain"));
	await repository.initialize();
	await repository.putPage("notes/fixture.md", "Synthetic backup fixture");
	const storePath = join(root, "operational");
	const destination = join(root, "copy");
	await mkdir(storePath);
	const file = await open(join(storePath, "payload"), "wx", 0o600);
	const block = Buffer.alloc(1024 * 1024, 42);
	try {
		for (let i = 0; i < 128; i++) await file.writeFile(block);
	} finally {
		await file.close();
	}
	Bun.gc(true);
	const start = performance.now();
	const manifest = await createRuntimeBackup(
		{ ...defaultConfig(), stateRoot: join(root, "state") },
		{ repositoryRoot: repository.root, storePath, destination },
	);
	const copied = performance.now();
	if ((await verifyRuntimeBackup(destination)).id !== manifest.id) throw Error("backup mismatch");
	console.log(
		JSON.stringify({
			payloadBytes: block.length * 128,
			copyMs: copied - start,
			verifyMs: performance.now() - copied,
			maxRSS: process.resourceUsage().maxRSS,
		}),
	);
} finally {
	await rm(root, { recursive: true, force: true });
}
