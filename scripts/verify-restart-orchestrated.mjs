// Keep the restart sequence in one terminal process across tool-session interruptions.
// No paid inference, voice call, repository publication or fixture reset.
import { spawn } from "node:child_process";
import { writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const cli = process.env.TELNYX_EDGE_CLI ?? fileURLToPath(new URL("../.tools/edge-v0.7.3/telnyx-edge-v0.7.3-windows-amd64/telnyx-edge.exe", import.meta.url));
await mkdir(new URL("../.monitor/", import.meta.url), { recursive: true });
const events = [];
async function run(executable, args, seconds) {
  const started = Date.now();
  const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", chunk => process.stdout.write(chunk));
  child.stderr.on("data", chunk => process.stderr.write(chunk));
  const timer = setTimeout(() => child.kill(), seconds * 1000);
  const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  clearTimeout(timer);
  events.push({ command: executable === cli ? "native_owner_redeploy" : args.join(" "), exitCode: code, elapsedMs: Date.now() - started });
  await writeFile(new URL("../.monitor/phase7-restart-orchestration.json", import.meta.url), JSON.stringify(events, null, 2) + "\n");
  if (code !== 0) throw new Error("Restart verification stopped at " + events.at(-1).command);
}
await run(process.execPath, ["scripts/verify-lifecycle.mjs", "prepare"], 150);
await run(process.execPath, ["scripts/verify-observability.mjs", "--before"], 30);
await run(cli, ["ship", "--from-dir", "tools-api", "--timeout", "90s", "--yes"], 150);
await run(process.execPath, ["scripts/release-manifest.mjs"], 60);
await run(process.execPath, ["scripts/verify-lifecycle.mjs", "resume"], 150);
await run(process.execPath, ["scripts/verify-observability.mjs"], 60);
console.log("PASS orchestrated owner redeploy and native original-receipt recovery");
