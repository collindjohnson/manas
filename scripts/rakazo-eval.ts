// Run explicitly with loopback Ollama. Only generated fixture text leaves this process.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createBrainEngine } from "../src/engine";
import { defaultConfig } from "../src/config";
import { indexBrainRepository } from "../src/brain/pglite-indexer";
import { indexLocalEmbeddings } from "../src/brain/local-embeddings";
import { parseRecall, retrieve } from "../src/rakazo";
const facts = [
  [
    "staging launch",
    "Check the staging website before launch",
    "Which preproduction site needs review before going live?",
  ],
  [
    "invoice deadline",
    "Send the accounting invoice by the Friday deadline",
    "When must billing reach finance?",
  ],
  [
    "database backups",
    "Nightly database backups are encrypted",
    "How frequently are our data snapshots secured?",
  ],
  [
    "brand palette",
    "The brand palette uses amber and navy",
    "What colors define the company identity?",
  ],
  [
    "support escalation",
    "Urgent support escalation goes to Mia",
    "Who handles critical customer tickets?",
  ],
  [
    "office move",
    "The office move to Denver happens in May",
    "When are headquarters relocating to Colorado?",
  ],
  [
    "mobile navigation",
    "Mobile navigation uses a bottom tab bar",
    "How do phone users switch screens?",
  ],
  [
    "refund window",
    "The refund window lasts thirty days",
    "How long can customers get their money back?",
  ],
  [
    "release branch",
    "The release branch requires two code reviewers",
    "How many developers approve changes before shipping?",
  ],
  [
    "hotel reservations",
    "Hotel reservations are at the Harbor Inn",
    "Where is the team staying overnight?",
  ],
  [
    "podcast recording",
    "Podcast recording starts at nine on Tuesday",
    "When will we tape the audio show?",
  ],
  [
    "conference booth",
    "The conference booth needs a printed banner",
    "What signage should we bring to the trade fair?",
  ],
  [
    "font choice",
    "The heading font choice is Inter",
    "Which typeface should titles use?",
  ],
  [
    "hiring interviews",
    "Engineering hiring interviews include pair programming",
    "How do candidates demonstrate coding skills?",
  ],
  [
    "warehouse inventory",
    "Warehouse inventory is counted on Saturdays",
    "When do we check stock levels?",
  ],
  [
    "training videos",
    "Training videos require captions",
    "What accessibility feature do onboarding clips need?",
  ],
  [
    "coffee order",
    "The coffee order includes decaf espresso",
    "Which caffeine-free drink are we buying?",
  ],
  [
    "security badges",
    "Security badges expire each December",
    "When does building access need renewal?",
  ],
  [
    "email newsletter",
    "The email newsletter ships monthly",
    "How often do subscribers receive updates?",
  ],
  [
    "garden irrigation",
    "Garden irrigation runs at dawn",
    "When are the plants watered?",
  ],
];
const unrelated = [
  "lunar craters",
  "glacier formation",
  "sourdough recipe",
  "violin tuning",
  "chess openings",
  "dinosaur fossils",
  "coral bleaching",
  "quantum entanglement",
  "Alpine skiing",
  "submarine sonar",
];
const root = await mkdtemp(join(tmpdir(), "rak-eval-"));
const config = {
  ...defaultConfig({}),
  stateRoot: join(root, "state"),
  providers: {
    embedding: {
      privacy: "local" as const,
      model: "embeddinggemma-2:latest",
      dimensions: 768,
      endpoint: "http://127.0.0.1:11434/v1/embeddings",
    },
  },
};
const engine = await createBrainEngine({
  config,
  repositoryRoot: join(root, "brain"),
  storePath: join(root, "store"),
});
try {
  const { repository, store, providers } = engine;
  const { brainId } = await repository.getIdentity();
  const sources = [
    "codex",
    "claude",
    "cursor",
    "google",
    "fathom",
    "chatgpt",
    "manual",
    "pi",
    "grok",
    "filesystem",
  ];
  for (const [i, [, text]] of facts.entries())
    await repository.putPage(
      "notes/fact-" + i + ".md",
      text + ". Initiative" + Math.floor(i / 2) + ".",
      undefined,
      { type: sources[i % 10], externalId: String(i) },
    );
  await repository.putPage(
    "notes/restricted.md",
    sources.map((_, i) => "sealed" + i).join(" "),
    undefined,
    { type: "manual", externalId: "secret", visibilityLabels: ["finance"] },
  );
  const outdated = await repository.putPage(
    "notes/old.md",
    sources.map((_, i) => "withdrawn" + i).join(" "),
  );
  await indexBrainRepository(store!, repository);
  await indexLocalEmbeddings(store!, providers.embedding!, 32, {
    tenantId: "local",
    brainId,
  });
  await repository.putPage(outdated.path, "Revised", outdated.revision);
  const approvedCommit = (await repository.snapshot()).commit;
  const times: number[] = [];
  let fallback = 0;
  async function ask(query: string) {
    const start = performance.now();
    const hits = await retrieve(
      engine,
      { brainId, spaceBank: "", keyHash: "", approvedCommit, visibility: ["personal"] },
      parseRecall({ query })!,
      AbortSignal.timeout(5000),
      () => fallback++,
    );
    times.push(performance.now() - start);
    return hits.map((h) => h.text).join(" ");
  }
  let direct = 0,
    semantic = 0,
    cross = 0,
    noise = 0,
    leaks = 0;
  for (const [i, [query, text, para]] of facts.entries()) {
    if ((await ask(query)).includes(text)) direct++;
    if ((await ask(para)).includes(text)) semantic++;
  }
  for (const [i, query] of unrelated.entries()) {
    const pair = await ask("Initiative" + i);
    if (pair.includes(facts[i * 2][1]) && pair.includes(facts[i * 2 + 1][1]))
      cross++;
    if (await ask(query)) noise++;
    for (const prefix of ["sealed", "withdrawn"])
      if ((await ask(prefix + i)).includes(prefix)) leaks++;
  }
  console.log({
    direct,
    semantic,
    cross,
    noise,
    leaks,
    fallback,
    p95Ms: Math.ceil(times.sort((a, b) => a - b)[75]),
  });
  if (direct + semantic + cross < 45 || leaks || noise > 1 || fallback)
    process.exitCode = 1;
} finally {
  await engine.close();
  await rm(root, { recursive: true, force: true });
}
