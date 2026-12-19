import { describe, expect, test } from "bun:test";

const modulePath = ["..", "src", "brain", "providers"].join(String.fromCharCode(47));
	const { diagnoseProvider, discoverProviderModels, OpenAiCompatibleEmbeddingProvider, OpenAiCompatibleGenerationProvider, OpenAiCompatibleRerankerProvider, OpenAiCompatibleStructuredExtractionProvider, OpenAiCompatibleTranscriptionProvider, modelFingerprint } = await import(modulePath);

describe("OpenAI-compatible embedding provider", () => {
	test("validates response cardinality and pinned vector dimensions", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 })) as unknown as typeof fetch;
		try {
			const provider = new OpenAiCompatibleEmbeddingProvider({ id: "local", dimensions: 2 }, "http://127.0.0.1/embeddings");
			expect(await provider.embed(["hello"])).toEqual([[0.1, 0.2]]);
		} finally { globalThis.fetch = original; }
	});

	test("uses distinct EmbeddingGemma-2 retrieval prompts and fingerprints", async () => {
		const inputs: string[][] = [];
		const fetcher = (async (_input, init) => {
			const body = JSON.parse(String(init?.body));
			inputs.push(body.input);
			return Response.json({ data: body.input.map(() => ({ embedding: [1, 0] })) });
		}) as typeof fetch;
		const provider = new OpenAiCompatibleEmbeddingProvider({ id: "embeddinggemma-2:latest", dimensions: 2 }, "http://127.0.0.1/embeddings", undefined, "local", { fetcher });
		await provider.embed(["a document"]);
		await provider.embed(["a question"], "query");
		expect(inputs).toEqual([["title: none | text: a document"], ["task: search result | query: a question"]]);
		const descriptor = { kind: "embedding" as const, provider: "openai-compatible", model: "embeddinggemma-2:latest", dimensions: 2, privacy: "local" as const };
		expect(provider.model.fingerprint).toBe(modelFingerprint({ ...descriptor, templateVersion: "embeddinggemma-retrieval-v1" }));
		expect(provider.model.fingerprint).not.toBe(modelFingerprint(descriptor));
		const generic = new OpenAiCompatibleEmbeddingProvider({ id: "other-model", dimensions: 2 }, "http://127.0.0.1/embeddings", undefined, "local", { fetcher });
		await generic.embed(["unchanged"], "query");
		expect(inputs.at(-1)).toEqual(["unchanged"]);
	});

	test("keeps streaming provider response bodies readable after headers arrive", async () => {
		const encoder = new TextEncoder();
		const fetcher = (async (_input, init) => new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				const timer = setTimeout(() => {
					controller.enqueue(encoder.encode(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] })));
					controller.close();
				}, 10);
				init?.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					controller.error(new DOMException("The operation was aborted.", "AbortError"));
				}, { once: true });
			},
		}), { headers: { "content-type": "application/json" } })) as typeof fetch;
		const provider = new OpenAiCompatibleEmbeddingProvider({ id: "streaming", dimensions: 2 }, "http://127.0.0.1/embeddings", undefined, "local", { fetcher });
		expect(await provider.embed(["hello"])).toEqual([[0.1, 0.2]]);
	});

	test("rejects remote endpoints unless hosted mode is explicit", () => {
		expect(() => new OpenAiCompatibleEmbeddingProvider({ id: "local", dimensions: 2 }, "https://example.invalid/embeddings")).toThrow("explicitly configure hosted mode");
		expect(() => new OpenAiCompatibleEmbeddingProvider({ id: "local", dimensions: 2 }, "file:///tmp/embeddings")).toThrow("endpoint protocol");
		expect(() => new OpenAiCompatibleEmbeddingProvider({ id: "local", dimensions: 2 }, "http://user:pass@127.0.0.1/embeddings")).toThrow("credentials");
		expect(() => new OpenAiCompatibleEmbeddingProvider({ id: "hosted", dimensions: 2 }, "https://example.invalid/embeddings", undefined, "hosted")).not.toThrow();
	});

	test("uses a loopback OpenAI-compatible reranker and validates one score per input", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({ results: [{ index: 1, relevance_score: 0.8 }, { index: 0, relevance_score: 0.2 }] }), { status: 200 })) as unknown as typeof fetch;
		try {
			const provider = new OpenAiCompatibleRerankerProvider("local-reranker", "http://127.0.0.1/rerank");
			expect(await provider.rerank("query", [{ id: "a", text: "first" }, { id: "b", text: "second" }])).toEqual([{ id: "b", score: 0.8 }, { id: "a", score: 0.2 }]);
		} finally { globalThis.fetch = original; }
		expect(() => new OpenAiCompatibleRerankerProvider("local-reranker", "https://example.invalid/rerank")).toThrow("explicitly configure hosted mode");
	});

	test("uses an explicit loopback generation provider without a hosted fallback", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async (_input, init) => {
			expect(JSON.parse(String(init?.body))).toMatchObject({ model: "local-generator", temperature: 0 });
			return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
		}) as typeof fetch;
		try {
			const provider = new OpenAiCompatibleGenerationProvider("local-generator", "http://127.0.0.1/generate");
			expect(await provider.generate("return JSON")).toBe("{}");
		} finally { globalThis.fetch = original; }
		expect(() => new OpenAiCompatibleGenerationProvider("local-generator", "https://example.invalid/generate")).toThrow("explicitly configure hosted mode");
	});

 test("structured generation requests JSON mode without changing ordinary text requests", async () => {
  const requests: Record<string, unknown>[] = [];
  const provider = new OpenAiCompatibleGenerationProvider("local-json", "http://127.0.0.1/generate", undefined, "local", {}, { fetcher: async (_input: unknown, init?: RequestInit) => {
   requests.push(JSON.parse(String(init?.body)));
   return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
  } });
  await provider.generate("Return JSON", { format: "json" });
  await provider.generate("Return text");
  expect(requests[0]).toMatchObject({ response_format: { type: "json_object" } });
  expect(requests[1]).not.toHaveProperty("response_format");
 });

	test("fingerprints non-embedding local models by complete execution semantics", () => {
		const base = { kind: "generation" as const, provider: "openai-compatible", model: "local", privacy: "local" as const };
		expect(modelFingerprint(base)).not.toBe(modelFingerprint({ ...base, revision: "next" }));
		expect(modelFingerprint(base)).not.toBe(modelFingerprint({ ...base, templateVersion: "2" }));
		expect(modelFingerprint(base)).not.toBe(modelFingerprint({ ...base, privacy: "hosted" }));
		const local = new OpenAiCompatibleGenerationProvider("local", "http://127.0.0.1/generate", undefined, "local", { revision: "1" });
		expect(local.fingerprint).toBe(modelFingerprint({ ...base, revision: "1" }));
	});

	test("supports loopback transcription and structured extraction without hosted fallback", async () => {
		const original = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = (async (_input, init) => {
			calls += 1;
			if (init?.body instanceof FormData) {
				expect(init.body.get("model")).toBe("local-transcriber");
				expect(init.body.get("file")).toBeInstanceOf(File);
				return new Response(JSON.stringify({ text: "spoken note" }));
			}
			expect(JSON.parse(String(init?.body))).toMatchObject({ model: "local-extractor", response_format: { type: "json_schema" } });
			return new Response(JSON.stringify({ choices: [{ message: { content: "{\"topic\":\"brain\"}" } }] }));
		}) as typeof fetch;
		try {
			const transcription = new OpenAiCompatibleTranscriptionProvider("local-transcriber", "http://127.0.0.1/transcribe");
			const extraction = new OpenAiCompatibleStructuredExtractionProvider("local-extractor", "http://127.0.0.1/extract");
			await expect(transcription.transcribe(new Uint8Array([1, 2]), "audio/wav")).resolves.toBe("spoken note");
			await expect(extraction.extract("note", { type: "object" })).resolves.toEqual({ topic: "brain" });
			expect(calls).toBe(2);
			expect(() => new OpenAiCompatibleTranscriptionProvider("remote", "https://example.invalid/transcribe")).toThrow("explicitly configure hosted mode");
			await expect(extraction.extract("note", null)).rejects.toThrow("JSON schema");
		} finally { globalThis.fetch = original; }
	});

	test("rejects partial transcription and malformed extraction responses", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [] }))) as unknown as typeof fetch;
		try {
			const transcription = new OpenAiCompatibleTranscriptionProvider("local-transcriber", "http://127.0.0.1/transcribe");
			await expect(transcription.transcribe(new Uint8Array([1]))).rejects.toThrow("invalid response");
			const extraction = new OpenAiCompatibleStructuredExtractionProvider("local-extractor", "http://127.0.0.1/extract");
			await expect(extraction.extract("note", { type: "object" })).rejects.toThrow("invalid response");
		} finally { globalThis.fetch = original; }
	});

	test("POST-only generation endpoints are not declared unavailable when discovery is unsupported", async () => {
		const requests: Array<{ method: string; url: string }> = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input), method = init?.method ?? "GET";
			requests.push({ method, url });
			if (method === "GET" && url.endsWith("/v1/models")) return new Response("method not supported", { status: 405 });
			if (method === "POST" && url.endsWith("/v1/chat/completions")) return Response.json({ choices: [{ message: { content: "OK" } }] });
			return new Response("unexpected request", { status: 404 });
		}) as typeof fetch;
		const endpoint = "http://127.0.0.1:11434/v1/chat/completions";
		const discovery = await diagnoseProvider({ endpoint, fetcher });
		expect(discovery).toMatchObject({ reachable: null, inconclusive: true, status: 405 });
		const model = new OpenAiCompatibleGenerationProvider("fixture", endpoint, undefined, "local", {}, { fetcher });
		expect(await model.generate("Reply with exactly OK.")).toBe("OK");
		expect(requests).toEqual([
			{ method: "GET", url: "http://127.0.0.1:11434/v1/models" },
			{ method: "POST", url: endpoint },
		]);
	});

	test("diagnoses local provider protocols without falling back to hosted endpoints", async () => {
		const diagnostic = await diagnoseProvider({ endpoint: "http://127.0.0.1:11434/api/tags", fetcher: async () => new Response("ok", { status: 200 }) });
		expect(diagnostic).toMatchObject({ protocol: "ollama", privacy: "local", reachable: true, status: 200 });
		const failed = await diagnoseProvider({ endpoint: "http://127.0.0.1:8080/health", fetcher: async () => { throw new Error("offline"); } });
		expect(failed).toMatchObject({ protocol: "llama.cpp", reachable: false, error: "offline" });
		await expect(diagnoseProvider({ endpoint: "https://example.invalid/v1/models" })).rejects.toThrow("loopback");
	});

	test("discovers OpenAI-compatible and Ollama models without exposing response metadata", async () => {
		const requests: Array<{ method: string; url: string; authorization?: string }> = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push({ method: init?.method ?? "GET", url: String(input), authorization: new Headers(init?.headers).get("authorization") ?? undefined });
			if (String(input).includes("127.0.0.1")) return Response.json({ data: [{ id: "answer-small" }, { id: "answer-large" }] });
			return Response.json({ models: [{ name: "search:latest" }] });
		}) as typeof fetch;
		const compatible = await discoverProviderModels({ endpoint: "http://127.0.0.1:11434/v1/chat/completions", apiKey: "private-model-key", fetcher });
		const ollama = await discoverProviderModels({ endpoint: "http://localhost:11434/api/embed", fetcher });
		expect(compatible).toMatchObject({ protocol: "openai-compatible", models: ["answer-large", "answer-small"], supported: true });
		expect(ollama).toMatchObject({ protocol: "ollama", models: ["search:latest"], supported: true });
		expect(requests.map(({ method, authorization }) => ({ method, authorization }))).toEqual([
			{ method: "GET", authorization: "Bearer private-model-key" },
			{ method: "GET", authorization: undefined },
		]);
		expect(new URL(requests[0]!.url).pathname.endsWith("models")).toBe(true);
		expect(new URL(requests[1]!.url).pathname.endsWith("tags")).toBe(true);
		expect(JSON.stringify([compatible, ollama])).not.toContain("private-model-key");
	});

	test("keeps every local provider offline when networking is disabled", async () => {
		const original = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = (async () => {
			calls += 1;
			throw new Error("network disabled");
		}) as unknown as typeof fetch;
		try {
			const embedding = new OpenAiCompatibleEmbeddingProvider({ id: "local-embedding", dimensions: 2 }, "http://127.0.0.1/embeddings");
			const reranker = new OpenAiCompatibleRerankerProvider("local-reranker", "http://127.0.0.1/rerank");
			const generation = new OpenAiCompatibleGenerationProvider("local-generation", "http://127.0.0.1/generate");
			const transcription = new OpenAiCompatibleTranscriptionProvider("local-transcriber", "http://127.0.0.1/transcribe");
			const extraction = new OpenAiCompatibleStructuredExtractionProvider("local-extractor", "http://127.0.0.1/extract");
			await expect(embedding.embed(["offline"])).rejects.toThrow("network disabled");
			await expect(reranker.rerank("offline", [{ id: "one", text: "text" }])).rejects.toThrow("network disabled");
			await expect(generation.generate("offline")).rejects.toThrow("network disabled");
			await expect(transcription.transcribe(new Uint8Array([1]))).rejects.toThrow("network disabled");
			await expect(extraction.extract("offline", { type: "object" })).rejects.toThrow("network disabled");
			expect(calls).toBe(5);
		} finally { globalThis.fetch = original; }
	});

	test("enforces bounded timeouts for every local provider request", async () => {
		const hanging = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
		const embedding = new OpenAiCompatibleEmbeddingProvider({ id: "local-embedding", dimensions: 2 }, "http://127.0.0.1/embeddings", undefined, "local", { timeoutMs: 5, fetcher: hanging });
		const reranker = new OpenAiCompatibleRerankerProvider("local-reranker", "http://127.0.0.1/rerank", undefined, "local", {}, { timeoutMs: 5, fetcher: hanging });
		const generation = new OpenAiCompatibleGenerationProvider("local-generation", "http://127.0.0.1/generate", undefined, "local", {}, { timeoutMs: 5, fetcher: hanging });
		const transcription = new OpenAiCompatibleTranscriptionProvider("local-transcriber", "http://127.0.0.1/transcribe", undefined, "local", {}, { timeoutMs: 5, fetcher: hanging });
		const extraction = new OpenAiCompatibleStructuredExtractionProvider("local-extractor", "http://127.0.0.1/extract", undefined, "local", {}, { timeoutMs: 5, fetcher: hanging });
		await expect(embedding.embed(["timeout"])).rejects.toThrow("timed out");
		await expect(reranker.rerank("timeout", [{ id: "one", text: "text" }])).rejects.toThrow("timed out");
		await expect(generation.generate("timeout")).rejects.toThrow("timed out");
		await expect(transcription.transcribe(new Uint8Array([1]))).rejects.toThrow("timed out");
		await expect(extraction.extract("timeout", { type: "object" })).rejects.toThrow("timed out");
		expect(() => new OpenAiCompatibleEmbeddingProvider({ id: "local", dimensions: 2 }, "http://127.0.0.1/embeddings", undefined, "local", { timeoutMs: 0 })).toThrow("timeout");
	});
});

test("provider deadlines include stalled response bodies and cancel every reader", async () => {
 let cancellations = 0;
 const fetcher = (async () => new Response(new ReadableStream<Uint8Array>({
  start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
  cancel() { cancellations++; },
 }))) as unknown as typeof fetch;
 const options = { timeoutMs: 5, fetcher };
 const calls = [
  () => new OpenAiCompatibleEmbeddingProvider({ id: "local", dimensions: 2 }, "http://127.0.0.1/model", undefined, "local", options).embed(["fixture"]),
  () => new OpenAiCompatibleGenerationProvider("local", "http://127.0.0.1/model", undefined, "local", {}, options).generate("fixture"),
  () => new OpenAiCompatibleRerankerProvider("local", "http://127.0.0.1/model", undefined, "local", {}, options).rerank("fixture", [{ id: "a", text: "fixture" }]),
  () => new OpenAiCompatibleTranscriptionProvider("local", "http://127.0.0.1/model", undefined, "local", {}, options).transcribe(new Uint8Array([1])),
  () => new OpenAiCompatibleStructuredExtractionProvider("local", "http://127.0.0.1/model", undefined, "local", {}, options).extract("fixture", { type: "object" }),
 ];
 for (const invoke of calls) await expect(invoke()).rejects.toThrow("timed out");
 expect(cancellations).toBe(5);
});

test("oversized provider bodies are rejected and cancelled before JSON parsing", async () => {
 let cancelled = false;
 const fetcher = (async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(16 * 1024 * 1024 + 1)); }, cancel() { cancelled = true; } }))) as unknown as typeof fetch;
 await expect(new OpenAiCompatibleGenerationProvider("local", "http://127.0.0.1/model", undefined, "local", {}, { fetcher }).generate("fixture")).rejects.toThrow("exceeded 16 MiB");
 expect(cancelled).toBe(true);
});

test("Qwen instructs queries only and maps sorted reranker indices back to documents", async () => {
	const inputs: string[][] = [];
	const fetcher = (async (_url, init) => {
		const {input} = JSON.parse(String(init?.body));
		if (!input) return Response.json({results: [{index:1,relevance_score:0.95},{index:0,relevance_score:0.02}]});
		inputs.push(input);
		return Response.json({data:[{embedding:Array(1536).fill(1/Math.sqrt(1536))}]});
	}) as typeof fetch;
	const endpoint = "http://127.0.0.1:8798";
	const provider = new OpenAiCompatibleEmbeddingProvider({id:"Qwen3-Embedding-8B", dimensions:1536},endpoint,undefined,"local",{fetcher});
	await provider.embed(["passage"]);
	await provider.embed(["question"],"query");
	expect(inputs).toEqual([["passage"],["Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: question"]]);
	const ranker = new OpenAiCompatibleRerankerProvider("Qwen3-Reranker-8B",endpoint,undefined,"local",{},{fetcher});
	expect(await ranker.rerank("question",[{id:"a",text:"noise"},{id:"b",text:"answer"}])).toEqual([{id:"b",score:0.95},{id:"a",score:0.02}]);
});

test("Qwen reuses identical queries and scores but invalidates edited passages", async () => {
	let calls = 0;
	const fetcher = (async (_url, init) => {
		calls++;
		const {input} = JSON.parse(String(init?.body));
		return Response.json(input ? {data:[{embedding:[1,0]}]} : {results:[{index:0,relevance_score:0.9}]});
	}) as typeof fetch;
	const endpoint = "http://127.0.0.1:8798";
	const embed = new OpenAiCompatibleEmbeddingProvider({id:"Qwen3-Embedding-8B",dimensions:2},endpoint,undefined,"local",{fetcher});
	const rank = new OpenAiCompatibleRerankerProvider("Qwen3-Reranker-8B",endpoint,undefined,"local",{},{fetcher});
	const first = await embed.embed(["hello"],"query");
	first[0]![0] = 0;
	expect(await embed.embed(["hello"],"query")).toEqual([[1,0]]);
	await embed.embed(["hello"],"document");
	expect(calls).toBe(2);
	for (const text of ["one","one","two"]) await rank.rerank("hello",[{id:"a",text}]);
	expect(calls).toBe(4);
});
