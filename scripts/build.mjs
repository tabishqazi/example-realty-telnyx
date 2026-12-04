import { build } from "esbuild";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const services = ["demo-crm-api", "tools-api", "context-api", "monitor-api"];
let failed = false;
for (const service of services) {
  try {
    await build({ absWorkingDir: root, entryPoints: [service + "/src/index.ts"], outfile: "dist/" + service + "/index.mjs", bundle: true, platform: "node", format: "esm", target: "es2022", logLevel: "warning" });
    console.log("Built " + service);
  } catch (error) {
    // esbuild prints its own diagnostics; never print environment or secrets.
    failed = true;
    console.error("build.mjs: " + service + " failed");
  }
}
if (failed) process.exit(1);
const manifest = { recordedAt: new Date().toISOString(), services: services.map(name => "dist/" + name + "/index.mjs") };
console.log(JSON.stringify(manifest));
