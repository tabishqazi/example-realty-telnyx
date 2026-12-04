// Fixed commands only. No hosted mutations or paid inference in local/CI checks.
// Runs five typechecks, the local suite, then four esbuild bundles.
// Fails fast on the first non-zero exit. Never invokes hosted services.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const shell = process.platform === "win32";

// Best-effort Node version note. Do not fail on a patch mismatch here; the
// workflow pins 22.19.0 exactly and verify-clean inherits that environment.
const node = process.versions.node;
const [major, minor] = (node ?? "").split(".").map(Number);
if (!node || major < 22 || (major === 22 && minor < 19)) {
  console.error("check.mjs: unsupported Node " + (node || "unknown") + "; require Node >= 22.19, CI pins 22.19.0");
  process.exit(1);
}

const commands = [
  ["run", "typecheck"],
  ["--prefix", "demo-crm-api", "run", "typecheck"],
  ["--prefix", "tools-api", "run", "typecheck"],
  ["--prefix", "context-api", "run", "typecheck"],
  ["--prefix", "monitor-api", "run", "typecheck"],
  ["test", "--", "--silent"],
  ["run", "build"],
];

for (let i = 0; i < commands.length; i += 1) {
  const args = commands[i];
  const label = args.join(" ");
  const result = spawnSync(npm, args, { cwd: root, stdio: "inherit", shell });
  if (result.error) {
    console.error("check.mjs: failed to spawn: " + label + " (" + result.error.message + ")");
    process.exit(1);
  }
  if (typeof result.status !== "number" || result.status !== 0) {
    console.error("check.mjs: step " + (i + 1) + "/" + commands.length + " failed: " + label + " (status=" + String(result.status) + ")");
    process.exit(1);
  }
}
