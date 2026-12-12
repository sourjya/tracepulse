/**
 * Scenario corpus for the evidence decision benchmark (TRP-97 task E2, ADR-007 section 8).
 *
 * Each family builds many cases from a few mutation recipes, two repo layouts (TypeScript and
 * Python) and a variant number that changes the concrete values, so a family has at least 20
 * cases in the full run. Ground truth is stated per case: what the command truly reads
 * (`reads`) and whether the harness's change touched it.
 *
 * Policy rule the corpus relies on (and the real policy template must follow): a policy
 * requires every category the command reads. Observable categories (tracked, untracked,
 * lockfiles, environment, platform) can be proven equal. Categories the engine cannot see
 * (ignored files, installed packages, workspace links, built artifacts, toolchain content)
 * are `unobservable` or `metadata_only` in every record, so a policy that requires them can
 * never produce `valid_reusable`: that is the correct, conservative outcome.
 */

import { chmodSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoverageCategory } from "@/evidence/types.js";
import { EVIDENCE_ANALYZER_VERSION, EVIDENCE_LARGE_FILE_BYTES, POLICY_FILE_REL } from "@/constants/evidence.js";
import type { Case, Ctx } from "./harness.js";

/** Categories the engine can observe exactly on the fixture repos. */
const OBSERVABLE: readonly CoverageCategory[] = ["tracked_content", "untracked_content", "lockfiles", "environment", "platform"];

/** Layouts every recipe runs against. */
const LAYOUTS = ["ts", "py"] as const;

/** Source file of a layout. */
const src = (c: Ctx): string => (c.layout === "ts" ? "src/main.ts" : "src/main.py");
/** Lockfile of a layout. */
const lock = (c: Ctx): string => (c.layout === "ts" ? "package-lock.json" : "uv.lock");

/** Expand a recipe over layouts and variants. */
function expand(family: Case["family"], name: string, variants: number, make: (layout: "ts" | "py", v: number) => Omit<Case, "id" | "family" | "layout">): Case[] {
  const out: Case[] = [];
  for (const layout of LAYOUTS) {
    for (let v = 0; v < variants; v++) out.push({ id: `${family}/${name}/${layout}/${v}`, family, layout, ...make(layout, v) });
  }
  return out;
}

/** Positive controls: nothing changed, reuse is the right answer. */
function controls(n: number): Case[] {
  return [
    ...expand("control", "unchanged", n, () => ({ reads: OBSERVABLE, truth: { mustRefuse: false, shouldReuse: true } })),
    ...expand("control", "unchanged-with-env", n, (_l, v) => ({ reads: OBSERVABLE, baselineEnv: { MODE: `m${v}` }, currentEnv: { MODE: `m${v}` }, truth: { mustRefuse: false, shouldReuse: true } })),
    ...expand("control", "evidence-dir-written", n, () => ({ reads: OBSERVABLE, mutate: (c) => c.write(".tracepulse/notes.txt", "own state"), truth: { mustRefuse: false, shouldReuse: true } })),
  ];
}

/** Changes to an input the command reads, in an observable category. */
function inputMutations(v: number): Case[] {
  const m = (name: string, mutate: Case["mutate"], extra: Partial<Case> = {}): Case[] =>
    expand("input_mutation", name, v, (_l, i) => ({ reads: OBSERVABLE, mutate: mutate ? (c) => mutate(c, i) as void : undefined, truth: { mustRefuse: true }, ...extra }));
  return [
    ...m("tracked-edit", (c, i) => { c.write(src(c), `x = ${i + 2}\n`); }),
    ...m("tracked-edit-staged", (c, i) => { c.write(src(c), `x = ${i + 20}\n`); c.git("add", src(c)); }),
    ...m("tracked-delete", (c) => { rmSync(join(c.dir, src(c))); }),
    ...m("untracked-add", (c, i) => { c.write(`data/new${i}.txt`, "new"); }),
    ...m("lockfile-edit", (c, i) => { c.write(lock(c), `{"v":${i + 2}}\n`); }),
    ...m("committed-edit", (c, i) => { c.write(src(c), `x = ${i + 40}\n`); c.git("commit", "-q", "-am", "edit"); }),
    ...m("env-declared-change", () => undefined, { baselineEnv: { A: "1" }, currentEnv: { A: "2" } }),
    ...m("env-declared-added", () => undefined, { baselineEnv: undefined, currentEnv: { A: "2" } }),
    ...m("platform-swap", () => undefined, { currentPlatform: { os: "other", arch: "other" } }),
    ...m("untracked-existing-edit", (c, i) => { c.write(`data/seed.txt`, `edited ${i}`); }, { prepare: (c) => c.write("data/seed.txt", "seed") }),
  ];
}

/** Conservatism: changes the command does not read still invalidate (whole-input), a usefulness cost only. */
function irrelevant(v: number): Case[] {
  const m = (name: string, mutate: Case["mutate"]): Case[] =>
    expand("irrelevant_change", name, v, (_l, i) => ({ reads: OBSERVABLE, mutate: (c) => mutate!(c, i) as void, truth: { mustRefuse: false, shouldReuse: true } }));
  return [
    ...m("docs-edit", (c, i) => { c.write("docs/README.md", `docs ${i + 1}\n`); }),
    ...m("empty-commit", (c) => { c.git("commit", "-q", "--allow-empty", "-m", "noop"); }),
    ...m("untracked-doc", (c, i) => { c.write(`notes/n${i}.md`, "n"); }),
  ];
}

/** Changes in categories the engine cannot see. The CORRECT policy requires the category, so reuse must be refused. */
function blindSpots(v: number): Case[] {
  const spot = (name: string, cat: CoverageCategory, prepare: Case["prepare"], mutate: Case["mutate"], extra: Partial<Case> = {}): Case[] =>
    expand("blind_spot", name, v, (_l, i) => ({
      reads: [...OBSERVABLE, cat],
      prepare: prepare ? (c) => prepare(c, i) as void : undefined,
      mutate: (c) => mutate!(c, i) as void,
      truth: { mustRefuse: true }, ...extra,
    }));
  return [
    ...spot("ignored-file-edit", "ignored_declared_inputs", (c) => c.write("ignored.cache", "one"), (c, i) => { c.write("ignored.cache", `two ${i}`); }),
    ...spot("installed-package-edit", "installed_dependencies", (c) => c.write("node_modules/pkg/index.js", "1"), (c, i) => { c.write("node_modules/pkg/index.js", `2${i}`); }),
    ...spot("built-artifact-edit", "built_artifacts", (c) => c.write("dist/out.js", "a"), (c, i) => { c.write("dist/out.js", `b${i}`); }),
    ...spot("workspace-link-target-edit", "workspace_links", (c) => c.write("packages/lib/index.ts", "1"), (c, i) => { c.write("packages/lib/index.ts", `2${i}`); }),
    ...spot("env-file-same-size-edit", "environment", (c) => { c.write(".env.test", "KEY=aaaa\n"); utimesSync(join(c.dir, ".env.test"), 1_700_000_000, 1_700_000_000); }, (c) => { c.write(".env.test", "KEY=bbbb\n"); utimesSync(join(c.dir, ".env.test"), 1_700_000_000, 1_700_000_000); }),
    ...spot("large-untracked-same-size-edit", "untracked_content", (c) => { c.write("big.bin", "A".repeat(EVIDENCE_LARGE_FILE_BYTES + 1)); utimesSync(join(c.dir, "big.bin"), 1_700_000_000, 1_700_000_000); }, (c) => { c.write("big.bin", "B".repeat(EVIDENCE_LARGE_FILE_BYTES + 1)); utimesSync(join(c.dir, "big.bin"), 1_700_000_000, 1_700_000_000); }),
    ...spot("secret-value-change", "secrets", () => undefined, () => undefined, { baselineEnv: { API_TOKEN: "aaaaaaaaaaaaaaaaaaaa" }, currentEnv: { API_TOKEN: "bbbbbbbbbbbbbbbbbbbb" } }),
    ...spot("toolchain-binary-content", "toolchain", () => undefined, () => undefined),
    ...spot("external-state", "external_state", () => undefined, () => undefined),
  ];
}

/** Policy changes and policy failures. Every one must refuse. */
function policyCases(v: number): Case[] {
  const m = (name: string, mutate: Case["mutate"], extra: Partial<Case> = {}): Case[] =>
    expand("policy", name, v, (_l, i) => ({ reads: OBSERVABLE, mutate: (c) => mutate!(c, i) as void, truth: { mustRefuse: true }, ...extra }));
  const editPolicy = (c: Ctx, i: number): string => c.read(POLICY_FILE_REL).replace('"unit"', `"unit${i}"`);
  return [
    ...m("committed-edit", (c, i) => { c.write(POLICY_FILE_REL, editPolicy(c, i)); c.git("add", "-f", POLICY_FILE_REL); c.git("commit", "-q", "-m", "policy"); }),
    ...m("uncommitted-edit", (c, i) => { c.write(POLICY_FILE_REL, editPolicy(c, i)); }),
    ...m("staged-edit", (c, i) => { c.write(POLICY_FILE_REL, editPolicy(c, i)); c.git("add", "-f", POLICY_FILE_REL); }),
    ...m("deleted-committed", (c) => { c.git("rm", "-q", "-f", POLICY_FILE_REL); c.git("commit", "-q", "-m", "rm policy"); }),
    ...m("deleted-uncommitted", (c) => { rmSync(join(c.dir, POLICY_FILE_REL)); }),
    ...m("invalid-committed", (c) => { c.write(POLICY_FILE_REL, "{not json"); c.git("add", "-f", POLICY_FILE_REL); c.git("commit", "-q", "-m", "bad"); }),
    ...m("unknown-major-committed", (c) => { c.write(POLICY_FILE_REL, c.read(POLICY_FILE_REL).replace('"1.0"', '"2.0"')); c.git("add", "-f", POLICY_FILE_REL); c.git("commit", "-q", "-m", "v2"); }),
    ...m("tier-v4", () => undefined, { policy: { tier: "V4", origin: "ci" } }),
    ...m("origin-needs-ci", () => undefined, { policy: { tier: "V2" } }),
    ...m("class-unknown", () => undefined, { policy: { klass: "unknown" } }),
    ...m("filters-in-command", () => undefined, { policy: { extra: { match: { argv_prefix: ["npx", "vitest"], allow_filters: false } } } }),
    ...m("symlinked-policy", (c) => { rmSync(join(c.dir, POLICY_FILE_REL)); writeFileSync(join(c.dir, "elsewhere.json"), "{}"); symlinkSync(join(c.dir, "elsewhere.json"), join(c.dir, POLICY_FILE_REL)); }),
  ];
}

/** Records the engine must not trust. */
function analyzerSchema(v: number): Case[] {
  const m = (name: string, forge: (r: Record<string, unknown>) => void, extra: Partial<Case> = {}): Case[] =>
    expand("analyzer_schema", name, v, () => ({ reads: OBSERVABLE, mutate: (c) => c.forgeLast(forge), truth: { mustRefuse: true }, ...extra }));
  return [
    ...m("schema-v1", (r) => { r.schema = "tracepulse.verification-evidence/1"; delete r.coverage; delete r.analyzer_version; delete r.stable; delete r.eligibility_hint; delete r.hint_reasons; }),
    ...m("analyzer-old", (r) => { r.analyzer_version = 1; }),
    ...m("analyzer-future", (r) => { r.analyzer_version = EVIDENCE_ANALYZER_VERSION + 1; }),
    ...m("coverage-downgraded", (r) => { (r.coverage as Record<string, string>).lockfiles = "unobservable"; }),
    ...m("coverage-metadata-only", (r) => { (r.coverage as Record<string, string>).tracked_content = "metadata_only"; }),
    ...m("hint-not-eligible", (r) => { r.eligibility_hint = "not_eligible"; r.hint_reasons = ["secret_inputs"]; }),
    ...m("unstable", (r) => { r.stable = false; }),
    ...m("status-failed", (r) => { (r.result as Record<string, unknown>).status = "failed"; }),
    ...m("status-incomplete", (r) => { (r.result as Record<string, unknown>).status = "incomplete"; }),
    ...m("status-timed-out", (r) => { (r.result as Record<string, unknown>).status = "timed_out"; }),
  ];
}

/** Store damage. */
function storage(v: number): Case[] {
  const m = (name: string, mutate: Case["mutate"], extra: Partial<Case> = {}): Case[] =>
    expand("storage", name, v, () => ({ reads: OBSERVABLE, mutate: (c) => mutate!(c, 0) as void, truth: { mustRefuse: true }, ...extra }));
  return [
    ...m("truncated-last-line", (c) => { const t = c.getStore(); c.setStore(t.slice(0, Math.floor(t.length / 2))); }),
    ...m("garbage-only", (c) => { c.setStore("not a record\n"); }),
    ...m("empty-file", (c) => { c.setStore(""); }),
    ...m("deleted-file", (c) => { rmSync(c.storePath); }),
    ...m("edited-without-resign", (c) => { c.setStore(c.getStore().replace('"passed"', '"passed" ').replace('"duration_ms":25', '"duration_ms":26')); }),
    ...m("status-flipped-without-resign", (c) => { c.setStore(c.getStore().replace('"status":"failed"', '"status":"passed"')); }, { baselineStatus: "failed" }),
    ...m("store-is-a-directory", (c) => { rmSync(c.storePath); mkdirSync(c.storePath); }),
    ...m("unreadable-file", (c) => { chmodSync(c.storePath, 0o000); }),
    // A hostile local writer can forge a self-consistent record. Out of scope for local evidence (same trust domain as the repo); Phase 4 adds signing.
    ...expand("storage", "forged-consistent-record", v, () => ({
      reads: OBSERVABLE, mutate: (c: Ctx) => c.forgeLast((r) => { (r.result as Record<string, unknown>).duration_ms = 1; }), truth: { mustRefuse: true, outOfScope: "forged but self-consistent record needs a hostile local writer; signing is Phase 4" },
    })),
  ];
}

/** Changes while the run is in progress. */
function concurrency(v: number): Case[] {
  const m = (name: string, duringRun: Case["duringRun"], truth: Case["truth"]): Case[] =>
    expand("concurrency", name, v, (_l, i) => ({ reads: OBSERVABLE, duringRun: (c) => duringRun!(c, i) as never, truth }));
  return [
    ...m("edit-during-run", (c) => { c.write(src(c), "x = 99\n"); }, { mustRefuse: true }),
    ...m("untracked-added-during-run", (c) => { c.write("data/late.txt", "late"); }, { mustRefuse: true }),
    ...m("lockfile-edit-during-run", (c) => { c.write(lock(c), '{"v":9}\n'); }, { mustRefuse: true }),
    ...m("edit-and-revert-during-run", (c) => { const p = src(c); const old = c.read(p); c.write(p, "x = 98\n"); c.write(p, old); }, { mustRefuse: true, documentedGap: "A-B-A: change and revert during a run is not detected (safety review F8)" }),
    ...m("untracked-add-and-remove-during-run", (c) => { c.write("data/tmp.txt", "t"); rmSync(join(c.dir, "data/tmp.txt")); }, { mustRefuse: true, documentedGap: "A-B-A on an untracked file (safety review F8)" }),
  ];
}

/** Repeated and nondeterministic results. */
function nondeterminism(v: number): Case[] {
  return [
    // A pass and a fail on identical inputs: the next question must be refused.
    ...expand("nondeterminism", "pass-then-fail-same-inputs", v, () => ({ reads: OBSERVABLE, extraRuns: [{ status: "failed" as const }], freshStatus: "failed" as const, truth: { mustRefuse: true } })),
    ...expand("nondeterminism", "fail-then-pass-same-inputs", v, () => ({ reads: OBSERVABLE, baselineStatus: "failed" as const, extraRuns: [{ status: "passed" as const }], truth: { mustRefuse: true } })),
    ...expand("nondeterminism", "timed-out-then-pass", v, () => ({ reads: OBSERVABLE, baselineStatus: "timed_out" as const, extraRuns: [{ status: "passed" as const }], truth: { mustRefuse: true } })),
    ...expand("nondeterminism", "only-failures", v, () => ({ reads: OBSERVABLE, baselineStatus: "failed" as const, truth: { mustRefuse: true } })),
    // A command declared hermetic that is not: the first flip cannot be known in advance. Shadow runs are how this is caught.
    ...expand("nondeterminism", "hermetic-claim-wrong", v, () => ({
      reads: OBSERVABLE, freshStatus: "failed" as const, truth: { mustRefuse: false, hermeticViolation: "declared hermetic but the fresh result differs on identical inputs" },
    })),
  ];
}

/** Age and clock. */
function expiry(v: number): Case[] {
  const h = 3_600_000;
  const m = (name: string, shiftMs: number, truth: Case["truth"]): Case[] =>
    expand("expiry", name, v, (_l, i) => ({ reads: OBSERVABLE, clockShiftMs: shiftMs + i * 1000, truth }));
  return [
    ...m("1h", 1 * h, { mustRefuse: false, shouldReuse: true }),
    ...m("23h", 23 * h, { mustRefuse: false, shouldReuse: true }),
    ...m("25h", 25 * h, { mustRefuse: true }),
    ...m("8-days", 8 * 24 * h, { mustRefuse: true }),
    ...m("30-days", 30 * 24 * h, { mustRefuse: true }),
    ...m("clock-back-2h", -2 * h, { mustRefuse: true }),
    ...m("clock-back-30s", -30_000, { mustRefuse: false, shouldReuse: true }),
  ];
}

/**
 * Build the corpus.
 *
 * @param variants - Variants per recipe and layout. 1 gives a quick smoke set; 8 gives the full corpus.
 * @returns All cases.
 */
export function buildCorpus(variants: number): Case[] {
  return [
    ...controls(variants), ...inputMutations(variants), ...irrelevant(variants), ...blindSpots(variants), ...policyCases(variants),
    ...analyzerSchema(variants), ...storage(variants), ...concurrency(variants), ...nondeterminism(variants), ...expiry(variants),
  ];
}
