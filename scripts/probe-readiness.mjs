// Read-only sanitized readiness diagnostics. No raw errors, snapshots or contacts.
import { readFile } from "node:fs/promises";
const config = JSON.parse(await readFile(new URL("../config/monitor.json", import.meta.url), "utf8"));
const secrets = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const only = process.argv[2];
if (only && !["context", "tools", "flags", "crm"].includes(only)) throw new Error("Select context, tools, flags or crm");
const rows = await Promise.all([...["context", "tools"].map(name => ({ name, url: config[name] + "/admin/probe", token: secrets.admin_token })), { name: "flags", url: config.tools + "/reviewer/api/flags", token: secrets.admin_token }, { name: "crm", url: config.crm + "/health/ready", token: secrets.crm_service_token }].filter(target => !only || target.name === only).map(async target => {
  try {
    const response = await fetch(target.url, { headers: { authorization: "Bearer " + target.token }, signal: AbortSignal.timeout(6000) });
    const data = await response.json().catch(() => ({}));
    const dependencies = {};
    for (const key of ["kv", "inquiryActor", "authenticatedCrm"]) if (["pending", "ok", "unavailable", "malformed"].includes(data.dependencies?.[key])) dependencies[key] = data.dependencies[key];
    const dependencyErrors = {};
    for (const [key, value] of Object.entries({ ...(data.dependencyErrors ?? {}), ...(data.dependencyError ? { kv: data.dependencyError } : {}) })) {
      if (!["kv", "inquiryActor", "authenticatedCrm", "shared_actor"].includes(key) || !value || !["deadline", "upstream_http", "invalid_json", "unavailable", "invalid_config"].includes(value.code)) continue;
      dependencyErrors[key] = { code: value.code, ...(Number.isInteger(value.upstreamStatus) && value.upstreamStatus >= 400 && value.upstreamStatus <= 599 ? { upstreamStatus: value.upstreamStatus } : {}) };
    }
    return { name: target.name, status: response.status, ...(target.name === "flags" ? { configOk: data.config_ok === true, bookingEnabled: data.booking_enabled === true } : { ready: data.ready === true }), dependencies, dependencyErrors };
  } catch { return { name: target.name, status: null, ready: false, reason: "probe_transport_failure" }; }
}));
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), probes: rows }, null, 2));
