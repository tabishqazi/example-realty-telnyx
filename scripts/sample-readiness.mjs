// Bounded, sanitized sampling. Reuses the protected probe; never prints raw errors.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
await mkdir(new URL("../docs/evidence/", import.meta.url), { recursive: true });
const execute = promisify(execFile), rows = [];
for (let n = 0; n < 8; n++) {
  const start = Date.now();
  const { stdout } = await execute(process.execPath, [fileURLToPath(new URL("./probe-readiness.mjs", import.meta.url)), "tools"], { timeout: 10_000, maxBuffer: 100_000, windowsHide: true });
  const row = JSON.parse(stdout); rows.push(row); console.log(JSON.stringify(row));
  if (n < 7) await setTimeout(Math.max(0, 15_000 - (Date.now() - start)));
}
const stamp = new Date().toISOString().replace(/[^0-9TZ]/g, "");
const filename = "phase-8-readiness-samples-" + stamp + ".json";
await writeFile(new URL("../docs/evidence/" + filename, import.meta.url), JSON.stringify({ kind: "bounded_read_only_samples", visualVerified: false, samples: rows }, null, 2) + "\n");
console.log(JSON.stringify({ evidence: "docs/evidence/" + filename, samples: rows.length }));
