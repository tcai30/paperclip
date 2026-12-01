# Codex model attribution and historical repair

Model configuration is a launch request. It is not proof of the model used.
Codex CLI results now read the local session JSONL after the process stops. The
adapter requires a matching session identity and model-bearing usage evidence
inside that invocation's UTC time window. A preceding `turn_context.model` may
supply the model for matching token records in that window. Earlier resumed
turns, prompts, assistant text, context-window size and current agent settings
cannot supply a missing model. Starting a new task clears inherited context.

The reader handles `token_usage_record` and `event_msg/token_count`. It does not
sum these duplicate accounting channels or change token counters. Multiple
models produce `status: mixed`, `model: null`; missing/ambiguous evidence stays
unknown. The CLI's `resultJson.modelAttribution` records the session, window,
model set, reason, evidence line numbers and SHA-256 of the normalized UTF-8
JSONL prefix (each line followed by LF). `prefixLineCount` allows verification
after a later turn appends to that session. No conversation text is persisted
in this evidence. Local discovery is bounded and does not traverse symlinks.
Remote CLI sessions without locally available proof remain unknown.

Codex ACP requires runtime-selected model IDs rather than falling back to the
configured model. The shared engine's opt-in `requireModelEvidence` preserves
other adapters' existing behavior. ACP results retain `accountingModelEvidence`
with the before/after runtime status model IDs. A change between those snapshots
stays unknown; these snapshots do not prove that no transient switch occurred
between them. No launch/session identity or saved-session schema changes.

## Reporting contract

`byProvider`, `byAgentModel` and biller model counts use a company-bound,
run-linked reporting overlay from `resultJson.modelAttribution`. Existing
response fields and shapes remain unchanged for the UI. A resolved overlay
supplies `model` only for receipt rows whose model is exactly `unknown`;
mixed/incomplete evidence leaves those rows unknown. Explicit per-model rows
(including multiple `usageByModel` rows in one run) always retain their model,
even when run evidence is resolved to a different model. Rows without an
overlay retain their original model. There is no guessed allocation of mixed
model tokens or cash. The immutable `cost_events` model, receipt hash, pricing
provenance, monetary values and token columns are untouched. Existing legacy
input/cache normalization continues to use the original receipt model.

## Historical repair

Set `DATABASE_URL` securely in the operator environment. From the source root:

```sh
node --import ./server/node_modules/tsx/dist/loader.mjs \
  scripts/backfill-codex-model-attribution.ts \
  --company "$COMPANY_ID" --sessions-root "$COMPANY_CODEX_HOME" \
  --report "$PRIVATE_REPORT_PATH"
```

This is a dry run. Use a new report pathname and `--apply` to write attribution.
The tool scopes by company, Codex adapter and OpenAI receipts, ignores active
runs and explicit-model receipt rows, and skips existing resolved or mixed
run attribution. Only absent/unknown run attribution is eligible; this is not
a correction tool for known evidence. Coverage counts distinguish explicit
rows, already-resolved unknown rows, and other-provider unknown rows. It
rejects overlapping run windows and ambiguous session copies, and saves
source paths and rollback metadata in a mode-0600 report before writes. It
compares complete ledger row fingerprints in the transaction and refuses a
concurrent attribution change. The report never includes credentials or prompt
content. Do not publish a machine-specific report in a public repository.

A later drain/restart can close additional runs; rerun the dry run after draining
to cover that tail. Coverage reports must state their cutoff. Active or missing
receipts are not silently counted as attributed.

To restore only the metadata written by an application:

```sh
node --import ./server/node_modules/tsx/dist/loader.mjs \
  scripts/backfill-codex-model-attribution.ts \
  --company "$COMPANY_ID" --report "$APPLIED_REPORT_PATH" --rollback
```

Rollback compares the current attribution with the saved applied value and
aborts if it changed. When several applications exist, roll them back newest
first. No ledger or financial rollback is necessary.

## Installed backend patch (2026.1117.0)

```sh
node scripts/build-codex-model-deployment.mjs \
  --installed "$APP_NODE_MODULES" --out "$NEW_BUNDLE_DIRECTORY"
node "$NEW_BUNDLE_DIRECTORY/deploy.mjs" --target "$APP_NODE_MODULES" --check
```

The bundle contains seven backend JavaScript files, their originals, a manifest
and a deployment helper. It rejects another installed version or changed file
hashes. The caller coordinates stopping/draining and restarting the instance.
The helper does not restart anything, write database schema, or touch UI files.

```sh
node "$NEW_BUNDLE_DIRECTORY/deploy.mjs" --target "$APP_NODE_MODULES" --apply
# To revert those exact files:
node "$NEW_BUNDLE_DIRECTORY/deploy.mjs" --target "$APP_NODE_MODULES" --rollback
```

Rollback refuses intervening backend edits; coordinate other patches instead of
forcing through a hash mismatch. Metadata can remain through a code rollback:
the earlier server ignores it. Database metadata rollback is separately available.

## Validation

Focused tests cover actual versus configured models, real-file discovery,
resumed windows, new-task reset, explicit model records, both token channels,
mixed models, malformed/missing evidence, unrelated sessions, ACP evidence
requirements, and real PostgreSQL reporting with byte-identical receipts.
Use the adapter Vitest configuration from the repository root and the server
configuration from `server/`. Empty AI SDK `*_BASE_URL` environment variables
must be unset for the server test process; no provider requests are needed.

Test the bundle on an isolated copy of the installed modules, import its adapter
and shared engine, compare all three report aggregations to a fixed ledger
window, then apply rollback and verify original hashes. A source test pass is
not proof that a live server restarted with the patch.
