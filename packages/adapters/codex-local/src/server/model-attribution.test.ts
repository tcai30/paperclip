import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { attributeCodexSession, readCodexModelAttribution } from "./model-attribution.js";
const input = { sessionId: "session-1", from: "2026-11-30T10:00:00Z", to: "2026-11-30T10:01:00Z" };
const event = (type: string, payload: unknown, timestamp = "2026-11-30T10:00:10Z") => JSON.stringify({ type, payload, timestamp });
const meta = event("session_meta", { id: input.sessionId });
const context = (model = "gpt-6-astra", turn_id = "turn-1") => event("turn_context", { model, turn_id });
const usage = (extra = {}) => event("token_usage_record", { turn_id: "turn-1", session_id: input.sessionId, usage: { input_tokens: 10, output_tokens: 2 }, ...extra });

describe("Codex session model evidence", () => {
  it("uses model context with matching usage and retains only evidence references", async () => {
    const result = await attributeCodexSession([meta, context(), usage()], input);
    expect(result).toMatchObject({ status: "resolved", model: "gpt-6-astra", evidence: { lines: [1, 2, 3], source: "session_jsonl" } });
    expect(result.evidence?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  it("recognizes token_count without inventing model from context-window size", async () => {
    const token = event("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: 1 }, model_context_window: 258400 } });
    expect((await attributeCodexSession([meta, context(), token], input)).model).toBe("gpt-6-astra");
    expect((await attributeCodexSession([meta, token], input)).status).toBe("unknown");
  });
  it("isolates resumed runs and never inherits a prior window's context", async () => {
    const old = event("turn_context", { model: "old" }, "2026-11-30T09:59:59Z");
    expect((await attributeCodexSession([meta, old, usage()], input)).status).toBe("unknown");
    expect((await attributeCodexSession([meta, old, context("new"), usage()], input)).model).toBe("new");
  });
  it("keeps mixed models unknown without allocating totals", async () => {
    expect(await attributeCodexSession([meta, context("first"), usage(), context("second"), usage()], input))
      .toMatchObject({ status: "mixed", model: null, models: ["first", "second"] });
  });
  it("uses explicit model events without requiring configuration", async () => {
    expect((await attributeCodexSession([meta, usage({ model: "actual" })], input)).model).toBe("actual");
  });
  it.each([
    [meta, context()],
    [meta, context(), usage({ turn_id: "different" })],
    [event("session_meta", { id: "different" }), context(), usage()],
    [context(), usage()],
    [meta, context(), event("event_msg", { type: "task_started" }), usage()],
    [meta, context(), usage(), "broken-json"],
    [meta, event("response_item", { type: "message", text: 'model="fake"' }), usage()],
  ])("fails closed for missing, unrelated or malformed evidence %#", async (...lines) => {
    expect((await attributeCodexSession(lines, input)).status).toBe("unknown");
  });
  it("ignores other sessions and evidence outside the run window", async () => {
    expect((await attributeCodexSession([meta, context(), usage(), usage({ session_id: "child", model: "child" }),
      event("token_usage_record", { model: "later" }, "2026-11-30T10:02:00Z")], input)).model).toBe("gpt-6-astra");
  });
  it("reads the real filesystem, handles missing and duplicate files", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "codex-evidence-"));
    try {
      expect((await readCodexModelAttribution(home, input)).reason).toBe("session_file_missing");
      await mkdir(path.join(home, "sessions", "2026", "11", "30"), { recursive: true });
      await writeFile(path.join(home, "sessions", "2026", "11", "30", "rollout-session-1.jsonl"), [meta, context(), usage()].join("\n") + "\n");
      expect((await readCodexModelAttribution(home, input)).model).toBe("gpt-6-astra");
      await writeFile(path.join(home, "sessions", "copy-session-1.jsonl"), meta);
      expect((await readCodexModelAttribution(home, input)).reason).toBe("ambiguous_session_files");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});
