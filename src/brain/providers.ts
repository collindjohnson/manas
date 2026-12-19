import { createHash } from "node:crypto";
import type { EmbeddingInputType } from "@manas/model";

export interface EmbeddingModel {
	id: string;
	dimensions: number;
	fingerprint?: string;
}

export interface EmbeddingProvider {
	model: EmbeddingModel;
	embed(texts: string[], inputType?: EmbeddingInputType): Promise<number[][]>;
}

export interface RerankerProvider {
	id: string;
	rerank(query: string, documents: Array<{ id: string; text: string }>): Promise<Array<{ id: string; score: number }>>;
}

export interface GenerationProvider {
	id: string;
	fingerprint?: string;
	generate(prompt: string, options?: { format: "json" }): Promise<string>;
}

export interface TranscriptionProvider {
	id: string;
	transcribe(audio: Uint8Array, mimeType?: string): Promise<string>;
}

export interface StructuredExtractionProvider {
	id: string;
	extract(input: string, schema: unknown): Promise<unknown>;
}

export type ModelKind = "embedding" | "reranking" | "generation" | "transcription" | "extraction";
export interface ModelDescriptor {
	kind: ModelKind;
	provider: string;
	model: string;
	revision?: string;
	dimensions?: number;
	normalized?: boolean;
	templateVersion?: string;
	privacy: "local" | "hosted";
}

export type LocalProviderProtocol = "ollama" | "llama.cpp" | "openai-compatible";
export interface ProviderModelDiscovery {
	protocol: LocalProviderProtocol;
	models: string[];
	supported: boolean;
	error?: string;
}

export interface ProviderDiagnostic {
	endpoint: string;
	protocol: LocalProviderProtocol;
	privacy: "local" | "hosted";
	reachable: boolean | null;
	inconclusive?: boolean;
	status?: number;
	latencyMs?: number;
	error?: string;
}

export interface ProviderRequestOptions {
	timeoutMs?: number;
	fetcher?: typeof fetch;
}

const DEFAULT_PROVIDER_TIMEOUT_MS = 30_000;

function requestOptions(options: ProviderRequestOptions | undefined): Required<ProviderRequestOptions> {
	const timeoutMs = options?.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new Error("invalid provider request timeout");
	return { timeoutMs, fetcher: options?.fetcher ?? fetch };
}

async function providerRequest(
 fetcher: typeof fetch,
 input: RequestInfo | URL,
 init: RequestInit,
 timeoutMs: number,
 kind: string,
): Promise<Response> {
 const controller = new AbortController();
 let timer: ReturnType<typeof setTimeout> | undefined;
 let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
 const maximumBytes = 16 * 1024 * 1024;
 const timeout = new Promise<never>((_resolve, reject) => {
  timer = setTimeout(() => {
   controller.abort();
   void reader?.cancel().catch(() => {});
   reject(new Error(`${kind} provider request timed out`));
  }, timeoutMs);
 });
 const request = async () => {
  const response = await fetcher(input, { ...init, redirect: "error", signal: controller.signal });
  if (!response.body) return response;
  reader = response.body.getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
   const chunk = await reader.read();
   if (chunk.done) break;
   bytes += chunk.value.byteLength;
   if (bytes > maximumBytes) throw new Error(`${kind} provider response exceeded 16 MiB`);
   chunks.push(chunk.value);
  }
  // These providers consume JSON, not streaming completions. Keep the deadline
  // active through the complete body, then give callers an independently readable response.
  return new Response(bytes ? Buffer.concat(chunks, bytes) : null, { status: response.status, statusText: response.statusText, headers: response.headers });
 };
 try { return await Promise.race([request(), timeout]); }
 catch (error) { controller.abort(); void reader?.cancel().catch(() => {}); throw error; }
 finally {
  if (timer) clearTimeout(timer);
  try { reader?.releaseLock(); } catch { /* A cancelled read may still be settling. */ }
 }
}

export function modelFingerprint(descriptor: ModelDescriptor): string {
	if (!descriptor.provider.trim() || !descriptor.model.trim()) throw new Error("invalid model descriptor");
	if (descriptor.dimensions !== undefined && (!Number.isInteger(descriptor.dimensions) || descriptor.dimensions < 1)) throw new Error("invalid model dimensions");
	return createHash("sha256").update(JSON.stringify({ kind: descriptor.kind, provider: descriptor.provider, model: descriptor.model, revision: descriptor.revision ?? "", dimensions: descriptor.dimensions ?? null, normalized: descriptor.normalized ?? true, templateVersion: descriptor.templateVersion ?? "1", privacy: descriptor.privacy })).digest("hex");
}

// Version the retrieval template separately from the model's vector width.
export function embeddingTemplateVersion(model: string): string | undefined {
	if (model === "Qwen3-Embedding-8B") return "qwen3-retrieval-1536-v1";
	return model.split(":")[0] === "embeddinggemma-2" ? "embeddinggemma-retrieval-v1" : undefined;
}

function assertModelEndpoint(endpoint: string, privacy: "local" | "hosted", kind: string): void {
	let url: URL;
	try { url = new URL(endpoint); } catch { throw new Error(`invalid ${kind} endpoint`); }
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`invalid ${kind} endpoint protocol`);
	if (url.username || url.password) throw new Error(`${kind} endpoint must not contain credentials`);
	const localHost = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
	if (privacy === "local" && !localHost) throw new Error(`local ${kind} mode requires a loopback endpoint; explicitly configure hosted mode to send text remotely`);
}

function providerProtocol(url: URL): LocalProviderProtocol {
	if (url.pathname.startsWith("/api/")) return "ollama";
	if (url.pathname === "/health" || url.pathname.startsWith("/completion")) return "llama.cpp";
	return "openai-compatible";
}

export async function discoverProviderModels(options: { endpoint: string; privacy?: "local" | "hosted"; apiKey?: string; timeoutMs?: number; fetcher?: typeof fetch }): Promise<ProviderModelDiscovery> {
	let url: URL;
	try { url = new URL(options.endpoint); } catch { throw new Error("invalid provider endpoint"); }
	const privacy = options.privacy ?? "local";
	assertModelEndpoint(options.endpoint, privacy, "provider");
	const timeoutMs = options.timeoutMs ?? 5_000;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error("invalid model discovery timeout");
	const protocol = providerProtocol(url);
	if (protocol === "llama.cpp") return { protocol, models: [], supported: false, error: "This provider does not list model names. Enter the model name provided by its administrator." };
	const discovery = new URL(options.endpoint);
	if (protocol === "ollama") {
		const parts = discovery.pathname.split(String.fromCharCode(47)).filter(Boolean);
		if (parts[0] !== "api" || !["tags", "version"].includes(parts[1] ?? "")) discovery.pathname = String.fromCharCode(47) + "api" + String.fromCharCode(47) + "tags";
		discovery.search = "";
	} else if (!discovery.pathname.endsWith("models")) {
		const parts = discovery.pathname.split(String.fromCharCode(47)).filter(Boolean);
		const version = parts.findIndex((part) => part.startsWith("v") && Number.isInteger(Number(part.slice(1))));
		discovery.pathname = version >= 0 ? String.fromCharCode(47) + parts.slice(0, version + 1).join(String.fromCharCode(47)) + String.fromCharCode(47) + "models" : String.fromCharCode(47) + "models";
		discovery.search = "";
	}
	try {
		const response = await providerRequest(options.fetcher ?? fetch, discovery, { method: "GET", headers: options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {} }, timeoutMs, "model discovery");
		if ([404, 405, 501].includes(response.status)) return { protocol, models: [], supported: false, error: "This provider does not support model discovery. Enter a model name manually." };
		if (!response.ok) return { protocol, models: [], supported: true, error: `Provider returned HTTP ${response.status}. Check its connection and access settings.` };
		const payload = await response.json() as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown; model?: unknown }> };
		const values = protocol === "ollama" ? payload.models?.map((item) => item.name ?? item.model) : payload.data?.map((item) => item.id);
		if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) return { protocol, models: [], supported: true, error: "Provider returned an unexpected model list. Enter a model name manually." };
		return { protocol, models: [...new Set(values.filter((value): value is string => typeof value === "string" && value.trim().length > 0))].sort(), supported: true };
	} catch {
		return { protocol, models: [], supported: true, error: "Could not reach the model list. Check the endpoint and try again." };
	}
}

export async function diagnoseProvider(options: { endpoint: string; privacy?: "local" | "hosted"; timeoutMs?: number; fetcher?: typeof fetch }): Promise<ProviderDiagnostic> {
	let url: URL;
	try { url = new URL(options.endpoint); } catch { throw new Error("invalid provider endpoint"); }
	const privacy = options.privacy ?? "local";
	assertModelEndpoint(options.endpoint, privacy, "provider");
	const timeoutMs = options.timeoutMs ?? 3_000;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error("invalid provider diagnostic timeout");
	const protocol = providerProtocol(url);
	const discovery = new URL(url);
	if (protocol === "ollama" && !/^\/api\/(tags|version)$/.test(discovery.pathname)) discovery.pathname = "/api/tags";
	else if (protocol === "llama.cpp" && discovery.pathname !== "/health") discovery.pathname = "/health";
	else if (protocol === "openai-compatible" && !/\/models\/?$/.test(discovery.pathname)) {
		const version = discovery.pathname.match(/^(.*\/v\d+)\//)?.[1];
		discovery.pathname = version ? `${version}/models` : "/models";
		discovery.search = "";
	}
	const fetcher = options.fetcher ?? fetch;
	const started = Date.now();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetcher(discovery, { method: "GET", redirect: "error", signal: controller.signal });
		if ([401, 403, 404, 405, 501].includes(response.status)) return { endpoint: options.endpoint, protocol, privacy, reachable: null, inconclusive: true, status: response.status, latencyMs: Date.now() - started, error: "provider does not expose an unauthenticated model-discovery check" };
		return { endpoint: options.endpoint, protocol, privacy, reachable: response.ok, status: response.status, latencyMs: Date.now() - started, ...(response.ok ? {} : { error: `provider returned HTTP ${response.status}` }) };
	} catch (error) {
		return { endpoint: options.endpoint, protocol, privacy, reachable: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message.slice(0, 200) : "provider request failed" };
	} finally {
		clearTimeout(timeout);
		controller.abort();
	}
}

// Cache only model outputs, never search results or source text. Each provider
// instance owns its cache, so changing models or endpoints starts cold.
class InferenceCache<T> {
	private entries = new Map<string, { expires: number; value: T }>();
	get(key: string) {
		const entry = this.entries.get(key);
		if (!entry || entry.expires <= Date.now()) return;
		return structuredClone(entry.value);
	}
	set(key: string, value: T) {
		if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
		this.entries.set(key, { expires: Date.now() + 300_000, value: structuredClone(value) });
	}
}

export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
	private readonly queryCache = new InferenceCache<number[][]>();
	private readonly request: Required<ProviderRequestOptions>;
	constructor(readonly model: EmbeddingModel, private readonly endpoint: string, private readonly apiKey?: string, privacy: "local" | "hosted" = "local", options?: ProviderRequestOptions) {
		assertModelEndpoint(endpoint, privacy, "embedding");
		this.request = requestOptions(options);
		const templateVersion = embeddingTemplateVersion(model.id);
		if (templateVersion && !model.fingerprint) this.model = { ...model, fingerprint: modelFingerprint({ kind: "embedding", provider: "openai-compatible", model: model.id, dimensions: model.dimensions, templateVersion, privacy }) };
	}

	async embed(texts: string[], inputType: EmbeddingInputType = "document"): Promise<number[][]> {
		if (!texts.length) return [];
		const template = embeddingTemplateVersion(this.model.id);
		const key = template === "qwen3-retrieval-1536-v1" && inputType === "query" && texts.length === 1
			? createHash("sha256").update(texts[0]!).digest("hex") : undefined;
		const cached = key && this.queryCache.get(key);
		if (cached) return cached;
		const input = template === "qwen3-retrieval-1536-v1"
			? inputType === "query" ? texts.map(text => `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ${text}`) : texts
			: template
			? texts.map((text) => `${inputType === "query" ? "task: search result | query: " : "title: none | text: "}${text}`)
			: texts;
		const response = await providerRequest(this.request.fetcher, this.endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
			body: JSON.stringify({ model: this.model.id, input }),
		}, this.request.timeoutMs, "embedding");
		if (!response.ok) throw new Error("embedding provider request failed");
		const payload = await response.json() as { data?: Array<{ embedding?: unknown }> };
		if (!Array.isArray(payload.data) || payload.data.length !== texts.length) throw new Error("embedding provider returned an invalid response");
		const vectors = payload.data.map((item) => {
			if (!Array.isArray(item.embedding) || item.embedding.length !== this.model.dimensions || item.embedding.some((value) => typeof value !== "number" || !Number.isFinite(value))) throw new Error("embedding provider returned an invalid vector");
			return item.embedding as number[];
		});
		if (key) this.queryCache.set(key, vectors);
		return vectors;
	}
}

export class OpenAiCompatibleRerankerProvider implements RerankerProvider {
	private readonly scoreCache = new InferenceCache<Array<{ id: string; score: number }>>();
	readonly fingerprint: string;
	private readonly request: Required<ProviderRequestOptions>;
	constructor(readonly id: string, private readonly endpoint: string, private readonly apiKey?: string, privacy: "local" | "hosted" = "local", descriptor: Omit<Partial<ModelDescriptor>, "kind" | "model" | "privacy"> = {}, options?: ProviderRequestOptions) {
		if (!id.trim()) throw new Error("invalid reranker model");
		assertModelEndpoint(endpoint, privacy, "reranker");
		this.request = requestOptions(options);
		this.fingerprint = modelFingerprint({ kind: "reranking", provider: descriptor.provider ?? "openai-compatible", model: id, revision: descriptor.revision, dimensions: descriptor.dimensions, normalized: descriptor.normalized, templateVersion: descriptor.templateVersion, privacy });
	}

	async rerank(query: string, documents: Array<{ id: string; text: string }>): Promise<Array<{ id: string; score: number }>> {
		if (!query.trim() || !documents.length || documents.length > 128 || documents.some((document) => !document.id || !document.text)) throw new Error("invalid reranker input");
		const key = this.id === "Qwen3-Reranker-8B"
			? createHash("sha256").update(JSON.stringify([query, documents.map(d => [d.id, d.text])])).digest("hex") : undefined;
		const cached = key && this.scoreCache.get(key);
		if (cached) return cached;
		const response = await providerRequest(this.request.fetcher, this.endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
			body: JSON.stringify({ model: this.id, query, documents: documents.map((document) => document.text) }),
		}, this.request.timeoutMs, "reranker");
		if (!response.ok) throw new Error("reranker provider request failed");
		const payload = await response.json() as { results?: Array<{ index?: unknown; relevance_score?: unknown }>; data?: Array<{ index?: unknown; score?: unknown }> };
		const values = payload.results?.map((item) => ({ index: item.index, score: item.relevance_score })) ?? payload.data?.map((item) => ({ index: item.index, score: item.score }));
		if (!values || values.length !== documents.length) throw new Error("reranker provider returned an invalid response");
		const seen = new Set<number>();
		const scores = values.map((item) => {
			if (typeof item.index !== "number" || !Number.isInteger(item.index) || item.index < 0 || item.index >= documents.length || seen.has(item.index) || typeof item.score !== "number" || !Number.isFinite(item.score)) throw new Error("reranker provider returned an invalid response");
			seen.add(item.index);
			return { id: documents[item.index]!.id, score: item.score };
		});
		if (key) this.scoreCache.set(key, scores);
		return scores;
	}
}

export class OpenAiCompatibleGenerationProvider implements GenerationProvider {
	readonly fingerprint: string;
	private readonly request: Required<ProviderRequestOptions>;
	constructor(readonly id: string, private readonly endpoint: string, private readonly apiKey?: string, privacy: "local" | "hosted" = "local", descriptor: Omit<Partial<ModelDescriptor>, "kind" | "model" | "privacy"> = {}, options?: ProviderRequestOptions) {
		if (!id.trim()) throw new Error("invalid generation model");
		assertModelEndpoint(endpoint, privacy, "generation");
		this.request = requestOptions(options);
		this.fingerprint = modelFingerprint({ kind: "generation", provider: descriptor.provider ?? "openai-compatible", model: id, revision: descriptor.revision, dimensions: descriptor.dimensions, normalized: descriptor.normalized, templateVersion: descriptor.templateVersion, privacy });
	}

	async generate(prompt: string, options?: { format: "json" }): Promise<string> {
		if (!prompt.trim() || prompt.length > 100_000) throw new Error("invalid generation prompt");
		const response = await providerRequest(this.request.fetcher, this.endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
			body: JSON.stringify({ model: this.id, messages: [{ role: "user", content: prompt }], temperature: 0, ...(options?.format === "json" ? { response_format: { type: "json_object" } } : {}) }),
		}, this.request.timeoutMs, "generation");
		if (!response.ok) throw new Error("generation provider request failed");
		const payload = await response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
		const content = payload.choices?.[0]?.message?.content;
		if (typeof content !== "string") throw new Error("generation provider returned an invalid response");
		return content;
	}
}

function assertExtractionSchema(schema: unknown): asserts schema is Record<string, unknown> {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new Error("structured extraction requires a JSON schema");
}

export class OpenAiCompatibleTranscriptionProvider implements TranscriptionProvider {
	readonly fingerprint: string;
	private readonly request: Required<ProviderRequestOptions>;
	constructor(readonly id: string, private readonly endpoint: string, private readonly apiKey?: string, privacy: "local" | "hosted" = "local", descriptor: Omit<Partial<ModelDescriptor>, "kind" | "model" | "privacy"> = {}, options?: ProviderRequestOptions) {
		if (!id.trim()) throw new Error("invalid transcription model");
		assertModelEndpoint(endpoint, privacy, "transcription");
		this.request = requestOptions(options);
		this.fingerprint = modelFingerprint({ kind: "transcription", provider: descriptor.provider ?? "openai-compatible", model: id, revision: descriptor.revision, dimensions: descriptor.dimensions, normalized: descriptor.normalized, templateVersion: descriptor.templateVersion, privacy });
	}

	async transcribe(audio: Uint8Array, mimeType = "application/octet-stream"): Promise<string> {
		if (!(audio instanceof Uint8Array) || audio.length === 0 || audio.length > 25 * 1024 * 1024) throw new Error("invalid transcription input");
		if (!mimeType.trim() || mimeType.includes("\n") || mimeType.includes("\r")) throw new Error("invalid transcription MIME type");
		const form = new FormData();
		form.set("model", this.id);
		const audioBytes = new Uint8Array(audio.byteLength);
		audioBytes.set(audio);
		form.set("file", new Blob([audioBytes.buffer], { type: mimeType }), "audio");
		const response = await providerRequest(this.request.fetcher, this.endpoint, { method: "POST", headers: this.apiKey ? { authorization: "Bearer ".concat(this.apiKey) } : undefined, body: form }, this.request.timeoutMs, "transcription");
		if (!response.ok) throw new Error("transcription provider request failed");
		const payload = await response.json() as { text?: unknown; output?: unknown };
		const text = typeof payload.text === "string" ? payload.text : payload.output;
		if (typeof text !== "string" || !text.trim()) throw new Error("transcription provider returned an invalid response");
		return text;
	}
}

export class OpenAiCompatibleStructuredExtractionProvider implements StructuredExtractionProvider {
	readonly fingerprint: string;
	private readonly request: Required<ProviderRequestOptions>;
	constructor(readonly id: string, private readonly endpoint: string, private readonly apiKey?: string, privacy: "local" | "hosted" = "local", descriptor: Omit<Partial<ModelDescriptor>, "kind" | "model" | "privacy"> = {}, options?: ProviderRequestOptions) {
		if (!id.trim()) throw new Error("invalid extraction model");
		assertModelEndpoint(endpoint, privacy, "extraction");
		this.request = requestOptions(options);
		this.fingerprint = modelFingerprint({ kind: "extraction", provider: descriptor.provider ?? "openai-compatible", model: id, revision: descriptor.revision, dimensions: descriptor.dimensions, normalized: descriptor.normalized, templateVersion: descriptor.templateVersion, privacy });
	}

	async extract(input: string, schema: unknown): Promise<unknown> {
		if (!input.trim() || input.length > 100_000) throw new Error("invalid structured extraction input");
		assertExtractionSchema(schema);
		const response = await providerRequest(this.request.fetcher, this.endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", ...(this.apiKey ? { authorization: "Bearer ".concat(this.apiKey) } : {}) },
			body: JSON.stringify({ model: this.id, messages: [{ role: "user", content: input }], response_format: { type: "json_schema", json_schema: { name: "extraction", schema } }, temperature: 0 }),
		}, this.request.timeoutMs, "structured extraction");
		if (!response.ok) throw new Error("structured extraction provider request failed");
		const payload = await response.json() as { output?: unknown; result?: unknown; choices?: Array<{ message?: { content?: unknown } }> };
		let value: unknown = payload.output ?? payload.result ?? payload.choices?.[0]?.message?.content;
		if (typeof value === "string") {
			try { value = JSON.parse(value); } catch { throw new Error("structured extraction provider returned malformed JSON"); }
		}
		if (value === undefined || value === null || typeof value !== "object") throw new Error("structured extraction provider returned an invalid response");
		return value;
	}
}
