import { expect, test } from "bun:test";
const liveAcceptance = await Bun.file(new URL(["fixtures", "chatgpt-web-v2-live-sanitized.json"].join(String.fromCharCode(47)), import.meta.url)).json() as Record<string, any>;
import { candidateReader, chatgptReader, bindClaudeOrganization, normalizeChatThreadPage, normalizeReaderResponse, parseRetryAfter, ChatReaderError } from "../src/brain/chat-provider-adapters";
import { evaluateChromePage, listChromePages, type TargetInfo } from "../src/brain/chrome-cdp";

const page = (url = "https://chatgpt.com/"): TargetInfo => ({ targetId: "tab-1", type: "page", url, title: "Chat" });

test("provider account and challenge errors include targeted recovery steps", () => {
	expect(new ChatReaderError("account_unverified", "not verified", false)).toMatchObject({
		code: "account_unverified",
		suggestedFix: "Sign in to the provider in the dedicated Chrome profile and reconnect if needed.",
	});
	expect(new ChatReaderError("challenge", "challenge", false).suggestedFix).toContain("Complete the provider challenge");
});

test("ChatGPT verified adapter validates metadata pagination and marks archived rows", () => {
 const current = normalizeChatThreadPage("chatgpt", { items: [{ id: "c-1", title: "Build notes", create_time: 1_700_000_000, update_time: 1_700_000_100 }], offset: 0, limit: 1, total: 2 }, "0");
 expect(current.items[0]).toMatchObject({ id: "c-1", archived: false, url: "https://chatgpt.com/c/c-1" });
 expect(current.nextCursor).toBe("1");
 const archived = normalizeChatThreadPage("chatgpt", { items: [{ id: "c-old", title: "Old thread" }], offset: 0, limit: 28, total: 1 }, "0", true);
 expect(archived.items[0]?.archived).toBe(true);
 expect(candidateReader("chatgpt")?.liveAcceptanceVerified).toBe(true);
});

test("sanitized live ChatGPT fixture records active, archived, and complete transcript response shapes", () => {
 expect(liveAcceptance).toMatchObject({ provider: "chatgpt", adapterVersion: "chatgpt-web-v2", capture: "sanitized-live-acceptance" });
 expect(liveAcceptance.activeList).toMatchObject({ status: 200, pageSize: 28, hasNextPage: true });
 expect(liveAcceptance.archivedList).toMatchObject({ status: 200, pageSize: 28, hasNextPage: true });
 expect(liveAcceptance.detail).toMatchObject({ status: 200, activeBranchReachedRoot: true, codeFenceObserved: true, markdownObserved: true });
 expect(liveAcceptance.detail.roles).toEqual(expect.arrayContaining(["assistant", "user"]));
});

test("ChatGPT history requests use the page-scoped bearer token without returning it", async () => {
 let expression = "";
 const command = async (method: string, params: Record<string, unknown> = {}) => {
  if (method === "Target.attachToTarget") return { sessionId: "session" };
  expression = String(params.expression);
  return { result: { value: { status: 200, contentType: "application/json", retryAfter: null, finalUrl: "https://chatgpt.com/backend-api/conversations?offset=0", body: { items: Array.from({ length: 28 }, (_, index) => ({ id: `fixture-chat-${index}`, title: "Fixture chat" })), offset: 0, limit: 28, total: 29 } } } };
 };
 const pageResult = await chatgptReader.list(command, page());
 expect(pageResult.items[0]?.id).toBe("fixture-chat-0");
 expect(pageResult.nextCursor).toBe("28");
 expect(pageResult.complete).toBe(false);
 expect(expression).toContain("session.accessToken");
 expect(expression).toContain('headers.Authorization="Bearer "+token');
 expect(expression).toContain("const projected={}");
 expect(expression).not.toContain('projected.mapping');
 expect(expression).not.toContain("return token");
});

test("Claude candidate adapter requires a provider cursor when pagination continues", () => {
 expect(() => normalizeChatThreadPage("claude", { items: [{ uuid: "c-1", name: "Workspace chat" }], has_more: true }, undefined)).toThrow(ChatReaderError);
 const first = normalizeChatThreadPage("claude", { items: [{ uuid: "c-1", name: "Workspace chat" }], has_more: true, next_cursor: "next" });
 expect(first.nextCursor).toBe("next");
 expect(bindClaudeOrganization(first, "org-1").items[0]).toMatchObject({ id: "c-1", organizationId: "org-1", url: "https://claude.ai/chat/c-1" });
 expect(candidateReader("claude")?.liveAcceptanceVerified).toBe(false);
});

test("export-shaped web transcripts preserve the active branch, markdown, code, canonical link and secret redaction", () => {
 const conversation = normalizeReaderResponse("chatgpt", {
  mapping: {
   root: { id: "root", parent: null, message: null },
   user: { id: "user", parent: "root", message: { author: { role: "user" }, content: { content_type: "text", parts: ["Use `" + "sk-" + "proj-12345678901234567890` safely"] }, create_time: 1_700_000_000 } },
   active: { id: "active", parent: "user", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["```ts\\nconst x = 1;\\n```"] }, create_time: 1_700_000_001 } },
   alternate: { id: "alternate", parent: "user", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["alternate answer"] }, create_time: 1_700_000_002 } },
  }, current_node: "active", title: "Release notes", create_time: 1_700_000_000,
 }, { id: "web-123", title: "Release notes", createdAt: "2023-11-14T22:13:20.000Z", archived: false, url: "https://chatgpt.com/c/web-123" });
 expect(conversation.sourceId).toBe("web-123");
 expect(conversation.sourcePath).toBe("https://chatgpt.com/c/web-123");
 expect(conversation.messages.map((message) => message.text).join("\n")).toContain("[REDACTED_API_KEY]");
 expect(conversation.messages.map((message) => message.text).join("\n")).toContain("const x = 1;");
 expect(conversation.messages.map((message) => message.text).join("\n")).not.toContain("alternate answer");
 expect(conversation.redactions).toBeGreaterThan(0);
});

test("ChatGPT account verification falls back to a sanitized browser session projection", async () => {
 const expressions: string[] = [];
 let evaluations = 0;
 const command = async (method: string, params: Record<string, unknown> = {}) => {
  if (method === "Target.attachToTarget") return { sessionId: "session" };
  expressions.push(String(params.expression));
  evaluations++;
  const body = evaluations === 1
   ? { status: 401, contentType: "application/json", retryAfter: null, finalUrl: "https://chatgpt.com/backend-api/me", body: null }
   : { status: 200, contentType: "application/json", retryAfter: null, finalUrl: "https://chatgpt.com/api/auth/session", authenticated: true, email: "Person@example.test" };
  return { result: { value: body } };
 };
 await expect(chatgptReader.verifyAccount(command, page())).resolves.toEqual({ account: "person@example.test", workspaces: [] });
 expect(evaluations).toBe(2);
 expect(expressions[1]).toContain("s.user");
 expect(expressions[1]).toContain("u.email");
 expect(expressions[1]).not.toContain("accessToken");
 expect(expressions[1]).not.toContain("return s");
});

test("ChatGPT account verification reports a missing browser session as authentication required", async () => {
 let evaluations = 0;
 const command = async (method: string) => {
  if (method === "Target.attachToTarget") return { sessionId: "session" };
  evaluations++;
  return { result: { value: evaluations === 1
   ? { status: 401, contentType: "application/json", retryAfter: null, finalUrl: "https://chatgpt.com/backend-api/me", body: null }
   : { status: 200, contentType: "application/json", retryAfter: null, finalUrl: "https://chatgpt.com/api/auth/session", authenticated: false } } };
 };
 await expect(chatgptReader.verifyAccount(command, page())).rejects.toMatchObject({ code: "auth_required" });
});

test("CDP page evaluation refuses provider-origin changes before issuing a browser command", async () => {
 let commands = 0;
 const command = async () => { commands++; return {}; };
 await expect(evaluateChromePage(command, page("https://example.com/"), "1+1", ["https://chatgpt.com"])).rejects.toMatchObject({ code: "provider_origin_mismatch" });
 expect(commands).toBe(0);
});

test("CDP page evaluation only returns the bounded by-value result", async () => {
 const calls: string[] = [];
 const command = async (method: string, params: Record<string, unknown> = {}) => {
  calls.push(method);
  if (method === "Target.attachToTarget") return { sessionId: "session" };
  expect(params.returnByValue).toBe(true);
  return { result: { value: { account: "person@example.test" } } };
 };
 const value = await evaluateChromePage(command, page(), "({account:'person@example.test'})", ["https://chatgpt.com"]);
 expect(value).toEqual({ account: "person@example.test" });
 expect(calls).toEqual(["Target.attachToTarget", "Runtime.evaluate"]);
});

test("provider fetch expression rechecks its origin immediately before sending credentials", async () => {
 let expression = "";
 const command = async (method: string, params: Record<string, unknown> = {}) => {
  if (method === "Target.attachToTarget") return { sessionId: "session" };
  expression = String(params.expression);
  return { result: { value: { status: 200, contentType: "application/json", retryAfter: null, finalUrl: "https://chatgpt.com/backend-api/me", body: { email: "person@example.test" } } } };
 };
 await expect(chatgptReader.verifyAccount(command, page())).resolves.toMatchObject({ account: "person@example.test" });
 expect(expression.indexOf('location.origin!=="https://chatgpt.com"')).toBeGreaterThanOrEqual(0);
 expect(expression.indexOf('location.origin!=="https://chatgpt.com"')).toBeLessThan(expression.indexOf("fetch(new URL"));
});

test("CDP target listing drops malformed and non-page targets", async () => {
 const command = async () => ({ targetInfos: [{ targetId: "one", type: "page", url: "https://chatgpt.com/", title: "Chat" }, { targetId: "two", type: "service_worker", url: "https://chatgpt.com/sw.js", title: "sw" }, { type: "page" }] });
 expect(await listChromePages(command)).toEqual([{ targetId: "one", type: "page", url: "https://chatgpt.com/", title: "Chat" }]);
});


test("provider Retry-After accepts delta seconds and HTTP dates with a one-hour cap", () => {
 const now = Date.parse("2026-10-22T12:00:00.000Z");
 expect(parseRetryAfter("30", now)).toBe(30_000);
 expect(parseRetryAfter("Thu, 22 Oct 2026 12:02:00 GMT", now)).toBe(120_000);
 expect(parseRetryAfter("Thu, 22 Oct 2026 14:00:00 GMT", now)).toBe(3_600_000);
 expect(parseRetryAfter("nonsense", now)).toBeUndefined();
});
