/**
 * End to end: shadow mode through the real MCP server (TRP-97 task D1).
 *
 * A committed policy, two real `run_and_watch` calls and the shadow log: the first run has no
 * candidate, the second is reusable and the fresh run agrees. Both runs execute. The record
 * carries the policy digest and profile summary, and the shadow file stays private.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync, readFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer } from "@/mcp/server.js";
import { createRingBuffer } from "@/store/ring-buffer.js";
import { createEvidenceStore } from "@/evidence/store.js";
import { EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME, EVIDENCE_SHADOW_ENV, EVIDENCE_SHADOW_FILE_NAME, POLICY_FILE_REL } from "@/constants/evidence.js";

let dir: string;
let saved: string | undefined;

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
}

const POLICY = JSON.stringify({
  schema_version: "1.0",
  profiles: [{
    id: "node-version", tier: "V0", match: { argv_prefix: ["node", "--version"] }, class: "hermetic",
    required_exact: ["tracked_content", "untracked_content", "lockfiles", "environment", "platform"],
    origin_required: "local", reuse: "off",
  }],
});

beforeEach(() => {
  saved = process.env[EVIDENCE_SHADOW_ENV];
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-shadow-e2e-")));
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  mkdirSync(join(dir, ".tracepulse"), { recursive: true });
  writeFileSync(join(dir, POLICY_FILE_REL), POLICY);
  git("add", "-f", ".");
  git("commit", "-q", "-m", "init");
});

afterEach(() => {
  if (saved === undefined) delete process.env[EVIDENCE_SHADOW_ENV]; else process.env[EVIDENCE_SHADOW_ENV] = saved;
  rmSync(dir, { recursive: true, force: true });
});

async function connect(): Promise<Client> {
  const server = createMcpServer(createRingBuffer(), () => true, { cwd: dir });
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  return client;
}

const parse = (res: unknown): Record<string, unknown> =>
  JSON.parse(((res as { content: Array<{ text: string }> }).content[0]).text) as Record<string, unknown>;

const shadowFile = (): string => join(dir, EVIDENCE_DIR_REL, EVIDENCE_SHADOW_FILE_NAME);
const readShadow = (): Array<Record<string, unknown>> => readFileSync(shadowFile(), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("shadow mode (end to end)", () => {
  it("off by default: no shadow file and no policy fields on the record", async () => {
    delete process.env[EVIDENCE_SHADOW_ENV];
    const client = await connect();
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    expect(existsSync(shadowFile())).toBe(false);
    const rec = createEvidenceStore(join(dir, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME)).readAll().records[0];
    expect(rec.policy).toBeNull();
    expect(rec.policy_digest ?? null).toBeNull();
  });

  it("on: the first run has no candidate, the second is reusable and agrees, and both execute", async () => {
    process.env[EVIDENCE_SHADOW_ENV] = "on";
    const client = await connect();
    const first = parse(await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } }));
    const second = parse(await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } }));
    expect(first.exit_code).toBe(0);
    expect(second.exit_code).toBe(0);
    expect(second.execution_id).not.toBe(first.execution_id);

    const entries = readShadow();
    expect(entries).toHaveLength(2);
    expect([entries[0].decision, entries[0].reason, entries[0].verdict]).toEqual(["missing", "no_record", "agree"]);
    expect([entries[1].decision, entries[1].reason, entries[1].verdict]).toEqual(["valid_reusable", "inputs_identical", "agree"]);
    expect(entries[1].candidate_id).toBe(first.execution_id);
    expect(entries[1].execution_id).toBe(second.execution_id);
  });

  it("on: the record carries the policy digest and the profile summary", async () => {
    process.env[EVIDENCE_SHADOW_ENV] = "on";
    const client = await connect();
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    const rec = createEvidenceStore(join(dir, EVIDENCE_DIR_REL, EVIDENCE_FILE_NAME)).readAll().records[0];
    expect(rec.policy_digest).toBe(createHash("sha256").update(POLICY).digest("hex"));
    expect(rec.policy).toEqual({ profile_id: "node-version", tier: "V0" });
  });

  it("on: an edit between runs is a refusal in shadow, never a reuse", async () => {
    process.env[EVIDENCE_SHADOW_ENV] = "on";
    const client = await connect();
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    git("add", "a.ts");
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    const e = readShadow()[1];
    expect([e.decision, e.reason]).toEqual(["invalidated", "content_changed"]);
  });

  it("on: with no policy file every entry is fresh_required / no_policy", async () => {
    git("rm", "-q", "-f", POLICY_FILE_REL);
    git("commit", "-q", "-m", "no policy");
    process.env[EVIDENCE_SHADOW_ENV] = "on";
    const client = await connect();
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    expect([readShadow()[0].decision, readShadow()[0].reason]).toEqual(["fresh_required", "no_policy"]);
  });

  it("the shadow file is private, holds no path or command text, and is ignored by git", async () => {
    process.env[EVIDENCE_SHADOW_ENV] = "on";
    const client = await connect();
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    expect(statSync(shadowFile()).mode & 0o777).toBe(0o600);
    const raw = readFileSync(shadowFile(), "utf8");
    expect(raw).not.toContain(dir);
    expect(raw).not.toContain("node --version");
    expect(readFileSync(join(dir, EVIDENCE_DIR_REL, ".gitignore"), "utf8").trim()).toBe("*");
  });
});
