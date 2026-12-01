/** Usage: node deploy.mjs --target <app/node_modules> --check|--apply|--rollback
 * Operator owns stop/restart. Checks all version/hash preconditions before writes.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
const { values } = parseArgs({ options: {
  target: { type: "string" }, check: { type: "boolean" }, apply: { type: "boolean" }, rollback: { type: "boolean" },
} });
if (!values.target || [values.check, values.apply, values.rollback].filter(Boolean).length !== 1) throw new Error("Specify --target and one of --check, --apply, --rollback");
const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
async function currentHash(file) {
  try { return hash(await fs.readFile(file)); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
for (const [pkg, version] of Object.entries(manifest.packages)) {
  const actual = JSON.parse(await fs.readFile(path.join(values.target, pkg, "package.json"), "utf8"));
  if (actual.version !== version) throw new Error(`Version mismatch: ${pkg}`);
}
const writes = [];
for (const file of manifest.files) {
  if (file.path.includes("..") || path.isAbsolute(file.path)) throw new Error("Invalid manifest path");
  const destination = path.join(values.target, file.path);
  const expected = values.rollback ? file.after : file.before;
  if (await currentHash(destination) !== expected) throw new Error(`Installed file changed: ${file.path}`);
  const wanted = values.rollback ? file.before : file.after;
  const bytes = wanted === null ? null : await fs.readFile(path.join(root, values.rollback ? "originals" : "files", file.path));
  if (bytes !== null && hash(bytes) !== wanted) throw new Error(`Bundle checksum mismatch: ${file.path}`);
  writes.push({ destination, bytes, original: expected === null ? null : await fs.readFile(destination) });
}
async function replace(file, bytes) {
  if (bytes === null) { await fs.rm(file, { force: true }); return; }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.model-attribution-${process.pid}`;
  await fs.writeFile(temporary, bytes, { flag: "wx" });
  await fs.rename(temporary, file);
}
if (!values.check) {
  const completed = [];
  try { for (const item of writes) { await replace(item.destination, item.bytes); completed.push(item); } }
  catch (error) { for (const item of completed.reverse()) await replace(item.destination, item.original); throw error; }
}
console.log(JSON.stringify({ action: values.check ? "checked" : values.rollback ? "rolled_back" : "applied", files: writes.length, restartPerformed: false }));
