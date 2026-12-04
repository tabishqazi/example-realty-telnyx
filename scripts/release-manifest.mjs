// Read provider deployment metadata using only the Edge CLI's own authentication.
// Does not read the OpenCode auth store, local secrets or caller data.
// Output contains only function revisions, source hashes, model/runtime versions.
// Local source hashes describe specific files only; they do not prove the
// provider built the same bytes from those files. See the implementation plan.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir, writeFile, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
const execute = promisify(execFile), root = fileURLToPath(new URL("../", import.meta.url));

// Resolve the Edge CLI. Prefer an explicit override, otherwise fall back to a
// bundled binary in .tools/. Never read or print credentials here.
const cli = process.env.TELNYX_EDGE_CLI ?? join(root, ".tools/edge-v0.7.3/telnyx-edge-v0.7.3-windows-amd64/telnyx-edge.exe");

async function files(path) {
  const result = [];
  const entries = await readdir(path, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) result.push(...await files(full)); else if (entry.isFile()) result.push(full);
  }
  return result.sort();
}

async function exists(path) { try { await access(path); return true; } catch { return false; } }

const services = [];
for (const name of ["demo-crm-api", "tools-api", "context-api", "monitor-api"]) {
  let stdout;
  try {
    ({ stdout } = await execute(cli, ["deployments", name, "--json"], { timeout: 30_000, maxBuffer: 2_000_000, windowsHide: true }));
  } catch (error) {
    throw new Error("Edge CLI deployments read failed for " + name + ": " + (error.message ?? String(error)).split("\n")[0]);
  }
  let response;
  try { response = JSON.parse(stdout); }
  catch { throw new Error("Edge CLI returned non-JSON deployments output for " + name); }
  const active = response.data?.filter(row => row.active);
  if (active?.length !== 1 || active[0].deploy_status !== "deploy_ok") {
    throw new Error("Active deploy_ok release unavailable: " + name + " (active count " + (active?.length ?? 0) + ")");
  }
  const hash = createHash("sha256");
  const sources = [...await files(join(root, "shared")), ...await files(join(root, name, "src")), join(root, name, "telnyx.toml"), join(root, name, "package-lock.json")].sort();
  for (const path of sources) {
    hash.update(relative(root, path).replaceAll("\\", "/") + "\n");
    hash.update(await readFile(path));
  }
  services.push({
    name,
    revision: active[0].revision_id,
    shippedAt: active[0].shipped_at,
    runtimeImage: active[0].image,
    deployStatus: active[0].deploy_status,
    providerCommit: active[0].commit_sha || null,
    localSourceSha256: hash.digest("hex"),
    sourceScopeNote: "Hash covers shared/, <service>/src, <service>/telnyx.toml and <service>/package-lock.json only. It does not attest that the provider built identical bytes from these files.",
  });
}

let commit = null, worktreeDirty = true;
try {
  const status = (await execute("git", ["status", "--porcelain"], { cwd: root, windowsHide: true })).stdout.trim();
  worktreeDirty = Boolean(status);
  if (!worktreeDirty) commit = (await execute("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, windowsHide: true })).stdout.trim();
} catch { /* Unknown/uncommitted source is not attributed to a clean commit. */ }

const assistantPath = join(root, "config/deployed-assistant.json");
if (!await exists(assistantPath)) throw new Error("config/deployed-assistant.json not found; assistant publication state is not recorded");
const assistant = JSON.parse(await readFile(assistantPath, "utf8"));
const assistantBytes = await readFile(assistantPath, "utf8");
const monitorConfig = JSON.parse(await readFile(join(root, "config/monitor.json"), "utf8"));
if (!/^https:\/\/[a-z0-9-]+\.telnyxcompute\.com$/.test(monitorConfig.crm)) throw new Error("Invalid CRM status endpoint");
const fixtureResponse = await fetch(monitorConfig.crm + "/status", { signal: AbortSignal.timeout(8000) });
if (!fixtureResponse.ok) throw new Error("Canonical fixture status unavailable: HTTP " + fixtureResponse.status);
const fixture = await fixtureResponse.json();
if (typeof fixture.epoch !== "string" || !Number.isFinite(Date.parse(fixture.epoch))) throw new Error("Canonical fixture epoch unavailable");

const manifest = {
  recordedAt: new Date().toISOString(),
  gitCommit: commit,
  gitWorktreeDirty: worktreeDirty,
  sourceStatus: "Local source hashes describe these files. Provider revisions do not independently attest source equality. See the inline Phase 9 record.",
  node: process.version,
  edgeCli: "0.7.3",
  sdk: "0.16.1",
  services,
  assistantExportSha256: createHash("sha256").update(assistantBytes).digest("hex"),
  assistantVersion: assistant.version_id ?? assistant.version ?? null,
  fixtureEpoch: fixture.epoch,
};

await writeFile(join(root, "config/release-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
// Console output names and revisions only; no tokens, full bodies or caller data.
console.log(JSON.stringify({ written: "config/release-manifest.json", gitCommit: commit, services: services.map(s => ({ name: s.name, revision: s.revision })) }));
