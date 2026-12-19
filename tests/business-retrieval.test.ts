import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexLocalEmbeddings } from "../src/brain/local-embeddings";
import { createBrainEngine } from "../src/engine";
import { defaultConfig } from "../src/config";
import { indexBrainRepository, searchVerifiedHybridBrainRepository } from "../src/brain/pglite-indexer";
import { businessTopic, recallTopic } from "../src/brain/business-retrieval";
import { parseRecall, retrieve } from "../src/rakazo";

test("targeted lookups keep names and meaningful qualifiers, including explicit archive intent", () => {
	expect(businessTopic("Search Manas for Juniper’s company profile, services, team and operational structure. Cite your sources.")?.anchor).toBe("juniper");
	expect(businessTopic("What did we decide about Blue River onboarding?")?.anchor).toBe("blue river onboarding");
	expect(businessTopic("Juniper client approval logs")).toBeUndefined();
	expect(businessTopic("Search the legacy archive for Juniper team")).toBeUndefined();
	expect(recallTopic("Tell me about Blue River. Include citations.")).toBe("Blue River");
});

test("business evidence survives archive crowding, source filters and the approved snapshot", async () => {
	const root = await mkdtemp(join(tmpdir(), "manas-business-"));
	const engine = await createBrainEngine({
		config: { ...defaultConfig({}), stateRoot: join(root, "state") },
		repositoryRoot: join(root, "brain"), storePath: join(root, "store"),
	});
	try {
		const { repository: repo, store } = engine;
		const legacy = { type: "legacy-archive", externalId: "archive", updatedAt: "2026-01-01T00:00:00Z" };
		await repo.putPage("codex/The-following-is-the-Codex-agent-history.md",
			"Juniper team approval logs Blue River ".repeat(1000), undefined, legacy);
		await repo.putPage("chatgpt/INDEX.md", "Quartz company report\n" + "Juniper team ".repeat(300), undefined, { ...legacy, externalId: "index" });
		await repo.putPage("contexts/Juniper.io-Project-Context.md",
			"---\nowner: Juniper\n---\n## Overview\nJuniper.io designs public parks.", undefined, { ...legacy, externalId: "context" });
		await repo.putPage("meetings/june.md", "Juniper team met to discuss delivery.", undefined, { type: "fathom:abc", externalId: "june" });
		await repo.putPage("meetings/july.md", "# Review\n\n## Key Takeaways\nThe board selected the eastern site.", undefined, {
			type: "fathom:abc", externalId: "july", provenance: { sourceType: "fathom", retrievedAt: "2026-02-01T00:00:00Z",
				metadata: { provider: "fathom", businessLabels: '["client/blue-river"]' } },
		});
		await repo.putPage("decisions/site.md", "Juniper team agreed on a site.");
		await repo.putPage("organizations/hidden.md", "Juniper team restricted", undefined,
			{ type: "manual", externalId: "private", visibilityLabels: ["restricted"] });
		const semantic = await repo.putPage("notes/minerals.md", "Mineral supplier overview.");
		const { brainId, commit } = await repo.snapshot();
		await repo.putPage("organizations/juniper.md", "# Juniper company profile\nJuniper team provides planning services.");
		await indexBrainRepository(store!, repo);
		const options = { brainId, allowedAccessLabels: ["personal"], limit: 3, candidateLimit: 3, mode: "keyword" as const };
		const search = (query: string) => searchVerifiedHybridBrainRepository(store!, repo, query, options);
		const results = await search("Juniper team");
		expect(results.map(r => r.path)).toEqual(["organizations/juniper.md", "decisions/site.md", "meetings/june.md"]);
		expect((await search("What did the Juniper team decide?"))[0].path).toBe("decisions/site.md");
		expect((await search("Juniper team approval logs"))[0].path).toContain("Codex");
		expect(await search("Juniper team nonexistentqualifier")).toHaveLength(0);
		const ask = (query: string, approvedCommit: string) => retrieve(engine,
			{ brainId, approvedCommit, visibility: ["personal"], spaceBank: "", keyHash: "" },
			parseRecall({ query })!, AbortSignal.timeout(5000), () => {});
		const prompt = "Search Manas for Juniper company profile, services, team and operational structure. Cite your sources.";
		const prior = await ask(prompt, commit);
		expect(prior.map(r => r.text).join(" ")).toContain("designs public parks");
		expect(JSON.stringify(prior)).not.toMatch(/restricted|planning services|Codex|INDEX/);
		const current = await ask(prompt, (await repo.snapshot()).commit);
		expect(current[0].text).toContain("planning services");
		expect(JSON.stringify(current)).not.toContain("restricted");
		const named = await ask("What did we decide about Blue River?", commit);
		expect(named[0].text).toContain("eastern site");
		expect(await ask("What did we decide about Blue River onboarding?", commit)).toHaveLength(0);
		const embeddingProvider = {
			model: { id: "test", dimensions: 2 },
			async embed(texts: string[]) { return texts.map(() => [1, 0]); },
		};
		await indexLocalEmbeddings(store!, embeddingProvider, 8, { tenantId: "local", brainId }, semantic.id);
		const recovered = await searchVerifiedHybridBrainRepository(store!, repo, "Quartz company report", {
			...options, mode: "hybrid", directRecall: true, embeddingProvider, maxSemanticDistance: 0.34,
		});
		expect(recovered[0]).toMatchObject({ path: semantic.path, semanticRank: 1 });
	} finally {
		await engine.close();
		await rm(root, { recursive: true, force: true });
	}
}, 30000);
