/** Offline operator tool. DATABASE_URL stays in the environment, never in output.
 * Run with node --import ./server/node_modules/tsx/dist/loader.mjs scripts/backfill-codex-model-attribution.ts
 * --company <id> --sessions-root <company codex-home> --report <private path> [--apply]
 */
import { createReadStream } from "node:fs";
import { mkdir, readdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import postgres from "../packages/db/node_modules/postgres/src/index.js";
import { attributeCodexSession } from "../packages/adapters/codex-local/src/server/model-attribution.js";

const { values } = parseArgs({ options: {
  company: { type: "string" }, "sessions-root": { type: "string" }, report: { type: "string" },
  apply: { type: "boolean", default: false }, rollback: { type: "boolean", default: false },
} });
if (!values.company || (!values.rollback && !values["sessions-root"]) || !values.report || !process.env.DATABASE_URL) {
  throw new Error("Required: DATABASE_URL, --company, --sessions-root, --report; optional --apply");
}
const files = new Map<string, string[]>();
async function index(dir: string, depth = 0) {
  if (depth > 12) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !["plugins", "skills", "node_modules", ".git"].includes(entry.name)) await index(path.join(dir, entry.name), depth + 1);
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const match = entry.name.match(/-([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i);
    if (match) files.set(match[1], [...(files.get(match[1]) ?? []), path.join(dir, entry.name)]);
  }
}
if (!values.rollback) await index(path.resolve(values["sessions-root"]!));
const db = postgres(process.env.DATABASE_URL, { max: 1 });
try {
  if (values.rollback) {
    if (values.apply) throw new Error("--apply and --rollback are mutually exclusive");
    const saved = JSON.parse(await readFile(values.report, "utf8"));
    if (saved.schema !== "paperclip.codex-model-backfill.v1" || saved.companyId !== values.company) throw new Error("Report scope mismatch");
    await db.begin(async tx => {
      for (const entry of saved.entries) {
        const rows = await tx`update heartbeat_runs set result_json=case
          when ${entry.previousAttribution == null} then result_json - 'modelAttribution'
          else jsonb_set(result_json, '{modelAttribution}', ${tx.json(entry.previousAttribution)}::jsonb) end
          where id=${entry.runId} and company_id=${values.company}
            and result_json->'modelAttribution' = ${tx.json(entry.attribution)}::jsonb returning id`;
        if (rows.length !== 1) throw new Error("Attribution changed after backfill; rollback aborted");
      }
    });
    console.log(JSON.stringify({ rolledBack: saved.entries.length }));
    process.exitCode = 0;
  } else {
    const [coverage] = await db`select count(*)::int as total_events,
      count(*) filter (where c.model <> 'unknown')::int as explicit_model_events,
      count(*) filter (where c.model = 'unknown' and c.provider <> 'openai')::int as unknown_other_provider_events,
      count(*) filter (where c.model = 'unknown' and c.provider = 'openai'
        and r.result_json->'modelAttribution'->>'status' = 'resolved')::int as already_resolved_events
      from cost_events c left join heartbeat_runs r on r.id=c.heartbeat_run_id and r.company_id=c.company_id
      where c.company_id=${values.company}`;
    const runs = await db`select r.id, r.started_at, r.finished_at, r.session_id_after, r.session_id_before,
      r.result_json->'modelAttribution' as previous_attribution,
      exists(select 1 from heartbeat_runs other where other.company_id=r.company_id and other.id<>r.id
        and coalesce(other.session_id_after,other.session_id_before)=coalesce(r.session_id_after,r.session_id_before)
        and other.started_at < r.finished_at and coalesce(other.finished_at,now()) > r.started_at) as overlapping_run,
      count(c.id)::int as event_count
      from heartbeat_runs r join cost_events c on c.heartbeat_run_id=r.id and c.company_id=r.company_id
      join agents a on a.id=r.agent_id and a.company_id=r.company_id
      where r.company_id=${values.company} and a.adapter_type='codex_local' and c.provider='openai'
        and c.model='unknown'
        and coalesce(r.result_json->'modelAttribution'->>'status','unknown')='unknown'
        and r.finished_at is not null and r.status not in ('running','queued')
      group by r.id order by r.started_at`;
    const entries = [];
    for (const run of runs) {
      const sessionId = run.session_id_after ?? run.session_id_before ?? "";
      const input = { sessionId, from: run.started_at?.toISOString() ?? "", to: run.finished_at.toISOString() };
      let attribution = await attributeCodexSession([], input);
      const candidates = files.get(sessionId) ?? [];
      const evidence = [];
      for (const file of candidates) {
        const stream = createReadStream(file, { encoding: "utf8" });
        const lines = createInterface({ input: stream, crlfDelay: Infinity });
        try { evidence.push({ attribution: await attributeCodexSession(lines, input), file: path.relative(values["sessions-root"]!, file) }); }
        finally { lines.close(); stream.destroy(); }
      }
      const distinct = new Set(evidence.map(e => e.attribution.evidence?.sha256));
      if (evidence.length && distinct.size === 1) attribution = evidence[0].attribution;
      else attribution.reason = candidates.length ? "ambiguous_session_files" : "session_file_missing";
      if (run.overlapping_run) attribution = { ...attribution, status: "unknown", model: null, reason: "overlapping_run_windows" };
      entries.push({ runId: run.id, eventCount: run.event_count, attribution,
        sourceFiles: evidence.map(e => e.file), previousAttribution: run.previous_attribution });
    }
    // Save rollback and evidence before writes. Private local report contains identifiers,
    // hashes and source paths, never conversation or authentication content.
    const report = { schema: "paperclip.codex-model-backfill.v1", companyId: values.company,
      generatedAt: new Date().toISOString(), applied: false, coverage, ledgerInvariant: null as null | { before: string; after: string }, entries };
    await mkdir(path.dirname(path.resolve(values.report)), { recursive: true, mode: 0o700 });
    await writeFile(values.report, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if (values.apply) {
      await db.begin(async tx => {
        // Compare whole immutable rows before and after, not just their aggregate totals.
        const [before] = await tx`select md5(coalesce(string_agg(row_to_json(c)::text, '' order by c.id),'')) as hash
          from cost_events c where c.company_id=${values.company}`;
        for (const entry of entries) {
          const updated = await tx`update heartbeat_runs set result_json=jsonb_set(coalesce(result_json,'{}'::jsonb),
            '{modelAttribution}', ${tx.json(entry.attribution)}::jsonb)
            where id=${entry.runId} and company_id=${values.company} and finished_at is not null
            and (result_json->'modelAttribution') is not distinct from ${entry.previousAttribution == null ? null : tx.json(entry.previousAttribution)}::jsonb
            returning id`;
          if (updated.length !== 1) throw new Error("Run attribution changed concurrently; transaction rolled back");
        }
        const [after] = await tx`select md5(coalesce(string_agg(row_to_json(c)::text, '' order by c.id),'')) as hash
          from cost_events c where c.company_id=${values.company}`;
        if (before.hash !== after.hash) throw new Error("Ledger changed during backfill; rolled back");
        report.ledgerInvariant = { before: before.hash, after: after.hash };
      });
      report.applied = true;
      await writeFile(values.report, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    }
    const summary: Record<string, number> = {};
    for (const e of entries) {
      const key = `${e.attribution.status}:${e.attribution.model ?? e.attribution.reason}`;
      summary[key] = (summary[key] ?? 0) + e.eventCount;
    }
    console.log(JSON.stringify({ applied: report.applied, coverage, runs: runs.length, events: entries.reduce((n,e) => n+e.eventCount,0), summary }, null, 2));
  }
} finally { await db.end(); }
