# Example Realty Voice Assistant

[![Check](https://github.com/tabishqazi/example-realty-telnyx/actions/workflows/check.yml/badge.svg)](https://github.com/tabishqazi/example-realty-telnyx/actions/workflows/check.yml)

A Telnyx voice assistant that helps callers find a Bengaluru property, ask questions and arrange a site visit. A reviewer workspace exposes the same catalog, calendar, callback receipts and source evidence used by the assistant.

The catalog is fictional. Authentication, state persistence, shared booking capacity, HTTP dependencies, receipts and failure handling run against deployed Telnyx services.

**Current status:** the application and native workflow are published. A user-reported phone call is correlated with a confirmed CRM receipt, native Exact proposal/Agreement and successful hangup. Local and hosted API checks pass. Full exception/routing, the latest availability update and visual acceptance remain separately scoped. See [verification and remaining work](#verification-and-remaining-work) before treating this as a completed production release.

## Contents

- [Try the assistant](#try-the-assistant)
- [What the application does](#what-the-application-does)
- [Architecture](#architecture)
- [Technology choices](#technology-choices)
- [Native conversation workflow](#native-conversation-workflow)
- [Booking correctness and failure handling](#booking-correctness-and-failure-handling)
- [State, storage and background work](#state-storage-and-background-work)
- [MCP tools and HTTP APIs](#mcp-tools-and-http-apis)
- [CRM reviewer workspace](#crm-reviewer-workspace)
- [Security and data handling](#security-and-data-handling)
- [Monitoring and debugging](#monitoring-and-debugging)
- [Implementation plan](#implementation-plan)
- [Repository layout](#repository-layout)
- [Install and run checks](#install-and-run-checks)
- [Deploying to Telnyx](#deploying-to-telnyx)
- [Verification and remaining work](#verification-and-remaining-work)

## Try the assistant

| Entry point | URL or number | Access and status |
|---|---|---|
| Voice number | **+1 364 219 5149** | Active and assigned. A successful user phone journey is correlated with one CRM receipt; full exception acceptance remains open. |
| Service monitor | [Open monitor](https://monitor-api-6e471f2d-f.telnyxcompute.com) | Dedicated read-only token shared privately; hosted API checks pass, visual inspection pending |
| CRM reviewer | [Open workspace](https://tools-api-5531d4c9-d.telnyxcompute.com/ui) | Shared demo admin token supplied privately |
| MCP server | [Public MCP endpoint](https://tools-api-5531d4c9-d.telnyxcompute.com/mcp) | HTTP POST/JSON-RPC; public discovery, authenticated business calls |
| Context service | [context-api](https://context-api-9fcda019-5.telnyxcompute.com) | Public service information; signed call initialization |
| Tools service | [tools-api](https://tools-api-5531d4c9-d.telnyxcompute.com) | MCP server, reviewer workspace and inquiry orchestration |
| CRM service | [demo-crm-api](https://demo-crm-api-d1c52bb8-a.telnyxcompute.com) | Public service information; protected catalog and business APIs |

All four Edge Functions are publicly deployed with `telnyx-edge ship`. The AI Assistant is published separately through the Telnyx Assistants API. GitHub holds the source and CI workflow; it does not host the voice service or replace the Telnyx deployment.

For browser testing, an account member can open the [Telnyx Portal](https://portal.telnyx.com), select **AI Assistants → Example Realty**, and start the browser voice test. Assistant ID: `assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c`. Allow microphone access, unmute and use headphones. Browser and phone-call evidence are recorded separately; the verification section summarizes the latest phone result.

### Suggested caller journey

1. Say: "I want a two-bedroom property in Whitefield, within eighty lakh rupees."
2. If asked about readiness, say "both ready-to-move and under construction." Both is valid. The current Whitefield property matching these constraints is ready-to-move; the assistant should not invent another category.
3. Ask about parking, accessibility or another amenity. Unknown facts should be identified as unverified.
4. Ask for a visit on a future weekday, or ask for the first available date. Choose a returned available time. The CRM keeps thirty upcoming business dates, roughly six weeks, and can suggest a later date when the requested one is full.
5. Supply fictional name/contact details and listen to the exact property, absolute date, time, timezone and contact readback.
6. Explicitly accept that proposal to book, or decline if another test booking is undesirable.
7. A confirmed receipt permits a booking announcement. A pending result remains unconfirmed. Say goodbye and verify actual call termination.

A callback is an optional recorded request, not a live transfer, sent message or proof that an advisor has called. Existing visits are not cancelled or rescheduled by this demo; changes are referred through a linked callback.

## What the application does

- Searches eight synthetic properties across five Bengaluru localities using budget, minimum bedrooms, locality, readiness and amenity constraints.
- Answers property questions from returned facts, including explicit unknown amenity values.
- Checks one shared advisor calendar, using 30-minute visits and `Asia/Kolkata` presentation. Availability/snapshot reads maintain thirty upcoming business dates without reopening occupied slots.
- Separates selecting a property, checking availability, preparing a proposal, accepting it and committing a booking.
- Preserves the original operation when a write acknowledgment is lost.
- Records idempotent advisor callback requests and shows their receipts separately from visits.
- Exposes source records, versions, decisions and operation outcomes to an authenticated reviewer.
- Uses background actor alarms for bounded receipt lookup, sanitized private audit export and protected audit-prefix retention.

The initial scope is one fictional agency, one advisor, English and INR. There is no general CRM replacement, live property marketplace, outbound campaign, payment flow or custom media stack.

## Architecture

```mermaid
flowchart TD
  Caller[Phone caller or Portal browser] --> Assistant[Telnyx AI Assistant and native workflow]
  Assistant --> Context[context-api: signed initialization]
  Context --> KV[(Telnyx KV: configuration and flags)]
  Context --> Inquiry[(InquiryActor: one call)]
  Context --> Credential[Encrypted call-scoped MCP credential]
  Credential --> Assistant
  Assistant --> Tools[tools-api: MCP and guarded orchestration]
  Tools --> Inquiry
  Tools --> CRM[demo-crm-api: authenticated CRM boundary]
  CRM --> Authority[(DemoCRMActor: catalog, capacity and receipts)]
  Inquiry --> Archive[(Private object storage: sanitized audit)]
  Reviewer[CRM reviewer browser] --> Tools
  HostedMonitor[monitor-api: protected supervised dashboard] --> Context
  HostedMonitor --> Tools
  HostedMonitor --> CRM
  ExternalMonitor[Optional independent laptop monitor] --> Context
  ExternalMonitor --> Tools
  ExternalMonitor --> CRM
```

### Service responsibilities

| Component | Owns or performs | Why it lives here |
|---|---|---|
| `context-api` | Raw-body signature verification, call identity, configuration, inquiry initialization and credential preparation | Establishes trusted context before business tools run |
| `tools-api` | Nine MCP tools, `InquiryActor` implementation, orchestration, reviewer UI/proxy and operational endpoints | Keeps assistant integration and call-specific policy together |
| `demo-crm-api` | `DemoCRMActor`, property facts, advisor capacity, visits, callbacks and canonical receipts | Provides one independent business authority behind a real HTTP boundary |
| `monitor-api` | Protected read-only dashboard, five fixed dependency probes and server-side credential handling | Gives reviewers a hosted observability URL without replacing a working voice service; polling/history are supervised per browser tab |
| `InquiryActor` | Requirements/version, sourced choices, proposal, acceptance observation, immutable operation references and call audit | Single-threaded per-call state prevents competing updates from silently reusing old consent |
| `DemoCRMActor` | Agency catalog, shared advisor calendar and atomic business mutations | Serializes capacity checks and receipt creation across callers and properties |
| KV | Validated configuration, booking flag and expiring inquiry-scoped test controls | Suitable for small shared settings; not used as the booking database |
| Private object storage | Immutable sanitized audit batches and manifests | Moves historical audit material out of the live inquiry while retaining verified export boundaries |

`tools-api` owns the inquiry class. `context-api` references that shared actor type and does not deploy a competing implementation. The reviewer and inquiry never maintain a second authoritative calendar.

## Technology choices

| Technology | Where it is used | Why it was chosen and its limits |
|---|---|---|
| Telnyx AI Assistants | Managed voice session, tool execution and native workflow | Keeps telephony, speech and the conversation graph on the platform |
| Native Conversation Workflows | Focused stages, exact Speak readback, conditional branches and terminal hangup | Makes the journey inspectable; actual spoken routing still requires manual acceptance |
| `zai-org/GLM-5.3-Flash` | Current assistant language model on Telnyx | Current response-latency candidate; selection alone does not prove an improvement or equivalent accuracy |
| Deepgram Flux, English | Managed speech recognition | Separates speech recognition from the assistant model and business backend |
| Telnyx Ultra voice | Managed speech synthesis | Uses the assistant's configured Telnyx voice; the exact voice identifier is in the exported configuration |
| Telnyx Edge Functions | Four public TypeScript services | Provides deployed HTTP boundaries, secrets and runtime bindings |
| Telnyx Stateful Actors | One inquiry per call and one CRM owner per agency | Applies serialized durable state where entity ownership and atomic transitions matter |
| Telnyx KV | Shared flags/configuration and temporary controls | Small configuration workload, with bounded reads and conservative failure behavior |
| Telnyx private object storage | Audit batches/manifests | Private historical audit storage, separate from canonical business receipts |
| MCP over HTTP/JSON-RPC 2.0 | Assistant-to-tools interface | Provides explicit schemas and custom capabilities outside the voice prompt |
| TypeScript and ESM | Services, domain contracts and tests | Makes state shapes and boundaries explicit while retaining runtime validation for external input |
| HTML, CSS and JavaScript | Reviewer workspace served by `tools-api` | Avoids a separate frontend service/build for this bounded demo; no React application is required |
| Node 22.19.0 | Local tooling and CI | Pins the tested build/check environment; this is not an assertion about the managed runtime's internal Node version |
| Edge CLI 0.7.3 / SDK 0.16.1 | Deployment and runtime integration | Records the versions used for the current bindings and deployment procedures |
| esbuild 0.28.2 | Four service bundles | Bundles each function's imported module graph for deployment |
| Vitest 5.1.2 / Vite 8.4.1 | Local test execution and transformation | Tests domain behavior, adapters, state boundaries, UI logic and failure handling |
| GitHub Actions | Install, typecheck, test and build on pushes/PRs | Reproduces the checks without production credentials; does not automatically publish Telnyx changes |

### Deliberate design choices

- **Structured search:** eight structured properties need exact filtering and explicit unknowns. A vector database or RAG layer would add complexity without improving this workload.
- **A separate CRM HTTP service:** makes deadlines, upstream errors and uncertain acknowledgments real integration concerns. The assistant cannot bypass the authority through UI state.
- **One agency actor:** gives this demo an atomic shared calendar. It is a bounded design, not an enterprise throughput claim.
- **Server-side money parsing:** budget phrases such as "seventy-five lakh" are converted deterministically to integer INR paise. The model does not multiply or divide money values.
- **A small protected reviewer:** serves the necessary catalog, calendar and audit views without introducing a second business store or an unrelated frontend framework.
- **Hosted supervised monitoring:** a separate Edge Function serves the protected dashboard and executes fixed read-only probes. Browser polling/history require an open tab and share Telnyx's failure domain. The optional independent laptop monitor remains available for checks from outside the provider.

## Native conversation workflow

The published graph contains **14 explicitly positioned nodes and 34 edges**. The intended main journey is:

```text
Welcome → Verification → Discovery → Property selection → Visit planning
        → Exact proposal → Agreement → Booking → Result
```

| Stage | Node type | Responsibility |
|---|---|---|
| Welcome | Speak | Delivers the configured greeting |
| Verification | Prompt, replacement instructions | Runs the silent service check and takes the current-result-backed Discovery transition |
| Discovery | Prompt | Builds complete current constraints and handles no-match versus dependency failure |
| Property selection | Prompt | Discusses sourced properties/details and identifies the selected property |
| Visit planning | Prompt | Checks returned slots, collects/read-backs contact and prepares a proposal |
| Exact proposal | Speak | Reads `prepare_visit.summary` verbatim and asks whether to book that exact visit |
| Agreement | Prompt | Records the caller's actual response against the current proposal ID/version |
| Booking | Prompt | Dispatches the accepted proposal and handles confirmed, rejected or pending results |
| Result | Prompt | Announces only the authoritative receipt and handles follow-up questions |

Separate branches handle unavailable service, pending recovery and acknowledged callbacks. Closing uses a Goodbye Speak node followed by the shared hangup Tool node.

Most prompts append the assistant's global policies. Verification uses a focused replacement prompt with explicit safety rules because a previous call stayed there while executing later-stage work. A later phone trace confirmed departure from Verification and passage through Exact proposal and Agreement; native Booking/Result responsibilities remain a separate refinement.

Structured variable comparisons handle service/search/booking outcomes. LLM conditions handle caller intent and transitions that depend on the current exchange. Speak nodes have deterministic delivery; they do not ask the model to paraphrase the exact proposal.

**Tool-scoping limitation:** the nine MCP tools are attached globally to the assistant. Node instructions specify intended responsibilities, but the verified API configuration does not establish a per-node MCP tool-name allowlist. `tools_mode` or shared-tool IDs are not treated as proof that individual MCP tools are hidden. Backend authorization, current-proposal and receipt checks remain mandatory.

## Booking correctness and failure handling

### From a search to a confirmed visit

1. The backend normalizes the complete requirements and stores their version.
2. CRM results are validated against every hard filter. Source access is audited before facts are exposed.
3. Availability returns actual advisor slots. Reading a slot does not reserve it.
4. Preparation binds the property, versions, slot, contact and requirements into an expiring proposal. The default lifetime is five minutes, capped by the slot start.
5. The exact proposal must be read back before explicit acceptance of that proposal/version.
6. The inquiry persists an immutable dispatch claim with a stable operation ID before the CRM write.
7. The CRM atomically rechecks property/slot versions and shared advisor capacity, then stores allocation, visit, operation receipt and audit in one transition.
8. Only the matching authoritative confirmed receipt permits announcing a booking.

Changing material requirements or contact invalidates the earlier proposal/acceptance. A broad "what do you have?" cannot silently remove a budget or locality constraint. Explicitly asking for both readiness categories maps to `possession: null`; broadening an earlier readiness restriction requires the named permitted field and the caller's actual change utterance.

### Outcomes and recovery

| Situation | Behavior |
|---|---|
| No matching inventory | Explain the constraint conflict and ask what the caller wants to change |
| Unknown amenity | State that it is unverified; do not invent a positive answer |
| Search dependency failure | Keep the same constraints, offer an identical retry or optional callback, and retain safe diagnostic classification |
| Temporary CRM read error | Read attempts have a three-second deadline including JSON consumption, with at most one extra attempt per tool invocation. Business-write deadlines remain 1.8 seconds; actual failures can take longer to report than the former shorter read limit. |
| Ambiguous or rejected proposal | No booking; clarify or prepare a new proposal after the requested change |
| Slot taken or facts changed | Reject the stale choice and obtain fresh availability and acceptance. If a requested date is full, offer a source-backed later date and check its actual slots after the caller agrees. |
| Lost booking acknowledgment | Return pending, retain the original operation and reconcile its receipt |
| Identical operation replay | Return the original result without another logical allocation |
| Same operation ID, different content | Reject the conflict |
| Booking disabled or configuration unavailable | Stop new booking dispatch; do not mislabel an unavailable setting as a known disabled flag |
| Callback acknowledged | Record one request and expose its receipt; do not claim human delivery |
| Recovery exhausted | Preserve the uncertainty and surface operator review |

The read retry policy never automatically resends booking or callback POSTs. Explicit caller-driven reconciliation retains the same immutable operation; native alarm recovery is lookup-only.

## State, storage and background work

### What is stored where

| Store | Data | Deliberately excluded |
|---|---|---|
| InquiryActor | Call binding, requirements/version, sourced records, proposal, confirmation observation, operations, callback recovery and audit state | A competing calendar or cross-call caller-history database |
| DemoCRMActor | Catalog, advisor slots, canonical visits/callbacks, original operation receipts and mutation audit | Browser-owned booking truth |
| KV `CONFIG` | Agency/timezone settings, `booking_enabled` and expiring inquiry-scoped fault controls | Contact database, booking transactions or durable operation receipts |
| Private `AUDIT_ARCHIVE` binding | Sanitized immutable batches, manifests and verified export ranges | Raw contacts, caller utterances, callback reasons, recordings or credentials |
| Reviewer browser | Masked current view and in-memory authentication | Durable booking state or credentials in URL/local storage |

### Calendar and background policies

The CRM extends a rolling thirty-business-day horizon when availability or a reviewer snapshot is read. It preserves every existing slot ID, version, occupancy and receipt, and skips intervals overlapping preserved capacity. Weekends are excluded; a production holiday calendar is outside this fictional demo. The calendar has a 1,000-slot bound and never deletes history to make room. The reviewer defaults to future rows, shows the number/first opening, and keeps old visit receipts visible.

- Booking and callback receipt lookup first becomes due after fifteen seconds, with exponential backoff, up to five attempts and a fifteen-minute age limit.
- Those alarms query the original receipt. They do not place another booking or callback.
- Audit export is armed after a thirty-second quiet period and prepares at most one hundred events per batch.
- Frozen batch/manifest bytes are reused on retry. Durable cursors advance only after uploaded content is verified.
- Archive work is bounded by twenty-four attempts and thirty minutes before operator review.
- Audit-prefix retention applies after seven days, keeps at least twenty recent events, and protects unresolved/unverified work. It does not delete canonical CRM receipts.

The demo has explicit storage limits: up to 200 CRM mutations, 2,000 CRM audit events and a bounded inquiry audit. Capacity errors are surfaced; in-place resets do not erase receipts. Receipt recovery and retention were checked separately from process-restart acceptance; an unchanged redeploy did not prove forced worker replacement.

## MCP tools and HTTP APIs

### Nine assistant tools

| Tool | Purpose | Important boundary |
|---|---|---|
| `get_service_status` | Check initialized service access and booking configuration | Scoped credential required |
| `search_properties` | Search complete current requirements | Preserves hard filters and audits explicit broadening |
| `get_property_details` | Read selected source-backed facts | Unknown remains unknown |
| `get_visit_slots` | Return available advisor slots | A read is not a reservation |
| `prepare_visit` | Create an exact versioned proposal | Does not book |
| `confirm_visit_proposal` | Record accepted/rejected/ambiguous response | Requires the current proposal ID/version and actual utterance |
| `create_site_visit` | Commit the accepted proposal | Rechecks authority, capacity and flags |
| `get_visit_operation_status` | Reconcile an uncertain original operation | Cannot query another call's operation |
| `request_advisor_callback` | Record a requested callback | Acknowledged receipt required before claiming success |

Public discovery, without any booking or credential:

```bash
curl --request POST 'https://tools-api-5531d4c9-d.telnyxcompute.com/mcp' \
  --header 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Business tool calls require the expiring per-call credential. Inspect JSON-RPC content as well as HTTP status: an unauthorized call can return HTTP 200 with error `-32001`.

### Main HTTP surfaces

| Service | Endpoint | Access |
|---|---|---|
| All three functions | `GET /health/live` | Public process liveness |
| All three functions | `GET /health/ready` | Protected dependency readiness |
| Context | `POST /init` | Valid signed Telnyx call initialization |
| Tools | `POST /mcp` | Public schemas; scoped business operations |
| Tools | `GET /ui` | Public sign-in shell |
| Tools | `/reviewer/api/*` | Shared demo admin session, masked server projections |
| Tools | `/admin/inquiries/:id` and `/admin/observability` | Protected diagnostics; raw privileged views must remain private |
| CRM | `POST /properties`, `GET /properties/:id`, `GET /slots` | Authenticated source reads |
| CRM | `POST /bookings`, `POST /callbacks`, `GET /operations/:id` | Authenticated authoritative business boundary |
| CRM | `GET /snapshot` | Admin-only raw snapshot, including contact data |

The business APIs are not intended to be called directly by an anonymous browser. Each service's source defines its complete route contract; deployment bindings are described below and in its `telnyx.toml`.

## CRM reviewer workspace

Open the [reviewer](https://tools-api-5531d4c9-d.telnyxcompute.com/ui) and enter the demo admin token privately. The UI retains it only in memory and authenticated requests.

- **Properties:** the same catalog the assistant searches, with source versions, INR prices, readiness and update times.
- **Calendar:** shared advisor availability, confirmed visit receipts and Advisor callback requests. Callback rows are distinct from visits and sorted newest first. The slots table shows future dates in chronological order with a bounded scroll region and an upcoming-openings summary; existing booked times remain occupied.
- **Audit:** load an actual inquiry ID to inspect requirements, proposal state, operations and source decisions.

Contacts are masked to a first initial and last four phone digits. Raw caller utterances, callback reasons and request hashes are excluded from reviewer responses. The UI uses safe text rendering, marks stale/degraded sources, retains the last successful records and clears private view state on sign-out.

This workspace uses shared challenge-admin access. It is not production SSO, tenant isolation or a separate read-only reviewer role. Visual/responsive/keyboard acceptance remains a manual check.

## Security and data handling

- Verify Telnyx Ed25519 initialization signatures against the raw body and validate the expected assistant/call identity.
- Prepare an encrypted credential bound to the inquiry, assistant, call, audience, target, expiry and allowed booking context.
- Obtain scope from that credential, not model-supplied IDs. Deny cross-call operation access and unknown authority fields.
- Require fresh source versions, an exact current proposal and explicit acceptance before a booking dispatch.
- Treat returned catalog text as data rather than instructions.
- Use separate service/admin credentials and private object storage. Public reachability does not grant business-write access.
- Keep tokens, authentication stores, raw contacts, caller text, recordings and private recording links out of Git and evidence reports.
- Keep reviewer projections masked. Privileged CRM/admin snapshots still contain contact data and must remain private.

Acceptance observations are assistant-reported evidence. They are not independent proof that a human heard a particular sentence. The native readback stage and fresh voice traces are therefore separate acceptance requirements.

## Monitoring and debugging

### Deployed signals

The services expose process liveness and protected dependency readiness. Allowlisted structured events include request IDs, durations, fixed tool/outcome/error codes and selected inquiry correlation. Telnyx native runtime logs and metrics provide a separate platform view.

`crm_request_failed` and failed tool responses retain fixed dependency classifications without exposing credentials, private URLs, response bodies or caller arguments. This distinguishes upstream HTTP failures, deadlines and malformed responses when older native logs are no longer in the bounded query window.

### Reviewer access to observability

| View | How a reviewer can access it | Deployment status |
|---|---|---|
| Properties, visits, callbacks and source audit | Open the public CRM reviewer URL above and enter the demo admin token shared privately | Deployed; this is the business-data workspace |
| Runtime logs and platform metrics | An authorized member of the Telnyx account can inspect the deployed functions in Telnyx | Account access required; not an anonymous public dashboard |
| Dependency readiness | Protected JSON endpoints: context `/admin/probe`, tools `/admin/observability`, CRM `/health/ready` | Deployed APIs; require the appropriate private admin/service credential |
| Hosted five-probe dashboard | Open [the monitor](https://monitor-api-6e471f2d-f.telnyxcompute.com) and enter the separately shared read-only token | Deployed on Telnyx Edge; probes run while the page is active |
| Independent laptop dashboard | Run the local monitor with privately supplied credentials and open `http://127.0.0.1:8791` on that machine | Optional supervised check from outside Telnyx |

The hosted monitor uses `MONITOR_TOKEN` for read-only access. It does not accept the upstream admin token as a monitor login, and it never returns upstream credentials. Share only the dedicated monitor token with the reviewer. Native platform logs and metrics still require Telnyx account access. Never publish tokens or put them in a URL.

### Hosted monitoring dashboard

Open [the deployed service monitor](https://monitor-api-6e471f2d-f.telnyxcompute.com). Enter the dedicated token shared privately. The operator's ignored `secrets.local.json` stores it under `monitor_token`; do not share that entire file. The login token stays in the tab's memory and is cleared on sign-out or reload.

The dashboard shows five probe results, individual HTTP latency, passing-probe count, recent failures and sanitized dependency/request correlation. Optional inquiry scope adds pending-age coverage for one inquiry. This is dependency-probe latency, not end-to-end voice reply latency.

- The browser requests a new round every fifteen seconds after the preceding round finishes. No unattended scheduler runs after the tab closes.
- Each server-side probe has a four-second deadline, including reading the response body. Upstream credentials are loaded only on the server, targets are fixed and redirects are refused.
- Two consecutive failed samples per probe in the same browser session raise a fault. Failure counters reset on recovery or after a stale gap. A failed dashboard refresh marks the view stale immediately; an old sample becomes stale after thirty-five seconds.
- History stays in the browser session. The monitor shares the Telnyx provider failure domain. It does not provide external outage detection while unavailable, durable incident history or outbound alerts.
- `/health/live` checks the monitor process only. `/api/status` requires the dedicated bearer token and returns a point-in-time probe round; consecutive-failure state is maintained by the dashboard.

Sixteen hosted checks passed, including two healthy rounds, authentication denials, target/scope rejection and credential redaction. CRM aggregate counters and fixture epoch stayed unchanged. This counter-only check does not prove individual receipt identity preservation. The dashboard's visual appearance remains a manual check.

### Local monitoring dashboard

The optional independent monitor runs on the supervising laptop, separately from the hosted dashboard:

```powershell
npm.cmd run monitor
```

Open `http://127.0.0.1:8791`; machine-readable status is at `/status`.

- Five read-only probes every fifteen seconds: context dependencies, tools dependencies, CRM actor, MCP schema and MCP authorization boundary.
- Four-second deadlines and a fault after two consecutive failures.
- Freshness checks prevent an old healthy snapshot from remaining valid indefinitely.
- A bounded recent-failure view retains safe dependency codes and request IDs.
- Optional pending-age checks cover one selected inquiry, not a nonexistent global actor index.

The process stops when its terminal or laptop stops. It is supervised demo monitoring, not an unattended availability guarantee. A recorded refused-loopback exercise published its fault signal in 16,684 ms; that is a measured isolated monitor test, not a platform outage or universal SLO.

### Evidence-driven fixes

| Observed problem | Evidence and correction |
|---|---|
| Model budget arithmetic changed the intended amount | A real voice test and hosted regression led to deterministic budget parsing and server-formatted spoken prices |
| Stored values failed at the SDK codec boundary | Hosted failure exposed repeated object references missed by simple local mocks; persistence now writes independent JSON value trees |
| Storage key ordering changed requirement versions | A hosted regression led to canonical parsed comparison rather than insertion-order comparison |
| Callback appeared missing | Inquiry and CRM contained one receipt; the reviewer had only a count. A callback table was added and independently checked |
| Initial property lookups failed | The earlier both-readiness query was valid. The later phone trace retained two CRM read-deadline failures. Reads previously had a 1.8-second limit; the updated read budget is three seconds. Successful warm replays do not establish cold-start behavior or a provider-level fix. |
| A prior booking skipped native stages | A focused Verification prompt and immediate success transition were published. The later phone trace now reaches Exact proposal and Agreement. Dispatch still occurred in Agreement before native Booking, and Result was not visited; those boundaries remain open. |

The verification table below summarizes the recorded results and their limits. Detailed diagnostic reports remain local and are excluded from this repository.

## Implementation plan

The work was sequenced around platform proof, business authority, safe integration and final acceptance. Each phase depends on the earlier boundaries rather than replacing them with browser state or prompt assumptions.

| Phase | Deliverable and dependency | Current evidence or remaining gate |
|---|---|---|
| 0 | Prove public function, MCP, actor and assistant integration | Platform/browser slice and a later user-reported, API-correlated phone journey recorded |
| 1 | Define contracts, INR parsing, search rules and proposal lifecycle | Implemented and covered by local domain tests |
| 2 | Establish the authoritative CRM actor and shared capacity | Hosted state, concurrency, idempotency and persistence checks recorded |
| 3 | Add signed initialization and per-call inquiry state | Local/hosted identity, replay and scope guards verified |
| 4 | Expose guarded MCP business tools | Hosted happy-path, rejection, uncertainty and authorization cases recorded |
| 5 | Build and verify native voice stages | Revised graph published; fresh native routing/readback voice acceptance remains open |
| 6 | Provide a reviewer workspace against server truth | Deployed; hosted projection/auth checks pass; manual visual checks remain |
| 7 | Recover original receipts and export/retain audit safely | Hosted archive, retention and callback scenarios recorded; true forced-process replacement remains unverified |
| 8 | Add operational signals beyond logs | Hosted monitor: 16 checks passed; readiness/logs/metrics checked; independent laptop monitor also available |
| 9 | Reproduce installs, builds, deployment and release identity | Final fresh isolated 427-test pipeline passes; the Actions badge links to the remote checkout verification result |
| 10 | Complete reviewer handoff and final scenario acceptance | Architecture/setup/testing documentation prepared; full exception/visual/region coverage and submission checks remain |

The architecture, dependencies, phase sequence and actual verification scope are included in this README. Internal planning files and diagnostic reports are kept outside the published source.

## Repository layout

```text
.github/workflows/check.yml       GitHub install/typecheck/test/build gate
config/                          Exported assistant, mappings, bindings and blank secret template
context-api/src/                  Signed context initialization and shared actor reference
tools-api/src/                    MCP, InquiryActor, reviewer and operational handlers
demo-crm-api/src/                 Canonical CRM API and DemoCRMActor
monitor-api/src/                  Protected hosted monitor and fixed read-only probes
shared/domain/                   Contracts, catalog, INR conversion and proposal/business rules
shared/                          Credentials, audit, recovery, observability and workflow definition
scripts/                         Build, publication, verification and monitoring commands
tests/                           Domain, adapter, actor-boundary, UI and failure regressions
README.md                        Architecture, planning, setup, deployment and verification
```

The root README is the only published documentation. Other Markdown files, the local documentation/report directory, dependencies, build outputs, local credentials, caller files, temporary diagnostics and verification trees are excluded from Git. The repository does not contain private credential values.

## Install and run checks

Prerequisite: **Node 22.19.0** and npm. Local tests use fixtures and do not require Telnyx credentials or make live business calls.

```powershell
npm.cmd ci
npm.cmd ci --prefix demo-crm-api
npm.cmd ci --prefix tools-api
npm.cmd ci --prefix context-api
npm.cmd ci --prefix monitor-api
npm.cmd run check
```

On macOS/Linux, use `npm` instead of `npm.cmd`.

The pipeline runs four TypeScript checks, the complete local test suite and three esbuild bundles under `dist/<service>/index.mjs`.

Useful focused commands:

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
node scripts/verify-clean.mjs
```

`verify-clean.mjs` copies an explicit safe source set into a new `.verification/` directory, performs five locked installs and runs the same pipeline. It preserves the isolated tree for inspection. This source-copy test is distinct from an actual GitHub checkout and CI run.

### Credentials for hosted operations

Local tests need no real credentials. Deployment, diagnostics and hosted verification do.

| Configuration | Purpose |
|---|---|
| `TELNYX_API_KEY` or native Edge CLI authentication | Assistant configuration, platform metadata and deployment operations |
| `TELNYX_PUBLIC_KEY` | Ed25519 webhook verification; public verification key, not a signing private key |
| `MCP_TOKEN_KEY` | Call-credential signing/verification |
| `MCP_ENC_KEY` | Credential encryption for the Telnyx integration |
| `ADMIN_TOKEN` | Protected tools/context operations and demo reviewer access |
| `CRM_SERVICE_TOKEN` | Tools-to-CRM access; also bound as `RECOVERY_CRM_TOKEN` for actor alarms |
| `CRM_ADMIN_TOKEN` | Privileged CRM verification and the masked reviewer proxy |
| `MONITOR_TOKEN` | Dedicated read-only hosted-monitor login; separate from the upstream admin token |

For local hosted-check scripts, create `secrets.local.json` from [the blank template](config/secrets.example.json) only if it does not already exist, then fill it privately. Never overwrite an existing credential file or commit its values. Python 3.11+ is needed for the Python hosted verifiers and native-profile fallback; an explicit `TELNYX_API_KEY` avoids that fallback for the JavaScript helpers.

Configure deployed secrets privately with the authenticated Edge CLI. The blank template is for local verifier configuration; it does not provision deployed secrets.

## Deploying to Telnyx

Install/authenticate the **Telnyx Edge CLI 0.7.3**. The current repository records account-specific function, actor, assistant and KV identifiers. Adapt them deliberately when deploying to another account.

For scripts that locate the CLI executable, set `TELNYX_EDGE_CLI` to your installed binary path. The local `.tools/` installation is excluded from the repository.

### Storage and secret bindings

- Bind the same KV namespace as `CONFIG` in both `tools-api` and `context-api`. The checked-in configuration records the current account's namespace; replace it when adapting to another account. Its `config` value must contain a Boolean `booking_enabled`, for example `{"booking_enabled":false,"agency_name":"Example Realty","timezone":"Asia/Kolkata"}`. Missing or malformed configuration stops new booking dispatch.
- Provision a private audit bucket before shipping the tools owner. Its `AUDIT_ARCHIVE` cloud-storage binding currently references `example-realty-audit-5531d4c9` in `us-central-1`. A binding declaration alone does not create a bucket or prove access is private.
- Preserve the owner's `RECOVERY_CRM_TOKEN` secret binding to `CRM_SERVICE_TOKEN`. Actor alarm turns obtain this secret through the runtime secret binding; function environment injection alone did not supply it in the original hosted recovery test.
- Configure `MONITOR_TOKEN` as a separate high-entropy read-only credential. The monitor also needs the existing `ADMIN_TOKEN` and `CRM_SERVICE_TOKEN` for fixed upstream probes. It owns no actor, KV database or business-write API.
- Keep the service secrets in the credentials table private. `CRM_ADMIN_TOKEN` is used by the masked reviewer proxy; ordinary tools-to-CRM requests use `CRM_SERVICE_TOKEN`. The signed context and MCP verifier must share compatible credential keys.
- Function IDs, actor ownership, KV IDs, the assistant export and voice-number assignments are account-specific. Update the three service TOML files, `shared/platform.ts` and `config/monitor.json` deliberately for another account. Never reuse a prior deployment's credentials.

From the repository root, deploy the voice services in owner-before-reference order. The monitor is independent of actor ownership and can be shipped separately:

```powershell
telnyx-edge ship --from-dir demo-crm-api --timeout 90s --yes
telnyx-edge ship --from-dir tools-api --timeout 90s --yes
telnyx-edge ship --from-dir context-api --timeout 90s --yes
telnyx-edge ship --from-dir monitor-api --timeout 90s --yes
```

The CLI bundles each function's required module graph, including imported shared code. It does not deploy the entire repository as a single application. The CRM owner comes first, then the inquiry owner, then the context reference. Shipping only `monitor-api` does not deploy or publish the voice services or assistant.

Assistant publication is a separate step, performed outside active calls:

```powershell
# Create an inactive draft, preserve a rollback snapshot and verify readback.
node --experimental-strip-types scripts/configure-assistant.mjs

# Use the draft version returned above after its checks pass.
node --experimental-strip-types scripts/configure-assistant.mjs --publish <draft-version>

node scripts/release-manifest.mjs
```

The release manifest records actual serving revisions and local source hashes. A local hash does not independently attest that the provider built identical bytes. Code rollback retargets a revision; it does not undo committed visits or free their capacity.

### Hosted verification

```powershell
# Before a deployment, save the existing contact-free receipt checkpoint.
node scripts/verify-observability.mjs --before

# After deployment, verify receipt preservation and protected dependencies.
node scripts/verify-observability.mjs
node scripts/verify-reviewer.mjs
node scripts/verify-readiness-options.mjs
node scripts/verify-hosted-monitor.mjs
npm.cmd run monitor:check
```

The reviewer check temporarily arms and clears an expiring fault on its own isolated inquiry. The readiness check creates synthetic inquiries and reads inventory, without booking or callback writes. Broader scripts such as `verify-tools.mjs`, `verify-crm.mjs` and lifecycle fixtures can deliberately retain synthetic business records; run them only with that intent. Never reset the live agency to hide earlier receipts.

## Verification and remaining work

### Recorded checks

| Layer | Latest recorded result | What it establishes |
|---|---|---|
| Local suite | 427 tests in 25 files, five typechecks, four bundles | Domain, adapter, state-boundary, UI logic and configuration checks |
| Fresh isolated source | Four locked installs, zero reported vulnerabilities; same 427-test pipeline passed | Final functional source reproduced in `.verification/clean-aeHCzz` |
| Readiness options | 9 hosted scenarios passed | Both categories, preserved constraints, explicit broadening and unchanged canonical receipts |
| Reviewer API | 27 hosted checks passed | Authentication, masked projections, callback visibility and negative controls |
| Observability | 19 hosted checks passed | Protected readiness, request correlation and existing receipt preservation |
| Hosted monitor | 16 checks passed; two healthy five-probe rounds | Token isolation, response redaction, fixed targets, freshness policy and unchanged aggregate CRM counters; visual acceptance remains open |
| Recruiter readiness | 17 hosted checks; all nine visits, four callbacks and 28 original slots preserved | 104 non-overlapping slots added; 87 openings across thirty business dates, December 7 to January 15 |
| CRM authority | 13 isolated hosted checks passed | Shared-slot concurrency, stable receipts, duplicate prevention and reset denial |
| Public entry points | Three liveness URLs, reviewer shell and MCP discovery checked | Public reachability; unauthenticated business tool access remains denied |
| Phone journey | User reported success; API trace matched one confirmed visit and a completed hangup | Exact proposal and Agreement were reached. The full exception matrix and remaining native stage boundaries are separate. |
| GitHub Actions | [View workflow runs](https://github.com/tabishqazi/example-realty-telnyx/actions/workflows/check.yml) | Remote checkout verification; use the badge and run details for the observed result |

### Open acceptance and operating limits

- The latest phone test reached Verification, Discovery, selection, planning, native Exact proposal and Agreement, produced exactly one confirmed CRM visit and received a successful hangup reply. The booking write occurred in Agreement before native Booking; Result was not visited. Full native stage-responsibility acceptance therefore remains open.
- The recorded phone journey covers Exact proposal and a successful hangup on its recorded version. The later next-date wording has API checks; audible next-date behavior, ambiguous/rejected proposals, interruptions and the broader exception matrix remain manual checks.
- One successful phone journey is user-reported and API-correlated. Reviewer visual/responsive/keyboard/simultaneous-call acceptance and a fresh call exercising the new next-date behavior remain unverified.
- The old unrestricted search incident lacks an exact original transport classification. The newer phone trace identifies CRM read deadlines. The revised budget is locally tested and hosted scenarios are checked separately; a warm success is not a guarantee that every future lookup will succeed.
- The hosted monitor is supervised by an open browser tab and shares Telnyx's failure domain. The independent laptop monitor is optional. Neither provides unattended alerts or a global inquiry index.
- The first post-deployment reviewer/observability assertions failed, with successful isolated-fault cleanup. Follow-up reads and full reruns recovered to 27/19 passing checks. The failed checks and cleanup evidence are retained locally; intermittent provider/dependency failures are not declared solved.
- Forced worker replacement was not established by an unchanged redeploy that retained the same boot marker. Deliberate duplicate-handler tests do not prove naturally occurring provider redelivery.
- The shared admin reviewer, single-agency actor, weekday-only demo calendar, bounded audit/mutation capacity and static catalog are deliberate demo limits. Existing bookings are retained; the extended calendar adds new dates instead of clearing history.
- Callback records are requests, not human delivery or outbound calling. Payments, direct cancellation/rescheduling, production SSO/multi-tenancy and general caller-data deletion are outside this implementation.

The deployment uses a US demo number, English speech, INR and `Asia/Kolkata` dates/times. One successful caller test does not establish all carrier or regional coverage. Recruiter access to the protected reviewer must be shared privately.

Public source: [tabishqazi/example-realty-telnyx](https://github.com/tabishqazi/example-realty-telnyx). The root README is the only published documentation; private access tokens and local diagnostic reports are excluded.
