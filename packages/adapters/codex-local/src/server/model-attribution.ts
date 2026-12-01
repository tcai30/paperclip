import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

export interface CodexModelAttribution {
  schema: "paperclip.codex-model-attribution.v1";
  status: "resolved" | "mixed" | "unknown";
  model: string | null;
  models: string[];
  reason: string;
  sessionId: string;
  window: { from: string; to: string };
  evidence: { sha256: string; lines: number[]; prefixLineCount: number; source: "session_jsonl" } | null;
}
const record = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const modelName = (value: unknown): string | null =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value) && value !== "unknown" ? value : null;

/** Strict run window: prior turns never supply a default for resumed turns.
 * Only protocol records count; assistant text and configuration are not evidence.
 * Hash the inspected file prefix, retaining line references without prompt content.
 */
export async function attributeCodexSession(
  lines: AsyncIterable<string> | Iterable<string>,
  input: { sessionId: string; from: string; to: string },
): Promise<CodexModelAttribution> {
  const result: CodexModelAttribution = {
    schema: "paperclip.codex-model-attribution.v1", status: "unknown", model: null,
    models: [], reason: "no_usage_evidence", sessionId: input.sessionId,
    window: { from: input.from, to: input.to }, evidence: null,
  };
  const from = Date.parse(input.from), to = Date.parse(input.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return { ...result, reason: "invalid_window" };
  const hash = createHash("sha256");
  const refs = new Set<number>();
  const models = new Set<string>();
  let sessionMatches = false, context: { model: string; line: number; turn: string | null } | null = null;
  let lineNo = 0, usageCount = 0, missing = false, malformed = false;
  for await (const line of lines) {
    lineNo++;
    hash.update(line + "\n");
    if (!line.trim()) continue;
    let event: Record<string, any>;
    try { event = record(JSON.parse(line)); } catch { malformed = true; continue; }
    const p = record(event.payload);
    if (event.type === "session_meta") {
      if (p.id !== input.sessionId) return { ...result, reason: "session_mismatch" };
      sessionMatches = true; refs.add(lineNo);
    }
    const timestamp = Date.parse(event.timestamp);
    if (!Number.isFinite(timestamp) || timestamp < from || timestamp > to) continue;
    if (event.type === "event_msg" && p.type === "task_started") context = null;
    if (event.type === "turn_context") {
      const model = modelName(p.model);
      context = model ? { model, line: lineNo, turn: typeof p.turn_id === "string" ? p.turn_id : null } : null;
    }
    const isUsage = event.type === "token_usage_record"
      || (event.type === "event_msg" && p.type === "token_count" && record(p.info).last_token_usage);
    if (!isUsage) continue;
    // Ignore unrelated child/session records even if their clocks overlap.
    if ((p.session_id && p.session_id !== input.sessionId) || (p.thread_id && p.thread_id !== input.sessionId)) continue;
    usageCount++;
    const explicit = modelName(p.model) ?? modelName(record(p.info).model);
    const matchingContext = context && (!p.turn_id || !context.turn || p.turn_id === context.turn) ? context : null;
    const model = explicit ?? matchingContext?.model;
    if (!model) { missing = true; continue; }
    models.add(model); refs.add(lineNo);
    if (!explicit && matchingContext) refs.add(matchingContext.line);
  }
  result.models = [...models].sort();
  if (!sessionMatches) result.reason = "missing_session_identity";
  else if (malformed) result.reason = "malformed_jsonl";
  else if (!usageCount) result.reason = "no_usage_evidence";
  else if (missing) result.reason = "usage_without_model";
  else if (models.size > 1) { result.status = "mixed"; result.reason = "multiple_models"; }
  else if (models.size === 1) { result.status = "resolved"; result.model = result.models[0]; result.reason = "session_usage"; }
  result.evidence = { sha256: hash.digest("hex"), lines: [...refs].sort((a, b) => a - b), prefixLineCount: lineNo, source: "session_jsonl" };
  return result;
}

/** Local-only bounded session discovery. Never traverse plugin/cache trees or symlinks. */
export async function findCodexSessionFiles(home: string, sessionId: string): Promise<string[]> {
  if (!/^[a-zA-Z0-9-]{1,100}$/.test(sessionId)) return [];
  const found: string[] = [];
  let visited = 0;
  async function visit(dir: string, depth: number) {
    if (++visited > 5000) throw new Error("session_directory_limit");
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      if (entry.isDirectory() && depth > 0) await visit(path.join(dir, entry.name), depth - 1);
      else if (entry.isFile() && entry.name.endsWith(`-${sessionId}.jsonl`)) found.push(path.join(dir, entry.name));
    }
  }
  await visit(path.join(home, "sessions"), 3);
  await visit(path.join(home, "archived_sessions"), 0);
  return found;
}

export async function readCodexModelAttribution(home: string, input: { sessionId: string; from: string; to: string }) {
  const unknown = await attributeCodexSession([], input);
  try {
    const files = await findCodexSessionFiles(home, input.sessionId);
    if (files.length !== 1) return { ...unknown, reason: files.length ? "ambiguous_session_files" : "session_file_missing" };
    const stream = createReadStream(files[0], { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try { return await attributeCodexSession(lines, input); }
    finally { lines.close(); stream.destroy(); }
  } catch { return { ...unknown, reason: "session_read_failed" }; }
}
