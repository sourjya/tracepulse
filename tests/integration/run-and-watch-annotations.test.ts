/**
 * Tool annotations for run_and_watch (TRP-94).
 *
 * run_and_watch executes commands that write files and spawn processes, and it writes
 * evidence records, so clients must not be told it is read-only. See
 * docs/research/verification-evidence-phase2-safety-review.md section 7.
 */

import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "@/mcp/server.js";
import { createRingBuffer } from "@/store/ring-buffer.js";

describe("run_and_watch annotations (TRP-94)", () => {
  it("BUG TRP-94: is not advertised as read-only, and is open-world and non-destructive", async () => {
    const server = createMcpServer(createRingBuffer(), () => true);
    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    await client.connect(c);
    const tools = (await client.listTools()).tools;
    const a = tools.find((t) => t.name === "run_and_watch")?.annotations;
    expect(a?.readOnlyHint).toBe(false);
    expect(a?.destructiveHint).toBe(false);
    expect(a?.openWorldHint).toBe(true);
  });
});
