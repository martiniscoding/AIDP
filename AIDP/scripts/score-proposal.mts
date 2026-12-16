/**
 * Score a standards-proposal run against the proposal answer key. No model calls.
 *
 *   npx tsx --env-file=.env.local scripts/score-proposal.mts <runId> [runId...] [--key FILE]
 *
 *   npx tsx --env-file=.env.local scripts/score-proposal.mts cmxqd0ntr000ufmuyj0arof9c
 *   npx tsx --env-file=.env.local scripts/score-proposal.mts run1 run2 run3
 *
 * The companion to `score-run.mts`, for the other kind of run. That one scores
 * clause verdicts against `MERIDIAN_ANSWER_KEY.md`; this one scores a run whose
 * `purpose` is `propose_standards`, which writes no findings at all — its answer
 * lives in `assessment_run.coverage`, and judging it on findings would score
 * zero over zero and read as a clean sheet.
 *
 * ## Why several run ids
 *
 * `coverage.agree`'s own docstring records a real proposal moving between 5 and
 * 14 standards across reads of one design. A single run therefore proves
 * nothing about a change to the prompt, the vote or the sampling. Pass three run
 * ids from the same configuration and the last block reports what all of them
 * agreed on — which is the only figure worth quoting when deciding whether
 * something improved.
 *
 * ## How a proposal is matched to the key
 *
 * The key names ground by the Category the client's own registers use. A
 * proposal names it however the model chose. So matching is deterministic
 * keyword containment over `title` + `covers`, scoped to the discipline the
 * suggestion was filed under, against the alias table below.
 *
 * That table is the part a reader should distrust first. It is written out in
 * full, and every suggestion it fails to place is printed under "unmatched" —
 * so a miss caused by a name this table does not know looks different from a
 * miss caused by a proposal that never covered the ground. Extend it rather
 * than arguing with the score.
 */
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";

import { prisma } from "../src/lib/prisma";

const SAMPLES = path.resolve(process.cwd(), "..", "samples");
const HISTORY = path.resolve(process.cwd(), "scripts", "proposal-history.jsonl");

/** Its own history file, not `eval-history.jsonl`. Nothing here shares a
 *  denominator with a clause-verdict run, and one field meaning two things is
 *  exactly what that file's own comments warn against. */

const argv = process.argv.slice(2);
const keyFlag = argv.indexOf("--key");
const keyFile = keyFlag === -1 ? "MERIDIAN_PROPOSAL_ANSWER_KEY.md" : argv[keyFlag + 1]!;
// `keyFlag + 1` is 0 when there is no --key, which would silently drop the
// first run id. Guarded rather than clamped: a scorer that quietly scores one
// run fewer than it was given is the worst shape this bug could take.
const keyValueAt = keyFlag === -1 ? -1 : keyFlag + 1;
const runIds = argv.filter((a, i) => !a.startsWith("--") && i !== keyValueAt);
if (!runIds.length) {
  console.error("usage: score-proposal.mts <runId> [runId...] [--key FILE]");
  process.exit(2);
}

/** The six in `llm.LIBRARY_DISCIPLINES`, in that order. */
const DISCIPLINES = [
  "Enterprise Architecture",
  "Solution Architecture",
  "Security",
  "Integration",
  "Infrastructure",
  "Data",
] as const;

type Expectation = "required" | "credit" | "forbidden";
type TopicRow = { discipline: string; topic: string; expected: Expectation };
type SectionRow = { section: number; expected: Expectation };

/**
 * What each topic looks like in a proposal's own words.
 *
 * Keyed `discipline|topic`, exactly as the key spells both. A suggestion hits
 * the topic when its discipline matches and any term appears in its title or
 * covers sentence, lower-cased. Terms are substrings on purpose — "idempotenc"
 * catches idempotency and idempotent, "cryptograph" catches cryptography and
 * cryptographic.
 */
const ALIASES: Record<string, string[]> = {
  "Enterprise Architecture|Architecture Governance": ["architecture review", "review board", "arb", "governance", "decision record", "architecture decision", "exception"],
  "Enterprise Architecture|Technology Lifecycle": ["lifecycle", "retirement", "retire", "deprecat", "technology radar", "sunset", "end of life"],
  "Enterprise Architecture|Technology Strategy": ["strategy", "strategic cloud", "single cloud", "lock-in", "vendor lock", "reuse before"],
  "Enterprise Architecture|Approved Platform Ownership": ["approved platform", "platform ownership", "technology ownership", "approved technolog", "ownership", "platform approval", "technology approval"],
  "Enterprise Architecture|Technology Reference Model": ["reference model", "technology reference"],
  "Enterprise Architecture|Enterprise Data and AI Platform": ["data and ai", "ai platform", "machine learning platform", "sagemaker", "bedrock", "databricks"],

  "Solution Architecture|Application Architecture": ["application architecture", "layered", "service decomposition", "containeriz", "front-end", "microservice", "service design"],
  "Solution Architecture|Non-Functional Requirements": ["non-functional", "nfr", "scalability", "performance", "availability target", "maintainability", "service level", "capacity target"],
  "Solution Architecture|Cloud and Infrastructure": ["infrastructure as code", "iac", "terraform", "cloud-native deployment", "container orchestration", "provisioning"],
  "Solution Architecture|Architecture Patterns": ["pattern", "strangler", "cqrs", "saga", "circuit breaker", "bulkhead", "sidecar", "bff"],
  "Solution Architecture|Solution Documentation": ["solution architecture document", "documentation", "architecture decision record", "adr", "design record"],
  "Solution Architecture|Design Principles": ["design principle", "loose coupling", "cohesion", "api-first", "stateless", "by design", "automation-first"],
  "Solution Architecture|Integration Architecture": ["integration pattern", "api gateway", "event-driven", "data consistency"],
  "Solution Architecture|Technology Reference Model": ["reference model", "technology reference", "technology layer"],

  "Security|Identity and Access": ["identity", "authentication", "mfa", "multi-factor", "access control", "least privilege", "privileged access", "iam", "single sign", "credential"],
  "Security|Network Security": ["network segmentation", "firewall", "perimeter", "remote access", "zoning", "segmentation", "vpn"],
  "Security|Application Security": ["secure development", "secure coding", "sast", "dast", "api security", "application security", "code scanning"],
  "Security|Data Protection and Cryptography": ["encryption", "cryptograph", "key management", "data loss prevention", "dlp", "tls", "at rest", "in transit"],
  "Security|Monitoring and Incident Response": ["logging", "monitoring", "incident response", "incident", "siem", "log retention", "audit trail"],
  "Security|Security Governance": ["security governance", "risk assessment", "risk ownership", "policy exception", "security policy"],
  "Security|Infrastructure and Endpoint Hardening": ["hardening", "baseline", "endpoint", "configuration management", "change management", "golden image"],
  "Security|Cloud Security": ["shared responsibility", "cloud configuration", "guardrail", "cloud security", "workload security"],
  "Security|Vulnerability and Patch": ["vulnerability", "patch"],
  "Security|Third-Party Security": ["third-party", "third party", "vendor security", "supplier", "partner security", "contractual security"],
  "Security|Business Continuity and DR": ["business continuity", "disaster recovery", "rto", "rpo", "backup and recovery"],
  "Security|Awareness and Training": ["awareness", "training"],
  "Security|Generative AI Guardrails": ["generative ai", "genai", "ai guardrail", "llm"],

  "Integration|Design Dimensions": ["latency", "frequency", "volume", "interaction behaviour", "interaction behavior", "design record", "message ordering", "interface design"],
  "Integration|Pattern Selection": ["request-response", "request-acknowledge", "publish-subscribe", "pub/sub", "batch", "callback", "orchestrat", "pattern selection", "interaction pattern"],
  "Integration|Platform Strategy": ["integration platform", "point-to-point", "middleware", "platform strategy", "ecosystem boundar", "enterprise service bus"],
  "Integration|Core Principles — idempotency and contracts": ["idempotenc", "contract", "schema registry", "retry", "error handling", "source of truth", "reuse"],
  "Integration|Technical Constraints": ["threshold", "limit", "throughput", "payload", "polling", "quota", "rate limit"],
  "Integration|Integration Governance": ["integration governance", "integration inventory", "asset lifecycle", "integration asset"],

  "Infrastructure|Landing Zone and Accounts": ["landing zone", "account", "guardrail", "multi-account", "organizational unit", "control tower"],
  "Infrastructure|Resilience — backup and recovery": ["backup", "restore", "recovery", "vault lock", "disaster recovery", "multi-az", "redundanc", "failover"],
  // Not a bare "deployment": "multi-AZ deployments" is a resilience sentence,
  // and matching it here credited a CI/CD standard that was never proposed.
  "Infrastructure|Delivery Platform": ["ci/cd", "deployment pipeline", "build pipeline", "artifact", "container registry", "release process", "continuous delivery", "continuous integration"],
  "Infrastructure|Patch and Lifecycle": ["patch", "runtime version", "lts", "upgrade", "end of life", "lifecycle"],
  "Infrastructure|Compute": ["compute", "kubernetes", "container platform", "fargate", "virtual machine", "gpu"],
  "Infrastructure|Network": ["network design", "ingress", "edge", "dns", "routing", "subnet", "segmentation"],
  "Infrastructure|Storage": ["storage", "object store", "block storage", "managed database", "database platform"],
  "Infrastructure|Observability Platform": ["observability", "monitoring", "telemetry", "tracing", "alerting", "metrics"],
  "Infrastructure|FinOps": ["cost", "finops", "budget", "spend", "chargeback", "allocation"],

  "Data|Data Governance": ["data owner", "data ownership", "stewardship", "data governance", "governance", "policy enforcement"],
  "Data|Data Lifecycle — retention and disposal": ["retention", "disposal", "deletion", "archival", "destruction", "purge", "lifecycle"],
  "Data|Data Architecture": ["lake", "lakehouse", "layered data", "single source of truth", "storage tiering", "file format", "curated", "raw"],
  "Data|Data Quality": ["data quality", "completeness", "accuracy", "timeliness", "quality monitoring", "validity"],
  "Data|Master and Reference Data": ["master data", "reference data", "golden record", "duplicate", "survivorship", "matching"],
  "Data|Metadata and Catalog": ["metadata", "catalog", "lineage"],
  "Data|Data Security and Privacy": ["classification", "access control", "encryption", "privacy", "personal data", "regulatory"],
  "Data|Data Integration": ["data contract", "integration pattern", "idempotenc", "pipeline", "change data capture", "replication"],
  "Data|Data Modeling and Naming": ["data model", "modelling", "modeling", "naming convention", "data type", "canonical"],
};

/**
 * The key's two tables, in one pass.
 *
 * Cells are split rather than matched with one regex: the sections table has
 * three columns and the topics table has three or four, and a regex tight
 * enough to tell them apart is a regex that silently returns nothing when
 * somebody adds a column. A row is a section row when its first cell is a
 * number and a topic row when it is a discipline name.
 */
async function answerKey(file: string): Promise<{ sections: SectionRow[]; topics: TopicRow[] }> {
  const text = await readFile(path.join(SAMPLES, file), "utf8");
  const sections: SectionRow[] = [];
  const topics: TopicRow[] = [];
  const known = new Set<string>(DISCIPLINES);

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|") || /^\|[\s:|-]+\|$/.test(trimmed)) continue;
    const cells = trimmed.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 3) continue;

    const expectation = (cell: string): Expectation | null => {
      const word = cell.replace(/\*/g, "").trim().toLowerCase();
      return word === "required" || word === "credit" || word === "forbidden" ? word : null;
    };

    if (/^\d{1,2}$/.test(cells[0]!)) {
      const expected = expectation(cells[1]!);
      if (expected) sections.push({ section: Number(cells[0]), expected });
      continue;
    }
    if (known.has(cells[0]!)) {
      const expected = expectation(cells[2]!);
      if (expected) topics.push({ discipline: cells[0]!, topic: cells[1]!, expected });
    }
  }

  if (!sections.length || !topics.length) {
    throw new Error(`${file}: parsed ${sections.length} section and ${topics.length} topic rows — check its table shape`);
  }
  for (const row of topics) {
    if (!ALIASES[`${row.discipline}|${row.topic}`]) {
      throw new Error(`${file}: no alias terms for "${row.discipline}|${row.topic}" — add them to ALIASES`);
    }
  }
  return { sections, topics };
}

type Suggestion = { title: string; covers: string; why: string; discipline: string; sections: number[]; reads: number };
type Proposal = { runId: string; state: string; model: string; gaps: number[]; suggestions: Suggestion[]; reads: number | null; seconds: number | null };

async function proposalOf(runId: string): Promise<Proposal> {
  const run = await prisma.assessmentRun.findUnique({
    where: { id: runId },
    select: { id: true, state: true, purpose: true, model: true, coverage: true, startedAt: true, completedAt: true },
  });
  if (!run) throw new Error(`no assessment run ${runId}`);
  if (run.purpose !== "propose_standards") {
    throw new Error(`run ${runId} has purpose "${run.purpose}" — score-run.mts scores those`);
  }
  const raw = (run.coverage ?? {}) as Record<string, unknown>;
  const gaps = (Array.isArray(raw.gaps) ? raw.gaps : []) as Record<string, unknown>[];
  const offered = (Array.isArray(raw.suggestions) ? raw.suggestions : []) as Record<string, unknown>[];

  return {
    runId: run.id,
    state: run.state,
    model: run.model ?? "unknown",
    reads: typeof raw.reads === "number" ? raw.reads : null,
    gaps: gaps.map((g) => Number(g.section)).filter(Number.isFinite),
    suggestions: offered.map((s) => ({
      title: String(s.title ?? ""),
      covers: String(s.covers ?? ""),
      why: String(s.why ?? ""),
      discipline: String(s.discipline ?? "Unfiled"),
      sections: (Array.isArray(s.sections) ? s.sections : []).map(Number).filter(Number.isFinite),
      reads: typeof s.reads === "number" ? s.reads : 1,
    })),
    seconds:
      run.completedAt && run.startedAt
        ? Math.round((run.completedAt.getTime() - run.startedAt.getTime()) / 100) / 10
        : null,
  };
}

/** The topics one suggestion lands on. Empty when the alias table cannot place it. */
function topicsHit(suggestion: Suggestion, topics: TopicRow[]): string[] {
  const text = `${suggestion.title} ${suggestion.covers}`.toLowerCase();
  return topics
    .filter((row) => row.discipline === suggestion.discipline)
    .filter((row) => ALIASES[`${row.discipline}|${row.topic}`]!.some((term) => text.includes(term)))
    .map((row) => `${row.discipline}|${row.topic}`);
}

const pct = (n: number, of: number) => (of ? Math.round((n * 1000) / of) / 10 : null);
const show = (v: number | null) => (v === null ? "   —" : `${v}%`);

/**
 * Near-duplicate titles, by the rule `coverage._same_standard` uses.
 *
 * Restated here rather than inferred from sections. Counting two standards in
 * one discipline over one section as a duplicate is what this script did first,
 * and it was wrong in both directions: a security section genuinely wants an
 * identity standard beside an encryption standard, and two spellings of one
 * standard can cite different sections. The measure has to be the one the
 * engine merges on, or it reports a fix that did not happen.
 */
const TITLE_NOISE = new Set(
  `a an the and or of for in on to with across all any its their
   standard standards policy policies framework frameworks guideline guidelines
   requirement requirements practice practices management controls control`.split(/\s+/),
);

const titleWords = (title: string): Set<string> =>
  new Set(
    title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w && !TITLE_NOISE.has(w)),
  );

function sameStandard(left: Set<string>, right: Set<string>): boolean {
  const smaller = Math.min(left.size, right.size);
  if (smaller < 2) return false;
  let shared = 0;
  for (const w of left) if (right.has(w)) shared += 1;
  return shared * 3 >= smaller * 2;
}

try {
  const key = await answerKey(keyFile);
  const requiredTopics = key.topics.filter((t) => t.expected === "required");
  const forbiddenTopics = key.topics.filter((t) => t.expected === "forbidden");
  const requiredSections = key.sections.filter((s) => s.expected === "required").map((s) => s.section);
  const forbiddenSections = key.sections.filter((s) => s.expected === "forbidden").map((s) => s.section);

  console.log(`\n  key      ${keyFile}  —  ${key.sections.length} section rows, ${key.topics.length} topic rows`);
  console.log(`           ${requiredTopics.length} required topics, ${requiredSections.length} required sections\n`);

  const perRun: { runId: string; hit: Set<string> }[] = [];
  let last: Record<string, unknown> = {};

  for (const runId of runIds) {
    const p = await proposalOf(runId);
    const hit = new Set<string>();
    const unmatched: string[] = [];
    for (const s of p.suggestions) {
      const on = topicsHit(s, key.topics);
      if (!on.length) unmatched.push(`${s.discipline}: ${s.title}`);
      for (const t of on) hit.add(t);
    }
    perRun.push({ runId, hit });

    const requiredHit = requiredTopics.filter((t) => hit.has(`${t.discipline}|${t.topic}`));
    const forbiddenHit = forbiddenTopics.filter((t) => hit.has(`${t.discipline}|${t.topic}`));
    const creditHit = key.topics.filter((t) => t.expected === "credit" && hit.has(`${t.discipline}|${t.topic}`));
    const sectionsFound = new Set(p.gaps);
    const sectionHit = requiredSections.filter((s) => sectionsFound.has(s));
    const sectionBad = forbiddenSections.filter((s) => sectionsFound.has(s));

    const filled = DISCIPLINES.filter((d) => p.suggestions.some((s) => s.discipline === d));
    const owed = DISCIPLINES.filter((d) => requiredTopics.some((t) => t.discipline === d));
    const empty = owed.filter((d) => !filled.includes(d));

    // How many standards would collapse if a reader merged the ones naming the
    // same rule. Greedy and first-wins, so it matches what the engine does.
    const groups: { discipline: string; words: Set<string> }[] = [];
    const pairs: string[] = [];
    for (const s of p.suggestions) {
      const words = titleWords(s.title);
      const into = groups.find(
        (g) => g.discipline === s.discipline && sameStandard(g.words, words),
      );
      if (into) pairs.push(s.title);
      else groups.push({ discipline: s.discipline, words });
    }
    const duplicates = p.suggestions.length - groups.length;

    const support = new Map<number, number>();
    for (const s of p.suggestions) support.set(s.reads, (support.get(s.reads) ?? 0) + 1);

    console.log(`──  ${p.runId}  (${p.state}, ${p.model}${p.reads ? `, ${p.reads} reads` : ""})`);
    console.log(`  standards       ${p.suggestions.length}  (${p.suggestions.length - duplicates} distinct)`);
    console.log(`  disciplines     ${filled.length}/${owed.length} filled${empty.length ? `  —  empty: ${empty.join(", ")}` : ""}`);
    console.log(`  required topics ${show(pct(requiredHit.length, requiredTopics.length))}   (${requiredHit.length}/${requiredTopics.length})`);
    console.log(`  credit topics   ${creditHit.length} of ${key.topics.filter((t) => t.expected === "credit").length}`);
    console.log(`  sections        ${show(pct(sectionHit.length, requiredSections.length))}   (${sectionHit.length}/${requiredSections.length} required; ${p.gaps.length} gaps raised)`);
    console.log(`  duplicates      ${duplicates}${pairs.length ? `  —  ${pairs.join("; ")}` : ""}`);
    console.log(`  read support    ${[...support.entries()].sort((a, b) => b[0] - a[0]).map(([r, n]) => `${n}x${r}-read`).join(", ") || "—"}`);
    if (p.suggestions.length < 3) {
      console.log(`  !  fewer than three standards — the workbook will not be read as a register at all`);
    }
    if (forbiddenHit.length) console.log(`  !  FORBIDDEN topics: ${forbiddenHit.map((t) => t.topic).join(", ")}`);
    if (sectionBad.length) console.log(`  !  FORBIDDEN sections: ${sectionBad.join(", ")}`);

    const missed = requiredTopics.filter((t) => !hit.has(`${t.discipline}|${t.topic}`));
    if (missed.length) {
      console.log(`\n  missed required topics:`);
      for (const t of missed) console.log(`    - ${t.discipline}: ${t.topic}`);
    }
    if (unmatched.length) {
      console.log(`\n  unmatched suggestions (the alias table could not place these):`);
      for (const u of unmatched) console.log(`    ? ${u}`);
    }
    console.log("");

    last = {
      at: new Date().toISOString(),
      runId: p.runId,
      runState: p.state,
      key: keyFile,
      model: p.model,
      reads: p.reads,
      standards: p.suggestions.length,
      distinct: p.suggestions.length - duplicates,
      duplicates,
      disciplinesFilled: filled.length,
      disciplinesOwed: owed.length,
      requiredTopics: pct(requiredHit.length, requiredTopics.length),
      requiredTopicsHit: requiredHit.length,
      requiredTopicsTotal: requiredTopics.length,
      creditTopicsHit: creditHit.length,
      sections: pct(sectionHit.length, requiredSections.length),
      sectionsHit: sectionHit.length,
      sectionsTotal: requiredSections.length,
      gapsRaised: p.gaps.length,
      forbiddenTopics: forbiddenHit.length,
      forbiddenSections: sectionBad.length,
      unmatched: unmatched.length,
      seconds: p.seconds,
    };
    await appendFile(HISTORY, JSON.stringify(last) + "\n", "utf8");
  }

  if (perRun.length > 1) {
    const everywhere = requiredTopics.filter((t) =>
      perRun.every((r) => r.hit.has(`${t.discipline}|${t.topic}`)),
    );
    const somewhere = requiredTopics.filter((t) =>
      perRun.some((r) => r.hit.has(`${t.discipline}|${t.topic}`)),
    );
    console.log("────────────────────────────────────────────────");
    console.log(`  stable across ${perRun.length} runs   ${show(pct(everywhere.length, requiredTopics.length))}   (${everywhere.length}/${requiredTopics.length} required topics in every run)`);
    console.log(`  reached by any         ${show(pct(somewhere.length, requiredTopics.length))}   (${somewhere.length}/${requiredTopics.length})`);
    console.log(`  the gap between those two is how much of this score is luck.`);
    console.log("────────────────────────────────────────────────\n");
  }

  console.log(`  appended to ${path.relative(process.cwd(), HISTORY)}\n`);
} finally {
  await prisma.$disconnect();
}
