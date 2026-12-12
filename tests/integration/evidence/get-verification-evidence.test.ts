/**
 * End to end: get_verification_evidence through the real MCP server (TRP-97 tasks C1 and C2).
 *
 * Proves the whole chain on a real git repo: a committed policy, a real recorded
 * `run_and_watch`, then the read-only tool answering from that record. Also proves the tool
 * is advertised read-only, writes nothing, and that `run_and_watch` still runs every
 * request (a `valid_reusable` answer never skips a run).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer } from "@/mcp/server.js";
import { createRingBuffer } from "@/store/ring-buffer.js";
import { POLICY_FILE_REL } from "@/constants/evidence.js";

let dir: string;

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
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-vev-")));
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Commit the policy so it is authorized. */
function commitPolicy(): void {
  mkdirSync(join(dir, ".tracepulse"), { recursive: true });
  writeFileSync(join(dir, POLICY_FILE_REL), POLICY);
  git("add", "-f", POLICY_FILE_REL);
}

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

describe("get_verification_evidence (end to end)", () => {
  it("is listed and advertised as read-only", async () => {
    const client = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_verification_evidence");
    expect(tool).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.annotations?.destructiveHint).toBe(false);
    expect(tool?.annotations?.idempotentHint).toBe(true);
    expect(tool?.annotations?.openWorldHint).toBe(false);
  });

  it("with no policy: fresh_required / no_policy, and it creates no files", async () => {
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const before = readdirSync(dir).sort();
    const client = await connect();
    const b = parse(await client.callTool({ name: "get_verification_evidence", arguments: { command: "node --version", cwd: dir } }));
    expect([b.decision, b.reason, b.action]).toEqual(["fresh_required", "no_policy", "run_fresh"]);
    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it("with a committed policy but no record: missing / no_record", async () => {
    commitPolicy();
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const client = await connect();
    const b = parse(await client.callTool({ name: "get_verification_evidence", arguments: { command: "node --version", cwd: dir } }));
    expect([b.decision, b.reason]).toEqual(["missing", "no_record"]);
  });

  it("after a real recorded run: valid_reusable, and a repeat run still executes", async () => {
    commitPolicy();
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const client = await connect();
    const first = parse(await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } }));
    expect(first.exit_code).toBe(0);
    const id = first.execution_id as string;

    const ask = parse(await client.callTool({ name: "get_verification_evidence", arguments: { command: "node --version", cwd: dir } }));
    expect([ask.decision, ask.reason, ask.action]).toEqual(["valid_reusable", "inputs_identical", "may_reuse"]);
    expect((ask.candidate as { execution_id: string }).execution_id).toBe(id);

    // run_and_watch always runs what is asked, even though reuse was possible.
    const second = parse(await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } }));
    expect(second.exit_code).toBe(0);
    expect(second.execution_id).not.toBe(id);
  });

  it("an edit to a tracked file after the run invalidates it, naming the category", async () => {
    commitPolicy();
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const client = await connect();
    await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    const b = parse(await client.callTool({ name: "get_verification_evidence", arguments: { command: "node --version", cwd: dir } }));
    expect([b.decision, b.reason, b.first_differing]).toEqual(["invalidated", "content_changed", "tracked_content"]);
  });

  it("an edited, uncommitted policy is never trusted", async () => {
    commitPolicy();
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(dir, POLICY_FILE_REL), POLICY.replace("node-version", "edited"));
    const client = await connect();
    const b = parse(await client.callTool({ name: "get_verification_evidence", arguments: { command: "node --version", cwd: dir } }));
    expect([b.decision, b.reason]).toEqual(["fresh_required", "policy_unauthorized"]);
  });

  it("a cwd outside the project is refused", async () => {
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const client = await connect();
    const res = await client.callTool({ name: "get_verification_evidence", arguments: { command: "node --version", cwd: "/" } });
    expect(res.isError).toBe(true);
  });
});
