# Website backend

Independent Python3.11+ research_workbench package, no SAGE or upstream checkout.
Common modules originate from reviewed e485fd1 composition. The complete website
includes reviewed T01 auth and T02 owned-research/durable-delivery modules; the
frontend remains at repository root. No upstream Python package is required.

Install: python -m pip install -e ./server[dev]
Backend tests: cd server && python -m pytest
See INTERNAL_EXECUTION_V1.md for server protocol and parallel module exports.
The website owns accounts, sessions, admission, limits, the single usage ledger,
research/report ownership, access, retention and audit. The separate engine owns
only authenticated execution and its independent execution database.
Model credentials/generation code belong only to the separate engine.
No private backend data/configuration belongs under public.

Archive v3 uses nineteen website tables plus one private main file per actual format.
Owner reading ends exactly thirty days after original engine completion; undeleted cold
archives remain available through current-admin explicit read-only routes. Owner deletion
wins for every role and queues durable physical purge. Ordinary owner routes never gain an
admin write/delete bypass. See ARCHIVE_STORAGE_V3.md for the fixed module/API contract.

## Independent operation and configuration

The website is an actual Python process, while public Pages is static only. Keep the
existing private workbench origin for page/API/OAuth callback, cookie host/path semantics,
and business SQLite. The browser never receives an internal service token.

Website:
- install python -m pip install -e ./server[dev] in its own environment (no SAGE/upstream).
- build frontend with Node22: node scripts/build-workbench.mjs --output /absolute/new/web.
- validate python -m research_workbench.runner --config /absolute/private/site.json --check.
- run the same command without --check, with --port for the reviewed loopback listener.

The private mode0600 site JSON includes WORKBENCH_ORIGIN/DATA_DIR/WEB_DIR, the existing
WORKBENCH_GITHUB_CLIENT_ID/SECRET/BOOTSTRAP_GITHUB_ID and other existing website policies.
WORKBENCH_ARTIFACT_ROOT defaults to DATA_DIR/report-artifacts, must be private and outside
all static content. Production WORKBENCH_REPORT_DAYS is fixed at30; old90-day configuration
requires explicit review during offline migration, not a silent startup reinterpretation.
Add WORKBENCH_ENGINE_ORIGIN/TOKEN/GENERATION_CONFIG for the separate fixed execution service.
EngineConfig absence preserves authenticated history; generation readiness is unavailable.
HTTPS_PROXY/NO_PROXY must be explicitly configured when needed; ambient proxies are
discarded. Preserve the original proxy settings privately. Never include model credentials
in site JSON: the website runner rejects them. Never set engine credentials as VITE values.

Engine installation/startup is in this website repository: see ../engine/README.md.
It is a separate research_execution package/environment; only its fixed unmodified daily
program dependency supplies the original generation algorithms and model backends. The engine uses a separate private directory
and executions.sqlite3, cannot read the website account database, and serves no browser
login or public report routes. Keep both listeners private; any reverse proxy must protect
internal routes and omit request query/body/Cookie/Authorization from logs.

## Safe archive migration, backup and recovery

The approved archive change is isolated implementation/rehearsal only; real schema migration,
actual permission switching and existing8767/8768 service changes require separate authority.
The earlier login-only build is an independent reviewed version, not a schema3 rollout.

Use ARCHIVE_MIGRATION.md and ARCHIVE_BACKUP.md. Existing schema2 is refused before auth,
WAL/schema or maintenance writes. A new site initializes schema3 only with the complete
research module. Offline stage requires a private new candidate and a latest consistent backup;
original bytes, IDs, valid sessions/CSRF, ledger/keys/executions and deletion facts are checked
BEFORE legacy big columns are cleared from the candidate. The original source stays intact.
A pending marker blocks service startup and cannot be bypassed by manually removing it.

A future real transition additionally requires stopped business/maintenance writers, drained
executions, prevented automatic restart, original OS lock and fresh consistent backup before
candidate writes. The tool only verifies conditions; it never stops/masks or promotes services.
Keep private OAuth, model/internal settings and original proxy modifications unchanged.

Complete backup includes SQLite, every referenced format and hash, and independent latest
facts. The old SQLite-only command rejects a file catalog. Recovery uses verified current
metadata plus matching immutable backup bytes; newer jobs/files/ledger/keys/revisions are
preserved, latest deletion wins and old sessions are revoked. If authoritative latest metadata
is missing/corrupt, do not infer lost post-backup facts or promote an old snapshot automatically.
Normal program migration intentionally preserves original valid sessions instead.

Recovered startup stays read-only through recovery-block-generations.json. The explicit
reconcile-archive-recovery operation uses authenticated GETs for original execution IDs,
refusing missing known IDs, revision/started/terminal regression or unsatisfied cancellation.
It never submits, cancels or ACKs during proof. Only reviewed --execute removes the block;
engine unavailability leaves it in place. Never launch an old worker against schema3 or
restore an old engine database in a way that replays a paid execution.

## Reviewed backend release artifact

From clean final source use:
python server/scripts/build-backend.py --output /absolute/new/backend-release

The tool runs uv build --wheel, rejects dirty source and existing output, checks the wheel
contains no execution/database/private files and no upstream/SAGE dependency, and writes
workbench-backend-release.json with exact source SHA, declared dependencies, module hashes
and wheel SHA256. Install the wheel in a new website-only environment and verify the
receipt before a reviewed transition. Build the frontend at the same final website SHA
with the existing workbench builder; preserve all three receipts at the same website SHA, plus the fixed daily-program SHA.
This creates artifacts only, never starts/promotes a service or edits private config.

## CI trust boundary

The backend job runs the standalone website suite with no upstream checkout. A
separate engine-integration job installs this repository engine package and pins the
unmodified daily-program baseline. It runs the website and engine through actual TCP in
independent environments, including the real runner/query/HTML/PDF path with controlled
external HTTP providers. No daily PR87 service package is installed. It uses the existing DAILY_REPORT_ARTIFACT_TOKEN for
upstream Contents read; the website-scoped default token cannot read a private
research repository. Missing or insufficient access fails that integration job
explicitly; it is never reported as a passed test. The ordinary frontend checks
still run, while Pages deployment additionally requires engine-integration success.
This change creates no token and expands no existing token permission.

## Operation records and filters

The management operation table includes member creation (shown as 新增用户),
disable, re-enable, and limit changes, alongside account and research lifecycle
events. New member changes write member.disable, member.enable, or
member.limits.update in the same transaction as the change. One request changing
both status and limits records both facts. No-op updates record member.update
with unchanged. Historical member.update rows remain generic: the service does
not infer or backfill which setting was changed. Existing member.admit rows
already mean a newly inserted member and are labelled 新增用户.

GET /api/admin/audit keeps current administrator authorization and no-store.
Optional filters are action (exact recorded action, or member for all member
management), actor, target, result, from and until. Actor/target accept a stable
member ID or current GitHub username, optionally prefixed with @; usernames
match without case sensitivity. Only the Chinese value 系统 denotes a system
actor, so a GitHub account named system remains filterable as a member.
Result categories are success, failed, denied, unchanged and unknown; job.fail
is a failure even when the audit insert result says ok.
The from/until bounds require timezone-aware datetimes and mean inclusive start,
exclusive end. The UI converts selected dates to their existing local-day range
and includes the whole cutoff date. Invalid or reversed ranges are rejected.

Filtering happens across both audit sources before total, limit and offset are
calculated. Loading more uses the same filters. Responses contain operation
metadata only, never question/report bodies, OAuth tokens or raw exceptions.
No schema, retention policy, member permissions or usage accounting changed.


## Optional PaperGuard project review

The v4 agent backend mounts no PaperGuard routes by default. The website wheel
and its default runner work without the optional package.

To enable the standard runner, install the reviewed
[PaperGuard host package](https://github.com/intellistream/SAGE-PaperGuard/blob/main/ops/workbench/host.md)
in the private website environment. Keep its version paired with the panel build.
On an agent-enabled v4 deployment, add `WORKBENCH_PAPERGUARD_ROOT` to the private
site JSON. Use a dedicated, absolute, symlink-free directory provisioned for the
service account, separate from web assets, reports, artifacts and revocations.
Keep this path and the provider's data out of browser settings and release files.

With the root alone, both `--check` and normal startup construct
`pg_workbench.live.WorkbenchProvider(root)`. For independently signed review receipts,
install the reviewed PaperGuard package that includes `pg_workbench.receipt_bridge`
and install the server wheel with its `paperguard` extra in the candidate runtime.
For offline releases, stage the pinned verifier and its transitive wheels for the
target Python and platform in the approved wheelhouse. A server-only install
using `--no-deps` does not include that extra. Check the installed candidate before
switching traffic.

~~~sh
"$CANDIDATE_PYTHON" -IB -c 'from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey; from pg_workbench.receipt_bridge import configured_provider'
~~~

Add `WORKBENCH_PAPERGUARD_REGISTRY` only to the
private site JSON alongside the root. Both startup paths will instead construct
`configured_provider(root, registry_dir)`. This option cannot grant a project role,
create a receipt or turn an upload into a formal review.

Provision the registry directory in advance at an absolute, symlink-free path
owned by root or the service account (0700 or 0750). Keep it outside all trees
for PaperGuard workspaces, user data, web assets, reports, artifacts and revocations.
It must not contain any of those trees either. Keep its parents under operator
control. Never select it from a request, project file or user environment.

Place only the deployment pin `registry.json` in the directory, with the same
owner and mode 0600 or 0640. Use PaperGuard's canonical `pg_core.jobs.encode`
serialization without a trailing newline. Version 1 has exactly five fields.
Set `schema` to integer 1, `uid` to the independent registry's numeric Unix UID,
`socket` to its absolute Unix socket path, `model` to the reviewed deployment
name and `public_pem` to its pinned Ed25519 verification public key. Keep signing
material solely in the independent registry service.

Run `research-workbench --config /absolute/private/site.json --check` before
a controlled restart. Invalid explicit configuration or an unavailable factory
stops startup without falling back to the root-only provider. Both paths consume
the settings before building the runtime environment and ignore ambient values.
Preflight validates wiring without opening a workspace or listener. After restart,
verify an authorized project's version-bound read and a revoked-access denial.
To revert, restore the last verified configuration and package, repeat preflight
and restart. To remove the mount, omit all PaperGuard settings and rebuild without
the optional panel as described below.

To enable internal report signing, install a PaperGuard package supporting
`ProjectReports.summary` and the router's `signing` callback. Set
`WORKBENCH_PAPERGUARD_SIGNER` in the private site JSON alongside the workspace
and registry. Supply the absolute path to a separate Ed25519 private key in
canonical unencrypted PKCS#8 PEM format. The service account must own the
0600 file and its 0700 parent directory. Keep it outside the workspace,
registry, data, web, report, artifact and revocation trees. Do not reuse the
registry key or copy a signing key into the release, browser or child environment.

Run the same `--check` before switching. It validates the signer and installed API
without creating a report. Omitting the signer leaves both routes unmounted.
For an authorized project task, `GET .../tasks/{key}/signed` reads the current
status with the session binding. `POST .../tasks/{key}/issue` accepts only an empty
JSON object with the host CSRF token. Both return a limited summary. No client can
select a signing key, report ID or project role. Keep the original signer available
for verification of existing seals when planning a rollback.

To dispatch checks on an authorized start, set `WORKBENCH_PAPERGUARD_DISPATCH`
to the string `enabled` in the private site JSON. This requires the workspace,
registry, and separate signer above. The reviewed website installation must
provide `ops.workbench.dispatch_pool.DispatchPool` and the synchronous, zero-argument
factory `pg_deployment.detection_runtime`. Preflight and startup reject missing
components and other flag values. Omit the setting to keep dispatch disabled.
The runner ignores inherited values and removes the setting from the child environment.

Run `--check` to validate the wiring without calling the factory, submitting any
work, or signing a report. The host wraps only the request workspace. The signer
continues to use the original verified provider. The pool accepts one concurrent
review with an 1800-second timeout and no waiting slots. A busy pool leaves the
durable job queued for an authorized retry. Check for active work before restarting.
Preflight, failed startup and normal exit all close the pool. To disable dispatch,
omit the flag, repeat preflight and restart with the same registry and signer.

A trusted application factory can also pass `create_app(paperguard_workspace=open_workspace)`.
The callable `open_workspace(scope, *, projects, files)` returns a synchronous
context manager for one request. It receives the authenticated project scope,
the project evidence store and the same local file service used by the agent.
Use them to bind the verified source registry and recheck each excerpt.

Yield a live `pg_workbench.host.Workspace` with the current actor and an authorized
directory. Close request resources on exit. Reuse preview state only within the
same login and authorization generation. Omit source and download capabilities
when their providers are unavailable. The mount rejects rehearsal workspaces.
The routes under `/api/agent/paperguard/{project}/tasks` use the existing member
dependency and project checks.

The project materials tab also has an optional **稿件复核** button. To build it
for a workbench with the provider above, stage the audited `web/host/panel.js`
and `web/host/panel.css` from the matching PaperGuard checkout in the ignored
`.local-preview/paperguard/` directory at the website root. Set both
`VITE_WORKBENCH_MODE=enabled` and `VITE_PAPERGUARD=enabled` at build time.
With either file or switch missing, the entry stays hidden. The build uses
local modules only, loaded on click. No URL, runtime browser flag or sample
account activates it. Switch projects or views, close the reader, or revoke
the session to dispose the panel. Rebuild without the optional flag and staged
inputs to remove it. Backend authorization is required on every request.
After a workspace request extends the idle deadline, the existing review can
stay open only if access is unchanged and the panel's dispose function accepts
`extendSession(nextSession)`. Older panels close on renewal. A shorter deadline
or an already expired session always closes the review.

## Owner-private local files (#174)

The v4 app mounts `/api/agent/local-files` and administrator upload limits.
Uploads use a raw file body with filename + exactly one sessionId/studyId query parameter,
Cookie, Origin, CSRF and Idempotency-Key. Limits are stored in wb_runtime_meta; private
originals live under private-agents/<owner>/local-files, never the static root. The owner
schema extension is additive and upgraded before access. Versioned locations, coverage,
knowledge nodes and FTS publish in one transaction; leases survive restart. Reusing files,
notes and positions never reparses. Explicit retryMissing can publish a new version while
preserving historical locations. Deletion uses the existing durable revocation authority,
and v4 backup manifests include validated local_file_original entries.

Install server dependencies, plus Tesseract + required language packs for local OCR.
Parsing uses at most two child processes by default, each with 1536 MiB address-space,
150-second CPU and 180-second wall-clock limits, 300 pages and 1,000,000 extracted characters.
OCR uncertainty is withheld until reviewed; usable text can publish with explicit coverage
and configuration/service gaps. Pure-scan PDFs are outside the first release.

`WORKBENCH_LOCAL_FILES_CONCURRENCY` (1-4), `WORKBENCH_LOCAL_FILES_TIMEOUT_SECONDS` (1-600),
`WORKBENCH_LOCAL_FILES_OCR_COMMAND` and `WORKBENCH_LOCAL_FILES_OCR_LANGUAGES` configure
controlled processing. Optional VISION_URL, VISION_MODEL and VISION_KEY under the same
WORKBENCH_LOCAL_FILES_ prefix configure an OpenAI-compatible vision provider. Image egress
is loopback-only unless an authorized operator explicitly sets VISION_REMOTE_APPROVED=1
after reviewing permission for that endpoint and material. No answer-model endpoint is
implicitly reused for private images. Missing configuration remains explicit coverage,
not fabricated OCR or successful visual review.

For isolated development only: `python server/scripts/local-files-dev.py` creates a
private `.local-files-dev` directory, real local login credentials and an actual app on
127.0.0.1:8769 for the browser origin http://127.0.0.1:5173. The generated password is
written only to `.local-files-dev/admin-password.txt`. Configure the frontend proxy for
/api, /auth and /notes with changeOrigin=false. Generate synthetic fixtures with
`python server/scripts/local-files-samples.py`, then exercise actual TCP with
`python server/scripts/verify-local-files-http.py`. These scripts never use production
configuration, public data, live model credentials or a fake identity request header.

### Member limits, retry and page-first readers

`GET /api/admin/members` and the existing member PATCH return
`local_file_bytes_limit` and `local_file_count_limit` as saved positive integers.
Omitting a field preserves it; null is rejected atomically with 422. Site
`accountBytes`/`accountFiles` are defaults for newly created members only, while
`singleFileBytes` continues to govern new uploads for every member. The additive
`@local-files:member-limits:v2` migration fills only missing components once and
preserves existing explicit values, member identities and sessions. Lowering a
member limit does not remove originals or their existing reading permissions.

Explicit `retryMissing: true` records a base version and a bounded page/region
plan on the existing parse job. Successful regions are reused; the new locations,
coverage, FTS and current-version pointer publish atomically. Old versioned
citations remain valid. When the recorded gaps cannot define a trustworthy
partial plan, the job records its reason and falls back to full parsing. Worker
slots refill independently without increasing the configured concurrency limit.

`GET /api/agent/local-files/{fileId}/reader` returns only
`{file:{fileId,filename,format,byteLength,parseVersion,totalPages}}`.
It accepts `sessionId` or `studyId`; omitting both means owner management.
The normal detail route retains complete processing diagnostics.

`GET`/`HEAD /api/agent/local-files/{fileId}/pages/{page}` requires a published
`parseVersion` and either the original `sessionId` or explicit `manage=true`.
It rechecks authentication, current scope, deletion and version validity before
returning a disposable single-page PDF. Page numbers remain physical pages of the
original, with the same coordinates, fonts, crop box and rotation. Extraction
runs in a bounded child with two non-queued slots, a 12-second timeout, 512 MiB
address-space and 16 MiB output limit. It does not run OCR or create a parse
version or persistent page cache. Unsupported structure or resource pressure
returns 503 `page_unavailable` with a reason; the client may then use the existing
controlled `/original` Range endpoint. Authorization, deletion and unavailable
version errors must stop display rather than trigger an access bypass. Full text
reading and versioned location/note routes remain available.

### Explicit file context and paragraph sources (#174)

The authenticated `GET` and `PATCH /api/agent/sessions/{id}/materials` routes store
per-conversation pointers and pinned ranges in the owner's private database.
The patch body contains `studyId`, `add` and `remove`. In an ordinary automatic
turn, omitting `references` snapshots the saved selection at admission. A supplied
list replaces it for that turn, including `[]` to clear it. Persist changes with
PATCH. Removing a pointer preserves the original and its retrieval permissions.
`excludedFileIds` suppresses those files and derived evidence for this turn.
A filename in the prompt cannot authorize a file. The model receives the
original question along with selected material and authorized search hits.

The file manager saves uploads without selecting them. Chat uploads also carry
`referenceSessionId` so that parsing can publish the selection back to the
originating conversation. Retry checks `GET /api/agent/local-files/upload-receipt`
with the same upload target and idempotency key before resending bytes.
Replaying an upload rechecks access and cannot recreate a removed binding.
Keep a pre-upgrade backup and the revocation log. Earlier recovery tools may
reject backups containing `agent_session_materials` even if the earlier server
can open the upgraded database. Use a compatible verifier for those backups.

Ordinary queries prefer complete selected originals, using the actual encoded
request and the authorized history retained for this turn. History consumes its
measured wire cost rather than a fixed reserve. System instructions, the original
question, source catalogs, retrieval status, JSON escaping and the existing output
reserve all count toward the unchanged request and token limits.

Model-visible file rows contain a source number, page or line range, and exact
original text. Filename, parse version and common recognition quality are shared;
quality exceptions and unreadable/unreviewed ranges remain explicit. Persistent
file/version/location identities, geometry, character offsets and full diagnostics
stay in owner storage and are restored when a numbered citation is validated.
Retrieved file leaves use the same compact metadata during trial and final assembly.

If complete selected originals do not fit, the existing owner keyword index remains
open over the entire authorized range, including selected leaves not yet sent.
Literal index hits, physical page/heading groups, adjacent text and dispersed
coverage order excerpts; question wording does not select pages or infer intent.
Files and other candidate sources contribute in turn, with small later candidates
still considered after an oversized leaf. Preflight retains the full immutable
input; final assembly recomputes the selection with actual retrieval and live
history, and records only the exact sent locations in `selectedFileVersions`.
`preparedFileVersions` describes preparation separately.

Optional keyword expansion may run alongside original searches when selected
originals still exceed the budget. It supplies search terms only and keeps the
existing time, fee and paid-call reserve for the answer. An unavailable supplement
does not discard original hits. General Jev routing still answers directly; factual
and hybrid routing retains the knowledge-base, public-material and note lanes.
An ordinary page or segment selection, including an inherited selection, fixes
the priority excerpt in `selectedFiles`. With an independent live file grant,
normal keyword search can return other matching segments on that page, other
pages of the same file and other authorized files. Each hit keeps its own
version and location for citations and never changes the saved selection.
Project evidence locators and explicit range reads retain their exact bounds.
Corpus switches, exclusions, versions, live revocation and the send fence still
apply. Standalone skills remain available. No autonomous reading or post-answer
recheck is enabled.

Ordinary automatic Q&A keeps the original 45-second preparation ceiling,
including classification, expansion and retrieval. After retrieval its deadline
moves to 120 seconds from the original turn start. A shorter host deadline still
wins. Single model calls retain their own timeout (45 seconds by default for the
answer stream, including active streaming). Explicit skills and other entry
points retain their 45-second ceiling.

Ordinary automatic Q&A uses the `markdown-citations-v1` body protocol. The actual
answer prompt requests natural Markdown without a JSON response mode, paragraph
types, or mandatory citations. Only an explicit `{{cite:S156}}` token can request
an inline citation. The server binds IDs to the exact authorized catalog of this
answer and checks complete top-level Markdown blocks before delivery. A block
containing an unknown prose `{{cite:ID}}` or bare `[S999]` is withheld and replaced
with one explicit evidence gap before SSE, formal storage and replay. Other
accepted blocks retain their original Markdown and verified attachments. Factual
answers with no active binding receive an evidence-gap notice. Hybrid answers
without an active binding receive only a neutral missing-citation notice; general
advice is not classified as an unsupported factual claim. The server does not classify prose, infer semantic support or insert sources. A successful
render is not a factual or semantic verification of the answer.

`message.delta` and message DTOs carry optional `answerFormat`; attachments carry
`citationSourceId`. Their existing `paragraphIndex=0` transport/storage envelope is
retained for draft recovery and older consumers; it is not a model paragraph
protocol. The new frontend parses one complete Markdown document and replaces
explicit tokens only in prose text nodes. Code, formulas, real links such as
`[S999](https://example.org/)`, escaped/entity text and JSON code examples retain
literal meaning. Bare source-syntax examples must be escaped or placed in those
protected contexts; valid bare catalog IDs remain ordinary text. Usable sources
are numbered by first appearance within each answer; repeats reuse the number
and every occurrence opens the original target. Existing unavailable stored
bindings have a non-link unavailable label. Streaming waits for complete blocks;
possible reference-link labels wait for later definitions before validation.

Independent tool entrances retain their existing structured protocols. Previously
saved answers retain their paragraph boundaries and original attachments; their
IDs are never resolved against the latest turn. Hot/cold reads recheck the original
source dependencies. Missing citations never remove body permission checks.
Interruptions preserve already displayed, still-authorized content and the
existing failed/cancelled and settled/pending accounting states. No format repair,
additional model pass or paid automatic retry is introduced. Full selected-file
text is cleared from memory at the end of execution. Contract and offline checks:
[ordinary answer Markdown v1](../docs/contracts/ordinary-answer-markdown-v1.md).

`WORKBENCH_ANSWER_LLM_MAX_REQUEST_BYTES` (default 131072) and
`WORKBENCH_ANSWER_LLM_CONTEXT_WINDOW_TOKENS` (default 128000) bound requests.
Operators must verify the context cap for the configured provider/model. The
reviewed text path uses UTF-8 request bytes as a conservative token upper bound,
plus 1024 for framing and the configured output reservation; this is not a claim
that file bytes equal actual model tokens. Request encoding matches the HTTP JSON
body. Older optional history and automatic supplements may be reduced; mandatory
selected contents are never silently truncated. If they still do not fit,
`local_file_context_too_large` is reported before planning/answer calls. The normal
turn route may already have returned 201: the SSE error and turn `errorCode` carry
the same code, with settled zero model usage and preserved retry input. Its HTTP
error mapping is 413. Actual billable usage always comes from the supplier receipt;
unknown delivery stays pending and is never implicitly resent.


### Compact selected-file model input and invalid retrieval links

The answer request includes exact text and positions for the passages read.
The internal model input uses request-local `F1`/`S1` labels;
full file/version/location identities and precise citation receipts stay on the
server. Each file supplies `name`, `version`, `positionKind`, and one page table
`[page,width,height,rotation]`. Ordered `segments` are
`[sourceID,position,representation,aiReviewed,exactText]`. PDF positions are
`[page,bbox,charStart?,charEnd?,extra?]`; text positions are
`[lineStart,lineEnd,paragraph,charStart,charEnd,heading?,extra?]`. Absent trailing
values are omitted; unfamiliar position objects/fields remain lossless.

Each segment declares its source ID directly, so its file identity and geometry
are not repeated in `sourceCatalog`. The catalog still covers other actual
materials. Existing tool paragraph output, historical replies and reader citation objects are
unchanged: the server validates the model's short ID and restores the complete
versioned source object. This internal input format is not a frontend API.

Coverage shares `[code,category]` reasons and groups precise unavailable positions
as `[reasonIndex,parentRegion,precisePositions]`; issues and original visual
regions retain their positions. Grouping does not declare a partially usable page
unavailable or remove any unavailable area. Full diagnostic messages, retry flags,
parser version and metrics remain in the file-management/retry data, not the model
request. Repeated tool summaries for the same selected file are omitted. The inner
evidence JSON and HTTP payload use compact UTF-8 JSON; context/output and account
checks still run against the actual encoded request without trimming required text.

Public retrieval adapters validate each URL before accepting its item. Unsafe
schemes, credential URLs and other links rejected by the existing public-link
policy drop that item; other valid results remain available. An empty accepted
list retains the existing no-results behavior. This filtering catches only link
validation errors, preserving authorization, provider and billing failures.


## Workspace JSON operations

The authenticated session index, session mutations and project settings declare
their wire models in `agent_runtime/http_contracts.py`. Bind a model and a stable
operation ID on the FastAPI route. Keep the bounded decoder for request bodies,
the last owner and source checks for reads, and the React client's account-aware
transport. Private queries encode their declared projection on a worker.

Run `PYTHONPATH=server/src python server/scripts/export_research_contracts.py`
from the repository root. It exports the registered JSON operations offline to
`server/schemas/Workspace.openapi.json` and builds the typed TypeScript client.
The backend contract tests repeat this without credentials or a running service
and reject stale files. The production documentation endpoint stays disabled.

Use the independent event, upload, document and turn recovery codecs for their
respective streams. They enforce size, sequencing and identity checks beyond
the JSON object shapes.

## Private workload build

Run the normal reviewed backend release command on a trusted build host. In addition to uv, the host needs Python 3.12, Git with noninteractive read access to the private research repository, and access to GitHub, the configured Python package index and the pinned Hugging Face files. No repository credentials are passed to the HTTP worker. Do not build unreviewed branches with production credentials.

The normal build prepares a private `workload-runtime/` next to the server wheel. This directory includes the isolated worker environment, pinned dependencies, verified source slices, tokenizer and two offline probes. It must stay outside the static site, public CI artifacts and version control. The public Website workflow automatically selects code-only mode (also available locally as `--code-only`) for isolated wheel tests. That artifact alone is not a private deployment.

Keep the entire private output together on the same OS, architecture and Python 3.12 layout with the same system interpreter path. Install from the final wheel path using pip in a fresh environment. The application discovers its companion next to the installed wheel's recorded file URL, under the environment prefix, or under a sibling `backend-release` directory. Preserve ownership for the service account and deny writes to other users. Keep /api/workloads/v1 on a single worker. No additional port or Studio service is needed.

Run the usual research-workbench --check with the private site config before traffic cutover. Missing dependencies, source access failures or mismatched probes block the build or startup. Retain the previous complete release for rollback. The two probes build 6 mixed requests and 32 registered requests, without contacting any model. Never promote public CI output as a substitute for a private release.
