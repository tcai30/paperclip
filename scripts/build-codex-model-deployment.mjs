/** Build an offline, hash-guarded backend patch; never deploys or restarts. */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { transform } from "esbuild";
const { values } = parseArgs({ options: { installed: { type: "string" }, out: { type: "string" } } });
if (!values.installed || !values.out) throw new Error("--installed <app/node_modules> --out <new-directory> required");
const targets = [
  ["server", "server", "services/costs"],
  ["server", "server", "services/cost-model-attribution"],
  ["adapter-codex-local", "packages/adapters/codex-local", "server/execute"],
  ["adapter-codex-local", "packages/adapters/codex-local", "server/model-attribution"],
  ["adapter-codex-local", "packages/adapters/codex-local", "server/acp"],
  ["adapter-utils", "packages/adapter-utils", "acpx-engine/execute"],
  ["adapter-utils", "packages/adapter-utils", "acpx-engine/accounting-model"],
];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
await fs.mkdir(values.out, { recursive: false, mode: 0o700 });
const manifest = { schema: "paperclip.codex-model-deployment.v1", packages: {}, files: [] };
for (const [pkg, sourceRoot, module] of targets) {
  const relative = `@paperclipai/${pkg}/dist/${module}.js`;
  const info = JSON.parse(await fs.readFile(path.join(values.installed, `@paperclipai/${pkg}/package.json`), "utf8"));
  if (info.version !== "2026.1117.0") throw new Error(`Unsupported installed version: ${pkg} ${info.version}`);
  manifest.packages[`@paperclipai/${pkg}`] = info.version;
  let original = null;
  try { original = await fs.readFile(path.join(values.installed, relative)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const source = await fs.readFile(`${sourceRoot}/src/${module}.ts`, "utf8");
  const output = (await transform(source, { loader: "ts", format: "esm", target: "es2022" })).code;
  for (const [folder, bytes] of [["files", output], ["originals", original]]) {
    if (bytes === null) continue;
    const dest = path.join(values.out, folder, relative);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, bytes);
  }
  manifest.files.push({ path: relative, before: original === null ? null : hash(original), after: hash(output) });
}
await fs.writeFile(path.join(values.out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
await fs.copyFile("scripts/deploy-codex-model-patch.mjs", path.join(values.out, "deploy.mjs"));
console.log(JSON.stringify({ files: manifest.files.length, versions: manifest.packages }));
