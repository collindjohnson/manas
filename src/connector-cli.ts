import { CHAT_PROVIDERS } from "./brain/chat-provider-adapters";

export const CHAT_CONNECTOR_PROVIDERS = CHAT_PROVIDERS;
export type ChatConnectorProvider = (typeof CHAT_CONNECTOR_PROVIDERS)[number];

export function selectChatSyncAllProviders(status: unknown): { providers: ChatConnectorProvider[]; skippedProviders: Array<{ provider: ChatConnectorProvider; reason: "not_connected" | "disconnected" }> } {
	if (!status || typeof status !== "object" || Array.isArray(status) || !Array.isArray((status as Record<string, unknown>).connections)) throw new Error("connector status response is invalid");
	const connections = (status as { connections: unknown[] }).connections;
	const active = new Set<ChatConnectorProvider>();
	const disconnected = new Set<ChatConnectorProvider>();
	for (const item of connections) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("connector status contains an invalid connection");
		const row = item as Record<string, unknown>;
		if (!(CHAT_CONNECTOR_PROVIDERS as readonly unknown[]).includes(row.provider) || typeof row.health !== "string") throw new Error("connector status contains an invalid provider connection");
		const provider = row.provider as ChatConnectorProvider;
		if (row.health === "disconnected") disconnected.add(provider);
		else active.add(provider);
	}
	const providers = CHAT_CONNECTOR_PROVIDERS.filter((provider) => active.has(provider));
	const skippedProviders = CHAT_CONNECTOR_PROVIDERS.filter((provider) => !active.has(provider)).map((provider) => ({ provider, reason: disconnected.has(provider) ? "disconnected" as const : "not_connected" as const }));
	return { providers, skippedProviders };
}
