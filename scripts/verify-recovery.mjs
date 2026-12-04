// Hosted alarm-recovery verification. One retained synthetic booking, no voice/paid inference.
// Admin reads only after dispatch: never calls a synchronous recovery tool.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
await mkdir(new URL("../docs/evidence/", import.meta.url), { recursive: true });
const sec = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const base = "https://tools-api-5531d4c9-d.telnyxcompute.com", crmBase = "https://demo-crm-api-d1c52bb8-a.telnyxcompute.com";
const assistantId = "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
let checks = 0, rpcId = 0;
function check(ok, label) { assert.ok(ok, label); checks++; console.log("PASS " + label); }
async function http(url, { method = "GET", token, body } = {}) {
  const response = await fetch(url, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const data = await response.json(); return { status: response.status, data };
}
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url"), sig = createHmac("sha256", Buffer.from(sec.mcp_token_key, "base64url")).update(body).digest("base64url");
  return body + "." + sig;
}
async function caller() {
  const suffix = randomBytes(6).toString("hex"), iid = "i_recovery_" + suffix, cid = "recovery-" + suffix;
  const init = await http(base + "/admin/inquiries/" + iid, { method: "POST", token: sec.admin_token, body: { assistantId, agentTarget: "+13642195149", callControlId: cid, channel: "phone_call", bookingEnabled: true } });
  check(init.status === 200 && init.data.source === "tools-api:admin", "test inquiry explicitly admin-created");
  const now = Math.floor(Date.now() / 1000), payload = { v: 1, iid, agt: "+13642195149", be: true, iat: now, exp: now + 3600, aud: "example-realty-mcp", aid: assistantId, cid }, token = sign(payload);
  async function tool(name, args = {}, override = token) {
    const result = await http(base + "/mcp", { method: "POST", token: override, body: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } } });
    check(result.status === 200 && result.data.jsonrpc === "2.0", name + " transport");
    if (result.data.error) return { rpcError: result.data.error.code };
    return JSON.parse(result.data.result.content[0].text);
  }
  return { iid, payload, token, tool, domain: async () => (await http(base + "/admin/inquiries/" + iid + "/domain", { token: sec.admin_token })).data };
}

const startedAt = new Date().toISOString();
const before = await http(crmBase + "/snapshot", { token: sec.crm_admin_token });
check(before.status === 200, "pre-test canonical receipts readable");
const original = before.data.visits.map(v => ({ id:v.id, operationId:v.operationId, propertyId:v.propertyId, slotId:v.slotId }));
const a = await caller();
console.log("Synthetic inquiry: "+a.iid);
await writeFile(new URL("../local-call-recovery-"+a.iid+".json",import.meta.url),JSON.stringify({inquiryId:a.iid},null,2)+"\n");
const flags = await http(base + "/reviewer/api/flags", { token: sec.admin_token });
check(flags.status === 200 && flags.data.config_ok && flags.data.booking_enabled === true, "current booking configuration enabled; not changed by test");
const search = await a.tool("search_properties", { requirements: { budget:"80 lakh", minBedrooms:2, localities:["whitefield"], possession:"ready", requiredAmenities:[] } });
check(search.outcome === "matched" && search.properties.length > 0, "guarded catalog returns matching property");
const property = search.properties[0];
let slots;
for (let offset=1;offset<=5;offset++) {
  const date=new Date(Date.now()+330*60000+offset*86400000).toISOString().slice(0,10);
  slots=await a.tool("get_visit_slots",{propertyId:property.id,date,period:"any"});
  if(slots.outcome === "available" && slots.slots.length) break;
}
check(slots?.outcome === "available" && slots.slots.length>0,"future available advisor slot found");
const proposal=await a.tool("prepare_visit",{propertyId:property.id,slotId:slots.slots[0].id,contact:{name:"Synthetic Alarm Recovery",phone:"+12025550123"}});
check(proposal.outcome === "prepared","exact proposal prepared from authoritative facts");
const current={proposalId:proposal.proposalId,proposalVersion:proposal.proposalVersion};
check((await a.tool("confirm_visit_proposal",{...current,acceptance:"accepted",utterance:"Yes, book that exact synthetic test visit"})).confirmation_status === "accepted","explicit current proposal acceptance recorded");
const faultUrl=base+"/admin/inquiries/"+a.iid+"/fault";
let operationId, receiptId, alarmElapsedMs, recovered, initialAccessCount;
try {
  const armed=await http(faultUrl,{method:"POST",token:sec.admin_token,body:{profile:"discard_booking_ack"}});
  check(armed.status === 200 && armed.data.armed === true,"isolated expiring acknowledgment-discard fault armed");
  let visible=false;
  for(let i=0;i<5;i++) {
    const read=await http(faultUrl,{token:sec.admin_token});
    if(read.data?.profile === "discard_booking_ack"){visible=true;break;}
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  check(visible,"fault is visible before committing the test booking");
  const clock=Date.now(),pending=await a.tool("create_site_visit",current);
  check(pending.status === "pending" && typeof pending.operationId === "string","discarded acknowledgment returns honestly pending");
  operationId=pending.operationId;
  const canonical=await http(crmBase+"/operations/"+operationId,{token:sec.crm_service_token});
  check(canonical.status === 200 && canonical.data.kind === "booking" && canonical.data.result.status === "confirmed","CRM already committed one original receipt");
  receiptId=canonical.data.result.visit.id;
  const first=await a.domain();initialAccessCount=first.accessCount;
  check(first.operations[operationId].state === "pending","inquiry starts unresolved despite canonical commit");
  check(!!first.operations[operationId].recovery,"durable recovery metadata persisted before caller stops");
  console.log("Waiting for native alarm; only read-only admin polling follows.");
  const until=Date.now()+90000;
  while(Date.now()<until) {
    const state=await a.domain();
    if(state.operations?.[operationId]?.state === "confirmed"){recovered=state;break;}
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  alarmElapsedMs=Date.now()-clock;
  check(!!recovered,"native alarm recovers without a subsequent caller tool request");
  check(recovered.accessCount === initialAccessCount,"no additional MCP access was used to trigger synchronous recovery");
  const op=recovered.operations[operationId];
  check(op.result?.status === "confirmed" && op.result.visit.id === receiptId,"alarm retains the original authoritative receipt");
  check(Object.keys(recovered.operations).length === 1 && op.request.operationId === operationId,"no replacement operation is created");
  check(recovered.audit.some(e=>e.operationId === operationId && /recovery|alarm/.test(e.purpose)),"durable audit records the recovery path");
  await new Promise(resolve=>setTimeout(resolve,3000));
  const stable=await a.domain();
  check(stable.operations[operationId].state === "confirmed" && stable.operations[operationId].result.visit.id === receiptId,"terminal receipt remains stable on later read");
} catch (error) {
  const latest = await a.domain().catch(() => null), meta = latest?.operations?.[operationId]?.recovery;
  await writeFile(new URL("../docs/evidence/phase-7-recovery-failure-"+Date.now()+".json",import.meta.url),JSON.stringify({startedAt,failedAt:new Date().toISOString(),checks,inquiryId:a.iid,operationId,receiptId,state:latest?.operations?.[operationId]?.state,recovery:meta ? {attempts:meta.attempts,terminal:meta.terminal,lastClassification:meta.lastClassification,lastFailure:meta.lastFailure,nextAt:meta.nextAt}:null,reason:"hosted_recovery_assertion_failed",noMcpAfterDispatch:true},null,2)+"\n");
  throw error;
} finally {
  const cleared=await http(faultUrl,{method:"POST",token:sec.admin_token,body:{profile:"off"}});
  check(cleared.status === 200 && cleared.data.armed === false,"isolated fault cleanup acknowledged");
}
const after=await http(crmBase+"/snapshot",{token:sec.crm_admin_token});
check(after.status === 200 && after.data.visits.length === before.data.visits.length+1,"exactly one retained synthetic visit was added");
check(original.every(v=>after.data.visits.some(n=>n.id===v.id && n.operationId===v.operationId && n.propertyId===v.propertyId && n.slotId===v.slotId)),"all pre-existing canonical receipts and allocations preserved");
check(after.data.visits.filter(v=>v.operationId === operationId).length === 1,"one canonical visit exists for the tested operation");
const finalFlags=await http(base+"/reviewer/api/flags",{token:sec.admin_token});
check(finalFlags.status === 200 && finalFlags.data.booking_enabled === flags.data.booking_enabled,"real booking flag unchanged");
const evidence={startedAt,finishedAt:new Date().toISOString(),checks,inquiryId:a.iid,operationId,receiptId,alarmElapsedMs,priorVisits:before.data.visits.length,finalVisits:after.data.visits.length,noMcpAfterDispatch:true,limits:["Synthetic admin-created inquiry, not voice/PSTN evidence","Lost acknowledgment is deliberately injected after real commit","No forced hosted actor restart or duplicate alarm delivery exercised","One synthetic canonical receipt retained; fixture not reset"]};
await writeFile(new URL("../docs/evidence/phase-7-alarm-recovery-"+Date.now()+".json",import.meta.url),JSON.stringify(evidence,null,2)+"\n");
console.log(`PASS ${checks} hosted recovery checks; one synthetic receipt retained; alarm recovery observed in ${alarmElapsedMs} ms`);
