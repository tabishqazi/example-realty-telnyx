"""Hosted archive verification. Synthetic inquiry only, no booking or voice call.

Codex-authored verification, not product implementation. Credentials stay in memory.
"""
import datetime
import hashlib
import hmac
import json
from pathlib import Path
import re
import secrets
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://tools-api-5531d4c9-d.telnyxcompute.com"
BUCKET = "example-realty-audit-5531d4c9"
REGION = "us-central-1"
HOST = REGION + ".telnyxcloudstorage.com"
SEC = json.loads((ROOT / "secrets.local.json").read_text())
KEY = tomllib.loads((Path.home() / ".telnyx-edge/config.toml").read_text())["api_key"]
ACK_FAULT = sys.argv[1:] == ["--fixture-ack"]
INSPECT = len(sys.argv) == 3 and sys.argv[1] == "--inspect" and bool(re.fullmatch(r"i_phase7test_[a-f0-9]{24}", sys.argv[2]))
if sys.argv[1:] and not ACK_FAULT and not INSPECT:
    raise SystemExit("Use --fixture-ack or --inspect with a synthetic fixture ID")
IID = sys.argv[2] if INSPECT else (("i_phase7test_" + secrets.token_hex(12)) if ACK_FAULT else ("i_archive_" + secrets.token_hex(6)))
checks = []


def check(condition, label):
    if not condition:
        raise AssertionError(label)
    checks.append(label)
    print("PASS " + label, flush=True)


def request(url, headers=None, body=None, method=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            return response.status, response.read(), response.headers
    except urllib.error.HTTPError as err:
        return err.code, err.read(), err.headers


def admin(path="", body=None, token=True, origin=True):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + SEC["admin_token"]
    if origin:
        headers["Origin"] = BASE
    status, raw, hdr = request(BASE + "/admin/inquiries/" + IID + path, headers, body)
    return status, json.loads(raw), hdr


def s3get(key, authenticated=True):
    check(bool(re.fullmatch(r"(?:audit|audit-manifests)/" + IID + r"/[0-9]+-[0-9]+-[a-f0-9]{64}\.json", key)), "object key confined to synthetic inquiry")
    path = "/" + BUCKET + "/" + urllib.parse.quote(key, safe="/")
    headers = {}
    if authenticated:
        now = datetime.datetime.now(datetime.timezone.utc)
        stamp, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
        digest = hashlib.sha256(b"").hexdigest()
        canonical = "GET\n" + path + "\n\nhost:" + HOST + "\nx-amz-content-sha256:" + digest + "\nx-amz-date:" + stamp + "\n\nhost;x-amz-content-sha256;x-amz-date\n" + digest
        scope = day + "/" + REGION + "/s3/aws4_request"
        signable = "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + hashlib.sha256(canonical.encode()).hexdigest()
        signing = ("AWS4" + "placeholder-not-a-real-key").encode()
        for item in [day, REGION, "s3", "aws4_request"]:
            signing = hmac.new(signing, item.encode(), hashlib.sha256).digest()
        signature = hmac.new(signing, signable.encode(), hashlib.sha256).hexdigest()
        headers = {"x-amz-date": stamp, "x-amz-content-sha256": digest, "Authorization": "AWS4-HMAC-SHA256 Credential=" + KEY + "/" + scope + ", SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=" + signature}
    return request("https://" + HOST + path, headers)


started = time.monotonic()
evidence = {"inquiryId": IID, "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(), "synthetic": True, "businessWrites": False, "readOnlyInspect": INSPECT, "voiceOrVisualCheck": False}
try:
    if not INSPECT:
        status, data, _ = admin(body={"assistantId": "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c", "agentTarget": "+13642195149", "callControlId": ("phase7fixture-" if ACK_FAULT else "archive-verification-") + IID, "channel": "phone_call", "bookingEnabled": True})
        check(status == 200 and data.get("source") == "tools-api:admin", "synthetic inquiry explicitly admin initialized")
        check(admin("/maintenance", token=False)[0] == 401, "maintenance denies unauthenticated reads")
        check(admin("/maintenance", body={"action": "export"}, origin=False)[0] == 403, "maintenance action rejects missing origin")
        check(admin("/maintenance", body={"action": "export", "cursor": 500})[0] == 400, "maintenance rejects client cursor injection")
        if ACK_FAULT:
            check(admin("/fixture", body={"action": "lose_archive_ack"})[0] == 200, "isolated post-upload acknowledgment deadline armed")
        status, data, hdr = admin("/maintenance", body={"action": "export"})
        check(status == 200 and data.get("accepted") is True and hdr.get("cache-control") == "no-store", "scoped export scheduled without cacheable state")
    end = time.monotonic() + 240
    domain = None
    ack_observed = False
    while time.monotonic() < end:
        status, domain, _ = admin("/domain")
        m = domain.get("maintenance", {}) if status == 200 else {}
        if m.get("archiveRetry", {}).get("lastFailure") == "put_uncertain" and m.get("archivePending", {}).get("phase") == "verify_batch" and not ack_observed:
            pending = m["archivePending"]
            upload_status, upload_bytes, _ = s3get(pending["objectKey"])
            check(upload_status == 200 and hashlib.sha256(upload_bytes).hexdigest() == pending["batchSha256"] and m.get("archiveCursor") == 0, "real upload exists with exact hash before uncertain acknowledgment recovery")
            ack_observed = True
        if m.get("archiveCursor", 0) >= 1 and not m.get("archivePending"):
            break
        if m.get("archiveOperatorReview"):
            raise AssertionError("archive entered operator review")
        time.sleep(2)
    m = (domain or {}).get("maintenance", {})
    check(m.get("archiveCursor", 0) >= 1 and not m.get("archivePending"), "native alarms commit verified audit cursor")
    if ACK_FAULT:
        check(ack_observed, "post-upload uncertain acknowledgment preserved verify phase before native recovery")
        check(admin("/fixture")[1].get("loseNextBatchAck") is False, "injected acknowledgment fault consumed durably once")
    key = m["archiveLastManifestKey"]
    status, raw_manifest, _ = s3get(key)
    check(status == 200 and hashlib.sha256(raw_manifest).hexdigest() in key, "private manifest bytes match content-addressed key")
    manifest = json.loads(raw_manifest)
    check(set(manifest) == {"schema", "inquiryId", "fromSeq", "toSeq", "sha256", "objectKey", "priorCursor", "priorManifestKey", "preparedAt"}, "manifest has only allowlisted fields")
    check(manifest["inquiryId"] == IID and manifest["fromSeq"] == 1 and manifest["priorCursor"] == 0 and manifest["priorManifestKey"] is None and manifest["toSeq"] == m["archiveCursor"], "first manifest range and cursor chain agree")
    status, raw_batch, _ = s3get(manifest["objectKey"])
    check(status == 200 and hashlib.sha256(raw_batch).hexdigest() == manifest["sha256"], "actual archived batch matches verified manifest hash")
    batch = json.loads(raw_batch)
    check(set(batch) == {"schema", "inquiryId", "fromSeq", "toSeq", "events"}, "batch has only allowlisted envelope fields")
    check(all(set(event).issubset({"seq", "at", "purpose", "outcome", "operationId", "records"}) for event in batch["events"]), "archived events exclude source detail criteria and caller fields")
    check([event["seq"] for event in batch["events"]] == list(range(manifest["fromSeq"], manifest["toSeq"] + 1)), "archived event sequence is contiguous")
    check(s3get(manifest["objectKey"], False)[0] == 403 and s3get(key, False)[0] == 403, "anonymous reads denied for actual batch and manifest")
    if not INSPECT:
        status, repeated, _ = admin("/maintenance", body={"action": "export"})
        check(status == 200 and repeated.get("accepted") is False and repeated.get("reason") == "nothing_to_archive", "repeated export does not duplicate completed work")
    status, view, hdr = admin("/maintenance")
    serialized = json.dumps(view)
    check(status == 200 and hdr.get("cache-control") == "no-store" and not any(term in serialized for term in ["objectKey", "sha256", "batchContent", "manifestContent", "contact", "phone", "callControlId"]), "maintenance projection excludes privileged archive and caller material")
    evidence.update({"passed": True, "checks": len(checks), "cursor": m["archiveCursor"], "batchSha256": manifest["sha256"], "elapsedMs": round((time.monotonic() - started) * 1000), "anonymousBatchAndManifestStatus": 403, "postUploadAckFault": ACK_FAULT, "uncertainPutObserved": ack_observed, "limits": ["No forced process restart or duplicate handler delivery in this script", "No naturally aged retention data or voice/visual acceptance"]})
except Exception:
    evidence.update({"passed": False, "checks": len(checks), "failure": "hosted_archive_verification_failed"})
    raise
finally:
    destination = ROOT / "docs/evidence" / ("phase-7-hosted-archive-" + str(int(time.time() * 1000)) + ".json")
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(evidence, indent=2) + "\n")
