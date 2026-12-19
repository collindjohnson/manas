import { expect, test } from "bun:test";
import { selectChatSyncAllProviders } from "../src/connector-cli";

test("sync all selects configured connections and reports unconfigured providers as skipped", () => {
	expect(selectChatSyncAllProviders({ connections: [] })).toEqual({
		providers: [],
		skippedProviders: [
			{ provider: "chatgpt", reason: "not_connected" },
			{ provider: "claude", reason: "not_connected" },
			{ provider: "grok", reason: "not_connected" },
			{ provider: "cursor", reason: "not_connected" },
		],
	});
});

test("sync all includes reconnect-needed connections and excludes explicitly disconnected providers", () => {
	expect(selectChatSyncAllProviders({ connections: [
		{ provider: "chatgpt", health: "auth_required" },
		{ provider: "claude", health: "disconnected" },
		{ provider: "grok", health: "connected" },
	] })).toEqual({
		providers: ["chatgpt", "grok"],
		skippedProviders: [
			{ provider: "claude", reason: "disconnected" },
			{ provider: "cursor", reason: "not_connected" },
		],
	});
});

test("sync all rejects malformed canonical status responses", () => {
	expect(() => selectChatSyncAllProviders({})).toThrow("connector status response is invalid");
	expect(() => selectChatSyncAllProviders({ connections: [{ provider: "grok", health: 5 }] })).toThrow("invalid provider connection");
});
