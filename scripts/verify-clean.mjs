// Verify a clean isolated build of an explicit allowlist of local source,
// config, build and test files. Creates a strictly-bounded directory under
// .verification/, copies ONLY the explicit allowlist, installs dependencies
// with npm ci in the root and four services, then runs the same check.mjs.
//
// Security and trust guarantees:
//  - Never copies secrets.local.json, .env*, auth stores, .opencode, .monitor,
//    caller files, .git or node_modules.
//  - No recursive delete anywhere. The previous isolated directory (if any)
//    is left in place by using a timestamped subdirectory.
//  - Uses Windows npm.cmd and Unix npm without shell interpolation of arbitrary
//    data. All spawn args are arrays; shell is only enabled on Windows because
//    npm.cmd requires it, and the only argument is the literal "ci"/"run check".
//
// Codex runs this; do not run it from inside this file. On any failed install or
// check the isolated directory is preserved for inspection and the script
// exits non-zero.
import { spawnSync } from "node:child_process";
import { copyFile as copyRegularFile, mkdir, mkdtemp, writeFile, lstat, realpath } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const stamp = new Date().toISOString().replace(/[^0-9]/g, "");
const base = join(root, ".verification");
await mkdir(base, { recursive: true });
const rootReal = await realpath(root), baseReal = await realpath(base);
const baseRelative = relative(rootReal, baseReal);
if (!baseRelative || baseRelative.startsWith("..") || isAbsolute(baseRelative)) throw new Error("Verification directory must resolve inside the project");
const target = await mkdtemp(join(baseReal, "clean-"));

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const shell = process.platform === "win32";

// Explicit allowlist. These are the only files copied. To add a file, edit
// this list. Globs are intentionally avoided so the set is auditable.
const allowlist = [
  // Root manifests, lockfiles, configs.
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "vitest.config.ts",
  // Scripts that check.mjs invokes, plus this verifier's neighbor manifest.
  "scripts/check.mjs",
  "scripts/build.mjs",
  "scripts/verify-clean.mjs",
  "scripts/monitor.mjs",
  "shared/monitor-core.ts",
  "shared/monitor-probe.ts",
  // CI and ignore are repo metadata; included so the isolated tree is a
  // faithful checkout of declared repository behavior.
  ".github/workflows/check.yml",
  ".gitignore",
  // Example secret template, never real secrets.
  "config/secrets.example.json",
  // Deployed assistant export (publication evidence), no tokens.
  "config/deployed-assistant.json",
  "config/monitor.json",
  // Shared modules referenced by services and tests.
  "shared/auth.ts",
  "shared/encrypt.ts",
  "shared/token.ts",
  "shared/types.ts",
  "shared/identity.ts",
  "shared/webhook.ts",
  "shared/platform.ts",
  "shared/observability.ts",
  "shared/json-rpc.ts",
  "shared/tool-definitions.ts",
  "shared/inquiry-state.ts",
  "shared/booking-recovery.ts",
  "shared/deadline.ts",
  "shared/dependency-failure.ts",
  "shared/hosted-assert.ts",
  "shared/voice-workflow.ts",
  "shared/audit-export.ts",
  "shared/audit-maintenance.ts",
  "shared/domain/catalog.ts",
  "shared/domain/contracts.ts",
  "shared/domain/crm.ts",
  "shared/domain/money.ts",
  "shared/domain/proposals.ts",
  // Tests.
  "tests/auth.test.ts",
  "tests/context.test.ts",
  "tests/crm-actor.test.ts",
  "tests/crm.test.ts",
  "tests/domain-tools.test.ts",
  "tests/domain.test.ts",
  "tests/encrypt.test.ts",
  "tests/hosted-assert.test.ts",
  "tests/identity.test.ts",
  "tests/inquiry-state.test.ts",
  "tests/booking-recovery.test.ts",
  "tests/json-rpc.test.ts",
  "tests/money.test.ts",
  "tests/observability.test.ts",
  "tests/monitor-ui.test.ts",
  "tests/hosted-monitor.test.ts",
  "tests/reviewer-ui.test.ts",
  "tests/reviewer.test.ts",
  "tests/token.test.ts",
  "tests/voice-workflow.test.ts",
  "tests/webhook.test.ts",
  "tests/audit-export.test.ts",
  "tests/audit-export-boundary.test.ts",
  "tests/audit-maintenance.test.ts",
  "tests/callback-recovery.test.ts",
];

for (const service of ["demo-crm-api", "tools-api", "context-api", "monitor-api"]) {
  allowlist.push(
    service + "/package.json",
    service + "/package-lock.json",
    service + "/tsconfig.json",
    service + "/telnyx.toml",
  );
}
for (const file of [
  "monitor-api/src/index.ts",
  "monitor-api/src/page.ts",
  "tools-api/src/index.ts",
  "tools-api/src/inquiry-actor.ts",
  "tools-api/src/domain-tools.ts",
  "tools-api/src/reviewer-handlers.ts",
  "tools-api/src/reviewer-projection.ts",
  "tools-api/src/reviewer-ui.ts",
  "tools-api/src/operational-status.ts",
  "demo-crm-api/src/index.ts",
  "demo-crm-api/src/demo-crm-actor.ts",
  "context-api/src/index.ts",
]) {
  allowlist.push(file);
}

// Explicit denylist. If any of these would be added later, refuse.
const denylist = [
  "secrets.local.json",
  ".env",
  ".env.local",
  ".env.production",
  "auth.json",
  ".opencode",
  ".monitor",
  ".git",
  "node_modules",
];

async function copyFile(rel) {
  const src = join(root, rel);
  const dst = join(target, rel);
  const srcRelative = relative(root, src), dstRelative = relative(target, dst);
  if (!srcRelative || srcRelative.startsWith("..") || isAbsolute(srcRelative) || !dstRelative || dstRelative.startsWith("..") || isAbsolute(dstRelative)) throw new Error("Invalid allowlist path");
  const stat = await lstat(src).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error("Allowlist entry must be a regular file: " + rel);
  await mkdir(join(dst, ".."), { recursive: true });
  await copyRegularFile(src, dst);
}

function run(label, args, cwd) {
  const result = spawnSync(npm, args, { cwd, stdio: "inherit", shell });
  if (result.error) {
    console.error("verify-clean: " + label + " failed to spawn (" + result.error.message + ")");
    process.exit(1);
  }
  if (typeof result.status !== "number" || result.status !== 0) {
    console.error("verify-clean: " + label + " failed (status=" + String(result.status) + ")");
    console.error("verify-clean: isolated directory preserved for inspection: " + target);
    process.exit(1);
  }
}

// Sanity check: the denylist must not appear in the allowlist.
for (const d of denylist) {
  if (allowlist.some(a => a === d || a.startsWith(d + "/"))) {
    console.error("verify-clean: allowlist must not include denylisted path: " + d);
    process.exit(1);
  }
}

console.log("verify-clean: creating " + target);
await mkdir(target, { recursive: true });

// Copy allowlist only.
for (const rel of allowlist) {
  await copyFile(rel);
}
console.log("verify-clean: copied " + allowlist.length + " allowlist entries");

// Sanity check the isolated tree never contains a denylisted path by reading
// the allowlist back and refusing any accidental entry. This is a static
// check on the allowlist, not a filesystem scan.
const copiedIndex = JSON.stringify(allowlist);
for (const d of denylist) {
  if (copiedIndex.includes('"' + d + '"')) {
    console.error("verify-clean: internal error, denylisted entry copied: " + d);
    process.exit(1);
  }
}

// Install dependencies in the isolated tree only.
console.log("verify-clean: npm ci (root)");
run("npm ci (root)", ["ci"], target);
for (const service of ["demo-crm-api", "tools-api", "context-api", "monitor-api"]) {
  console.log("verify-clean: npm ci (" + service + ")");
  run("npm ci (" + service + ")", ["--prefix", service, "ci"], target);
}

// Write a marker so a reviewer can find the source root inside the tree.
await writeFile(join(target, "VERIFY-CLEAN-README.txt"),
  "Isolated clean verification tree created by scripts/verify-clean.mjs.\n" +
  "Source allowlist: " + allowlist.length + " entries. No secrets, env, auth store, .opencode, .monitor, .git or node_modules were copied.\n" +
  "Created at: " + stamp + "\n",
);

// Run the same check pipeline used by CI.
console.log("verify-clean: npm run check");
run("npm run check", ["run", "check"], target);

console.log("verify-clean: PASS");
console.log("verify-clean: isolated directory preserved for inspection: " + target);
