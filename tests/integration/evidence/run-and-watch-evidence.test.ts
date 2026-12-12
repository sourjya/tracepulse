/**
 * End-to-end: run_and_watch through the real MCP server records evidence (TRP-92 D3).
 *
 * Proves the wiring at registration: the agent-visible result carries `execution_id`,
 * and the worktree's `.tracepulse/evidence/records.jsonl` holds one matching, verifiable
 * record. Runs `node --version` (allowlisted, fast, no network) inside a temp git repo.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer } from "@/mcp/server.js";
import { createRingBuffer } from "@/store/ring-buffer.js";
import { createEvidenceStore } from "@/evidence/store.js";

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tp-evidence-e2e-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "package-lock.json"), "{}\n");
  writeFileSync(join(dir, ".gitignore"), ".tracepulse/\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function connect() {
  // cwd = project root: the evidence store lives in the PROJECT's .tracepulse (decision D3).
  const server = createMcpServer(createRingBuffer(), () => true, { cwd: dir });
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  await client.connect(c);
  return client;
}

describe("run_and_watch evidence (end-to-end)", () => {
  it("returns execution_id and writes one matching verifiable record", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "run_and_watch", arguments: { command: "node --version", cwd: dir } });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    expect(body.exit_code).toBe(0);
    expect(body.execution_id).toMatch(/^[0-9a-f-]{36}$/);

    const file = join(dir, ".tracepulse", "evidence", "records.jsonl");
    expect(existsSync(file)).toBe(true);
    const read = createEvidenceStore(file).readAll();
    expect(read.chain_ok).toBe(true);
    expect(read.records).toHaveLength(1);
    const r = read.records[0];
    expect(r.execution_id).toBe(body.execution_id);
    expect(r.result.status).toBe("passed");
    expect(r.command.argv).toEqual(["node", "--version"]);
    expect(r.command.cwd_rel).toBe(".");
    expect(r.inputs.inputs_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.unverifiable_inputs).toBe(false);
    // No absolute paths leak into the record.
    expect(JSON.stringify(r)).not.toContain(dir);
  });

  it("does not record rejected commands", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "run_and_watch", arguments: { command: "definitely-not-allowed-cmd", cwd: dir } });
    expect(res.isError).toBe(true);
    expect(existsSync(join(dir, ".tracepulse", "evidence", "records.jsonl"))).toBe(false);
  });
});
