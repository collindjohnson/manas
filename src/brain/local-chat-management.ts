import { discoverClaudeCode } from "../adapters/claude-code";
import { discoverCodex } from "../adapters/codex";
import { discoverCursor } from "../adapters/cursor";
import { discoverPi } from "../adapters/pi";
import type { Provider } from "../model";
import type { OperationContext } from "./operation-registry";
import type { BrainRepository } from "./repository";
import type { BrainStore } from "./store";
import { enqueueJob } from "./jobs";

export const LOCAL_CHAT_PROVIDERS = ["codex", "claude_code", "cursor", "pi"] as const;
export type LocalChatProvider = (typeof LOCAL_CHAT_PROVIDERS)[number];
export type LocalChatRoots = Partial<Record<LocalChatProvider, string>>;

const discoverers: Record<LocalChatProvider, (root?: string) => ReturnType<typeof discoverCodex>> = {
 codex: discoverCodex,
 claude_code: discoverClaudeCode,
 cursor: discoverCursor,
 pi: discoverPi,
};

export async function readLocalCodingChatSessions(provider: LocalChatProvider, roots: LocalChatRoots = {}) {
 return discoverers[provider](roots[provider]);
}

export async function discoverLocalCodingChats(roots: LocalChatRoots = {}, selected?: LocalChatProvider) {
 const providers = selected ? [selected] : [...LOCAL_CHAT_PROVIDERS];
 const results = await Promise.all(providers.map(async (provider) => {
  const result = await discoverers[provider](roots[provider]);
  return {
   provider,
   scanned: result.scanned,
   count: result.conversations.length,
   samples: result.conversations.slice(0, 8).map((conversation) => ({
    id: conversation.sourceId,
    title: conversation.title,
    ...(conversation.updatedAt ? { updatedAt: conversation.updatedAt } : {}),
    ...(conversation.repository ? { repository: conversation.repository } : {}),
   })),
   warnings: result.warnings.length,
   failures: result.failures.map((failure) => ({ message: failure.message })),
  };
 }));
 return { providers: results };
}

function assertLocalOwner(context: OperationContext, brainId: string): void {
 if (context.scope !== "admin" || context.allowedAccessLabels !== undefined || context.tenantId && context.tenantId !== "local" || context.brainId && context.brainId !== brainId) {
  throw Object.assign(new Error("Local coding-session access requires unrestricted owner access."), { code: "owner_access_required", retryable: false, suggestedFix: "Use the authenticated local owner browser." });
 }
}

export async function enqueueLocalCodingChatSync(input: {
 context: OperationContext;
 repository: BrainRepository;
 store?: BrainStore;
 provider: LocalChatProvider;
 idempotencyKey: string;
}) {
 const brainId = (await input.repository.getIdentity()).brainId;
 assertLocalOwner(input.context, brainId);
 if (!input.store) throw new Error("Local coding-session imports require the service operational store.");
 return enqueueJob(input.store, {
  type: "local-chat-sync",
  tenantId: "local",
  priority: 80,
  maxAttempts: 5,
  payload: { brainId, provider: input.provider },
  idempotencyKey: `local-chat:${input.provider}:${input.idempotencyKey}`,
 });
}

export async function discoverLocalCodingChatsForOwner(input: {
 context: OperationContext;
 repository: BrainRepository;
 roots?: LocalChatRoots;
 provider?: LocalChatProvider;
}) {
 const brainId = (await input.repository.getIdentity()).brainId;
 assertLocalOwner(input.context, brainId);
 return discoverLocalCodingChats(input.roots, input.provider);
}

export function isLocalChatProvider(value: unknown): value is LocalChatProvider {
 return typeof value === "string" && (LOCAL_CHAT_PROVIDERS as readonly string[]).includes(value);
}

export function providerLabel(provider: LocalChatProvider | Provider): string {
 return ({ codex: "Codex", claude_code: "Claude Code", cursor: "Cursor", pi: "Pi" } as Partial<Record<Provider, string>>)[provider] ?? provider;
}
