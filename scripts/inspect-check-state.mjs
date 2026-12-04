// Protected, read-only summary of a synthetic verification inquiry. No raw state output.
import { readFile } from "node:fs/promises";
const id = process.argv[2];
if (!id || !/^i_[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error("Provide a valid inquiry ID");
const secrets = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const base = "https://tools-api-5531d4c9-d.telnyxcompute.com";
async function get(path) {
  const response = await fetch(base + path, { headers: { authorization: "Bearer " + secrets.admin_token }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Protected diagnostic unavailable: HTTP " + response.status);
  return response.json();
}
const [flags, state, fault] = await Promise.all([get("/reviewer/api/flags"), get("/admin/inquiries/" + id + "/domain"), get("/admin/inquiries/" + id + "/fault")]);
console.log(JSON.stringify({ inquiryId: id, flags: { booking_enabled: flags.booking_enabled, config_ok: flags.config_ok }, initialized: state.initialized, stage: state.stage, operations: Object.keys(state.operations ?? {}), auditTail: (state.audit ?? []).slice(-3).map(e => ({ seq: e.seq, purpose: e.purpose, outcome: e.outcome, detail: e.purpose === "policy-rejected" ? e.detail : undefined })), fault: { profile: fault?.profile ?? null, expiresAt: fault?.expiresAt ?? null } }, null, 2));
