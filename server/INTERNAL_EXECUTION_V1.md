# Internal execution protocol v1

Frozen T04 common contract for T01/T02, NOT a browser API.
Website owns memberships, personal quota, research IDs and report access.
Engine has a separate SQLite and authenticates only the website server.
Its implementation now lives in this repository at engine/src/research_execution.
See ../engine/README.md for its separate installation and fixed unchanged daily-program dependency.
The wire contract and website HTTP client remain unchanged by this ownership migration.

## Restricted local private research channel

Private research does not extend the HTTP v1 submission DTO. Both
`WORKBENCH_PRIVATE_RESEARCH_ENABLED` and `ENGINE_PRIVATE_CHANNEL_ENABLED` default
to `0`. The browser uses dedicated `/api/agent/.../private-research/...` cards,
confirmation, cancellation and reauthorized read-only history; it never connects
to the engine. Issuing a card invokes no model. Confirmation returns 202 for
approval only, with the same run/attempt on a repeated challenge.

The website and existing engine lifespan connect through a filesystem
AF_UNIX/SOCK_STREAM endpoint, default
`/root/workbench/run/private-channel/materials.sock`. Its non-symlink parent is
exactly UID 991 / GID 989 / mode 02750 and the socket is mode 0660. The engine
requires client UID 992 and primary GID 989. The website independently checks
socket inode GID 989 and peer UID 991 / primary GID 988: the socket sharing group
is distinct from the engine process group. Linux requires native SO_PEERCRED;
Darwin development tests use getpeereid. There is no fallback to anonymous,
supplementary-group-only or public network transport. Override paths with
`WORKBENCH_PRIVATE_CHANNEL_PATH` / `ENGINE_PRIVATE_CHANNEL_PATH`, and peer
identities with `WORKBENCH_PRIVATE_ENGINE_UID/GID` and
`ENGINE_PRIVATE_CLIENT_UID/GID` only for an approved deployment identity change.

The wire authenticates a single-use challenge and exact run/attempt, confirmation
and protocol version, then enforces bounded frames, timeouts, concurrency and
monotonic sequences. Control/excerpts/results and body-free provider facts use
distinct connections. HostBoundary observes the real provider transport;
ordinary budget callbacks and runner output cannot mint independent delivery,
settlement or acceptance evidence. Persist observations before ACK. No frames,
text, grants or result traces enter normal logs, outbox, report caches, exports
or public artifacts. The website environment cannot import engine/producer;
the producer remains pinned to `fd30bc22f31946df75d38c62592621f5ff802310`.

Current login, project/session, manifest and source versions are rechecked at
approval, send and historical read. Consumption requires matching
textDigest/consumedDigest and consumerStage=private_synthesis. Received bytes or
settled fees alone do not prove adoption. Only independent durable NoStart
permits an unstarted refund; cancellation alone does not. Lost ACK, missing
facts and unknown delivery retain pending_verification and never start a fresh
run. Reopening reads a safe projection, without restoring execution powers.

Native Linux cross-UID/GID, DAC, inotify, /proc writer/record locks and parser
RLIMIT_AS remain `pending_linux_native_ci` until official Ubuntu validation.

## Fixed routes and authentication

Every /internal/v1 request requires exactly one Authorization: Bearer <server-token>
header, no browser Origin or Cookie. No credential appears in VITE variables.
Default listeners are loopback; remote operation requires fixed HTTPS or an explicitly
controlled private network. Missing credentials refuse service. No anonymous fallback.

- PUT /internal/v1/executions/{executionId}: persistent acceptance; 202 new or 200 same.
- GET /internal/v1/executions/{executionId}: status; 404 only if never accepted.
- GET /internal/v1/executions/{executionId}/artifacts/{format}: html/json/pdf bytes only.
- POST /internal/v1/executions/{executionId}/cancel: request cooperative cancellation.
- POST /internal/v1/executions/{executionId}/ack: clear terminal artifact bytes after
  website archive/deletion; retain ID/digest/started tombstone forever. Running returns
  409; cancel then reconcile/ack later.

executionId is a UUID generated ONCE in website acceptance transaction.
cancel/ack body is {requestDigest}. Identity mismatch is 409.
Never send owner, Cookie, GitHub credentials, quotas or arbitrary artifact URLs.

## Immutable submission

PUT exact keys: {protocolVersion:1,requestDigest:lowercase-sha256,query:string,days:int,
generationConfig:string,expiresAt:int-UTC-epoch-seconds}.
days is 7/30/90/180/365; query keeps 2..120 character bound.
expiresAt is immutable at acceptance, at most 7 days ahead.
For newly created website requests, the configured TTL is capped at 7 days minus
5 minutes before computing expiresAt. This reserves a bounded clock-skew margin
without weakening engine expiry validation; shorter configured TTLs stay unchanged.
Existing outbox deadlines/digests are never recalculated, including after restart,
delivery retries, configuration changes or an unknown delivery result. The margin
only changes new execution-request deadlines; report retention remains 30 days
from actual completion.
Use research_workbench.engine_protocol.request_digest over the other five fields:
canonical JSON ensure_ascii=False,sort_keys=True,separators=(",",":"),allow_nan=False;
UTF-8 SHA256.

Same ID/digest returns original including failure/cancellation. Different input/digest:
409 execution_conflict. Cleared ID:409 execution_gone, never resurrected.
Unknown expired request:422 execution_expired. Configuration mismatch:409 configuration_changed.
Those two rejections never started. Already accepted IDs stay queryable after expiry.
Timeout is UNKNOWN: GET same ID before resending SAME immutable request.
Never refund uncertainty, change ID or start a second model attempt automatically.

## Status

Successful metadata responses directly return:
{protocolVersion:1,executionId,requestDigest,generationConfig,
 status:queued|running|complete|failed|cancelled|cleared,started:bool,stage:string|null,
 createdAt:number,updatedAt:number,startedAt:number|null,finishedAt:number|null,
 revision:positive-int,cancelRequested:bool,errorCode:string|null,
 artifacts:{format:{sha256,bytes,version,contentType}}}.
Times are UTC epoch seconds; revision increases monotonically. Website checks ID/digest/
revision/terminal monotonicity. started is durable and never resets.
Stages retain known research names, unknown never invents progress.
Errors: {detail:{code,message}}, no private input, exception, URL or token.

Complete requires html+json. PDF optional, missing does not fail other formats.
Artifact version=1, immutable; Content-Length/type and ETag match metadata hash.
Website uses configured origin, fixed ID, allowlisted format, no redirects; validates
version/size/SHA256 and archives bytes after checking tombstone/expiry/ownership.
Each artifact max 64 MiB. Duplicate results never cause another charge.

Cancelling a never-accepted UUID atomically stores cancelled/started=false with the
supplied digest; a delayed matching PUT returns that cancellation and cannot start.
Unknown cancellation is a successful status object, not a 404. Different digest is 409.
Queued cancel never starts. Running cancel is cooperative at progress/final commit;
cancelRequested can stay true while computation unwinds. Late completion is discarded.
Cleanup retains ID/digest/started facts. Engine restart preserves queued; old running
becomes failed/errorCode=interrupted/started=true, no automatic rerun.
Website restart reconciles mapping, never calls old local recover_interrupted.
Safe error codes: generation_failed,interrupted,configuration_changed,execution_expired,
cancelled. Only confirmed before-start failure can refund ONCE; unknown cannot.

## Parallel composition

Package: server/src/research_workbench. Shared modules T04; auth T01; research T02.
T01 keeps auth exports, database/Cookie/CSRF compatibility.
T02 supplies research.ResearchStore/ResearchConfig/ResearchService/RemoteDispatcher,
research.engine_client.EngineClient. EngineClient(config:EngineConfig|None) supports
offline/unconfigured history. RemoteDispatcher(store,client,*,clock=time) exposes
start/notify/stop/ready; ResearchService keeps worker=dispatcher compatibility.
T02 owns durable dispatch/reconcile/cleanup and schema, without changing original IDs/
report bytes/usage. T04 app no longer calls recover_interrupted or imports upstream.
create_app supports engine_client and dispatcher_factory injections for controlled tests.

Backend-only settings: WORKBENCH_ENGINE_ORIGIN,TOKEN,GENERATION_CONFIG and optional
WORKBENCH_ENGINE_ALLOW_PRIVATE_HTTP. Shared EngineConfig is in engine_protocol and
WorkbenchConfig.engine. Missing config means history-only, unavailable generation.
No fallback local/anonymous executor.
