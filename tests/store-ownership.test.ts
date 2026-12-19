import { expect, test } from "bun:test";
import { withDeadline } from "./maintenance-test-support";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireStoreOwnership, StoreOwnedError } from "../src/brain/ownership";
import { openPgliteBrainStore } from "../src/brain/store";

test("exclusive ownership covers aliases and releases on close", async () => {
	const root = await mkdtemp(join(tmpdir(), "manas-owner-"));
	try {
		const release = await acquireStoreOwnership(join(root, "store"));
		try {
			await symlink(join(root, "store"), join(root, "alias"));
			await expect(acquireStoreOwnership(join(root, "alias"))).rejects.toBeInstanceOf(StoreOwnedError);
		} finally { release(); release(); }
		(await acquireStoreOwnership(join(root, "store")))();
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("kernel releases ownership after a killed process", async () => {
	const root = await mkdtemp(join(tmpdir(), "manas-owner-crash-"));
	const child = Bun.spawn([process.execPath, join(process.cwd(), "tests/store-ownership-child.ts"), root], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const acquireAndRelease = async () => { (await acquireStoreOwnership(root))(); };
	const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let pending = "";
	const readLine = async () => {
		while (!pending.includes("\n")) {
			const next = await reader.read();
			if (next.done) throw new Error("ownership child exited before confirming readiness");
			pending += next.value;
		}
		const newline = pending.indexOf("\n"), line = pending.slice(0, newline);
		pending = pending.slice(newline + 1);
		return line;
	};
	try {
		expect(await withDeadline(readLine(), 10_000, "ownership child did not acquire its lock")).toBe("locked");
		await expect(acquireAndRelease()).rejects.toBeInstanceOf(StoreOwnedError);
		child.stdin.write("confirm\n"); await child.stdin.flush();
		expect(await withDeadline(readLine(), 10_000, "ownership child did not confirm its lock")).toBe("alive");
		expect(child.exitCode).toBeNull();
		await expect(acquireAndRelease()).rejects.toBeInstanceOf(StoreOwnedError);
		child.kill("SIGKILL");
		await child.exited;
		(await acquireStoreOwnership(root))();
	} finally { child.kill(); await child.exited; await reader.cancel(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

test("PGLite uses ownership and releases it after initialization errors", async () => {
	const root = await mkdtemp(join(tmpdir(), "manas-store-owner-"));
	try {
		const store = await openPgliteBrainStore(root);
		try { await expect(openPgliteBrainStore(root)).rejects.toBeInstanceOf(StoreOwnedError); }
		finally { await store.close(); }
		const reopened = await openPgliteBrainStore(root);
		await reopened.exec("UPDATE brain_schema_meta SET value = '999' WHERE key = 'schema_version'");
		await reopened.close();
		await expect(openPgliteBrainStore(root)).rejects.toThrow("newer than supported");
		(await acquireStoreOwnership(root))();
	} finally { await rm(root, { recursive: true, force: true }); }
});
