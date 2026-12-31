---
title: "Sentin8:Post - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-post/edit/main/DESIGN.md
---
# Sentin8:Post - Detailed Design Document

## 1. Scope & Context

Sentin8:Post is the multi-channel notification service: producers enqueue
into their OWN local `post_outbox` queue (DBX - same transaction as
their domain change), a per-service pusher drains it to Post's
`POST /v1/send` (M2M, Shield-gated), the relay drains `post.inbox`, the
View channel always delivers (in-app messages), external gateways
(email/sms/push/web_push/mail) are additive, and every delivered message
produces `sentin8:notification:*` events on the Bus. Post also carries a
**local** Shield admin surface (policy sets, relations, attributes,
decisions) rather than mounting the shared generic one.

- **Owns** (schema `post`): `inbox` (message queue - the domain record),
  `deliveries` (per-channel delivery records + retry state), `gateways`
  (provider config by scope, secret-reference-only credentials),
  `dlq` (failed external deliveries), `outbox` (DBX producer for policy
  events), `audit_journal`.
- **Does NOT own**: the sending services' domain changes (they write the
  inbox in their own transactions), gateway providers' credentials
  (referenced via `secret_ref`, resolved at delivery time), and the
  Shield substrate (`sys.policy_sets` - post stores tenant sets there
  through its admin surface and reads for evaluation).

```mermaid
graph TD
    subgraph PRODUCERS["Producers (DBX - local post_outbox + pusher)"]
        SYS["sentin8:sys (sys.post_outbox → sys-post pusher)"]
        AUTH["sentin8:auth (auth.post_outbox → auth-post pusher)"]
        API_C["any service via POST /v1/send"]
    end
    subgraph POST["sentin8:post"]
        API["/v1/send · /v1/messages · /v1/dlq · /v1/gateways"]
        REL["inbox_relay<br/>LISTEN post_inbox_changed · batch 50 · 5s poll"]
        VIEW["view channel (always)"]
        GW["provider adapters (email8/smtp_relay/twilio/sns/voip.ms/sentin8:sms/push)"]
        SEC["secret_ref resolution"]
        I[("post.inbox")]
        DL[("post.deliveries")]
        DLQ[("post.dlq")]
        OB[("post.outbox (policy events)")]
    end
    BUS["sentin8:bus"]
    AUTH["sentin8:auth (JWKS)"]
    SECRETS["sentin8:secrets"]
    SYS & AUTH_C["auth"] -- "pusher · M2M post:write · POST /v1/send" --> API
    API_C -- "M2M · Shield post:write" --> API
    API --> I
    REL --> I
    REL --> VIEW & GW
    GW -- "resolve_credential (secret_ref)" --> SECRETS
    REL & API -- "DirectBusClient produce<br/>family notifications" --> BUS
    GW --> DL
    ADM["Admins"] -- "Shield post:policy:* · target_env_id" --> PAD["policy_admin (local)"]
    PAD --> OB
```

Trust boundary: gateway credentials never live in `gateways.config` as
plaintext - only secret references; the producer identity of an inbox
row is derived from the verified token (`stream_family = claims.sub`),
never from caller-supplied fields.

## 2. Runtime Architecture

| Module | Role |
|---|---|
| `handlers.rs` | Send/list/get/content/read, DLQ list/replay, gateway CRUD + test; `SendMessageRequest/Response` DTOs; unread-count computation. |
| `inbox_relay.rs` | The delivery engine: PgListener (`post_inbox_changed`) + 5s safety poll; batch 50 undelivered rows ordered by created_at; view-channel first; terminal mark-delivered. |
| `policy_admin.rs` | Local Shield admin surface (sets/relations/attributes/decisions) with target_env_id enforcement, write-time validation, 64 KiB caps, policy-family event emission. |
| `auth.rs` / `policy.rs` | Verify wrappers; Shield bridge (full live evaluation). |
| `admin_ui.rs` | SDUI pages (messages, gateways/new, dlq, relations, attributes) + data endpoints. |
| `server.rs` | State build (shell pool, DCR bus client, relay spawn) + routes. |

```mermaid
graph TD
    subgraph EDGE["Edge (shell middleware)"]
        MW["counter · TLS context · logging · correlation · CORS"]
    end
    subgraph API["API layer"]
        H["handlers.rs"]
        PA["policy_admin.rs (local)"]
        ADM["admin_ui.rs"]
    end
    subgraph DOMAIN["Delivery domain"]
        REL["inbox_relay (spawned)"]
        VIEW["view-channel insert"]
        GWD["provider adapters (priority failover)"]
        SEC["secret_ref resolve"]
        EV["notification events (BusClient)"]
        PEV["policy events (outbox)"]
    end
    subgraph STORAGE["Storage"]
        I[("post.inbox")]
        DL[("post.deliveries")]
        DLQ[("post.dlq")]
        OB[("post.outbox")]
        POOL[("PgPool ≤ 3")]
    end
    MW --> H & PA & ADM
    H --> I & DL
    REL --> I & DL & GWD & VIEW
    GWD --> SEC & DLQ
    H --> EV["BusClient produce"]
    PA --> PEV
    PEV --> OB
```

**Delivery lifecycle (the core family):**

```mermaid
sequenceDiagram
    autonumber
    participant P as Producer
    participant I as post.inbox
    participant R as inbox_relay
    participant D as post.deliveries
    participant B as BusClient
    participant G as Provider adapter (email8 / twilio / sns / voip.ms / sentin8:sms / push)

    P->>I: INSERT (same tx as domain change)<br/>stream_family = token sub
    Note over I: AFTER INSERT → pg_notify post_inbox_changed
    R->>I: drain ≤ 50 undelivered (created_at order)
    R->>D: deliveries (view, delivered) - source of truth
    R->>G: dispatch per channel matrix
    G->>G: resolve secret_ref (zeroize-on-drop)
    alt gateway failure (retry curve → DLQ)
        Note over G: log only - no retry enqueue yet
    end
    R->>I: UPDATE delivered = true, delivered_at
    R->>B2["bus: POST /v1/produce"] 
    R->>B: sentin8:notification:received<br/>family notifications · idempotency_key = id
    alt produce fails
    Note over P,G: debug log, delivery already terminal
    end
```

## 3. Data Model

```mermaid
erDiagram
    INBOX ||--o{ DELIVERIES : "inbox_id"
    INBOX ||--o{ DLQ : "failed channels"
    NOTIFICATION_PREFERENCES ||..|| INBOX : "fan-out filter"
    TEMPLATES ||..o{ INBOX : "metadata.template_key"
    INBOX {
        uuid id PK
        uuid env_id
        text stream_family "producer identity (token sub)"
        text message_type
        text category "transaction|security|marketing|system"
        text priority "low|normal|high"
        uuid recipient_user_id
        text recipient_email
        text recipient_phone
        text recipient_device_token
        text subject
        text body
        text body_format "text|html|markdown"
        jsonb metadata
        boolean delivered
        timestamptz read_at
    }
    DELIVERIES {
        uuid id PK
        uuid inbox_id FK
        text channel "view|email|sms|push|web_push|mail"
        text status "pending|sent|delivered|failed|dlq"
        int retry_count
        int max_retries
        timestamptz next_retry_at
        text gateway_message_id
    }
    GATEWAYS {
        uuid id PK
        uuid env_id
        text scope "sys|org|env"
        text channel
        text provider
        jsonb config "secret_ref only"
        boolean is_enabled
        int priority "lower first; failover order"
    }
    DLQ {
        uuid id PK
        uuid inbox_id FK
        text channel
        text error
        int retry_count
    }
    NOTIFICATION_PREFERENCES {
        uuid id PK
        uuid env_id
        uuid user_id
        text_array muted_categories
        int quiet_hours_start "nullable, UTC hour"
        int quiet_hours_end "nullable, UTC hour"
    }
    TEMPLATES {
        uuid id PK
        uuid env_id
        text template_key
        text locale
        text subject
        text body
        text body_format
    }
```

- `post.inbox` - the domain queue: category/priority/body_format CHECKs,
  undelivered + unread partial indexes, env + recipient indexes, INSERT
  NOTIFY trigger. RLS FORCE with select/insert/update (no delete policy).
- `post.deliveries` - one row per channel attempt with the retry
  machinery (`retry_count`, `max_retries` 3, `next_retry_at` partial
  index), driven by the relay: the first attempt stamps the in-flight
  count, the failure path schedules the backoff curve
  (1s → 5s → 30s → 2m → 10m) and lands the row in DLQ when the budget
  is spent.
- `post.gateways` - scope-tiered (`sys`/`org`/`env`); the handler's
  sys/org 403 gate is mirrored in RLS: every row is env-pinned (sys/org
  rows live in the system env), and platform-tier mutations additionally
  require the `sentin8:sys:admin` scope stamp on the writing context
  (`sentin8_has_scope`) - the former `sentin8_bypass_rls()` branches are
  dead (§6.7) and removed. Gateway delete is row-aware: read the row's
  env/scope, re-stamp the ROW's env as the deleting context, delete with
  the explicit predicate.
  explicit WHERE is the primary filter (sys/org forced to
  `SYSTEM_ENV_ID`; sys/org writes are platform-admin-gated).
- `post.dlq` - landed external failures; replay resets the inbox row to
  undelivered and re-pends the delivery.
- `post.outbox` / `post.audit_journal` - generated DBX tables (policy
  events + journal).

```mermaid
stateDiagram-v2
    direction LR
    state INBOX_ROW {
        [*] --> UNDELIVERED: insert (producer tx)
        UNDELIVERED --> DELIVERED: relay drain (view + gateways)
        DELIVERED --> READ: /messages/{id}/read (COALESCE read_at)
        DELIVERED --> UNDELIVERED: DLQ replay reset
    }
    state DELIVERY {
        PENDING --> SENT: gateway accepted
        PENDING --> FAILED: gateway error
        PENDING --> DLQ_STATUS: retries exhausted (schema-supported)
        SENT --> DELIVERED_S: provider confirm
    }
```

## 4. API Surface

| Endpoint | Method | Gate | Notes |
|---|---|---|---|
| `/v1/health` | GET | none | liveness. |
| `/v1/send` | POST | Shield `sentin8:post:write` | inbox-first insert; `stream_family` from the token. |
| `/v1/messages` · `/v1/messages/{id}` · `/content` | GET | Shield `sentin8:post:read` | list/get + deliveries join + body. |
| `/v1/messages/{id}/read` | POST | Shield `sentin8:post:read` | idempotent; emits the read receipt `sentin8:post:notification:read` via the local outbox in the SAME transaction. |
| `/v1/dlq` · `/v1/dlq/{id}/replay` (alias `/v1/messages/{id}/replay`) | GET/POST | read / `post:write` | replay re-pends the delivery. |
| `/v1/gateways` | GET/POST | read / `post:write` | sys/org creation requires `sentin8:sys:admin`; env forced to `SYSTEM_ENV_ID`. |
| `/v1/gateways/{id}` (+ `/delete` alias) | DELETE/POST | `post:write` | SDUI alias. |
| `/v1/gateways/test` | POST | `post:write` | dispatch smoke through the adapter seam. |
| `/v1/admin/ui/{page}`, `/v1/admin/{resource}` | GET | `has_any_scope(post:read|post:write|sys:admin|sys:org:admin|sys:env:admin)` | `target_env_id` required. |
| `/v1/admin/policy-*`, `/v1/admin/relations*`, `/v1/admin/attributes*` | mixed | `sentin8:post:policy:read|write` + Shield | local admin surface (not the shared generic). |
| `/openapi.json` | GET | shell | 11 paths. |

Event flow:

```mermaid
flowchart LR
    subgraph NOTIF["notification:received (direct BusClient)"]
        R[inbox_relay] -->|"sentin8:notification:received<br/>family notifications · key = id"| BUS
    end
    subgraph OUTBOX["notification:read (local outbox, same tx as the read)"]
        READ[mark_message_read] --> OB[("post.outbox")]
        OB -- "shell relay\nfamily notifications" --> BUS2["bus: bus:{env}:notifications"]
    end
    subgraph POLICY["policy events (outbox)"]
        PA[policy_admin mutation] --> OB2[("post.outbox")]
        OB2 -- "shell relay" --> BUS3["bus: family policy"]
    end
```

Emitted notification events:

- **`sentin8:notification:received`** - produced directly by the inbox
  relay on View delivery (fire-and-forget). Payload is complete:
  `{user_id, title, body, category, resource_type, resource_id, metadata, unread_count}`
  with `publisher_subject: "sentin8:post"`.
- **`sentin8:post:notification:read`** - the read receipt:
  `mark_message_read` inserts a local `post.outbox` row in the SAME
  transaction as the `read_at` update (outbox-first §6.7 - exactly once
  with the domain change; the shell relay produces it to the
  `notifications` family). Payload is complete:
  `{user_id, notification_id, env_id, read_at, unread_count}` with
  `publisher_subject` = the caller's token subject. ENV CONTRACT: the
  outbox row carries `SYSTEM_ENV_ID` (the relay produces with post's
  system-env M2M token; a caller-env row is rejected 403 cross-tenant)
  - the target env rides the payload, the same discipline as sys's
  `audit_tx` fan-out. The BFF's SSE consumer filters on `user_id` and
  reads `unread_count`, so a device badge updates within one hop.

## 4.1 Provider Adapters (per-channel routing)

Each external channel resolves its enabled gateway rows, in priority order,
and dispatches through a real provider adapter behind the `GatewayRow ->
provider` seam (`src/providers.rs`, `src/providers_http.rs`).

| Channel | Provider | Transport | Credential |
|---|---|---|---|
| `email` | `email8` | `POST {email8-mta}/v1/send` (M2M `post-email8` workload cert) | none - certificate |
| `email` | `smtp_relay` | `POST {config.gateway_url}` | `secret_ref` (optional) |
| `sms` | `twilio` | `POST /2010-04-01/Accounts/{sid}/Messages.json` (Basic auth) | `auth_token_ref` |
| `sms` | `sns` | AWS SigV4 `Publish` (`PhoneNumber`) | `secret_key_ref` (optional `session_token_ref`) |
| `sms` | `voip.ms` | `POST https://voip.ms/api/v1/rest.php` (`method=sendSMS` / `sendMMS`, form body) | `api_password_ref` |
| `sms` | `sentin8:sms` | `POST {sms}/v1/send` (M2M workload cert) | workload cert, no secret |
| `push`, `web_push` | `sentin8:push` | `POST {push}/v1/deliver` (M2M `post-push` workload cert) | none - certificate |

```mermaid
flowchart TD
    I["post.inbox row"] --> C{"external_channels(category, email, phone)"}
    C -->|email| GE["routes_for_channel(env, 'email')<br/>env row(s) then platform rows, priority ASC"]
    C -->|sms| GS["routes_for_channel(env, 'sms')"]
    C -->|push / web_push| GP["routes_for_channel(env, 'push'|'web_push')"]
    GE -->|"provider=email8"| E8["POST /v1/send<br/>M2M post-email8 cert"]
    GE -->|"provider=smtp_relay"| SR["POST config.gateway_url"]
    GS -->|"provider=twilio"| TW["Twilio Messages API<br/>auth_token_ref"]
    GS -->|"provider=sns"| SNS["SNS Publish (SigV4)<br/>secret_key_ref"]
    GS -->|"provider=voip.ms"| VM["VoIP.ms REST sendSMS / sendMMS<br/>api_password_ref"]
    GS -->|"provider=sentin8:sms"| SMS["Sentin8:SMS POST /v1/send<br/>post-sms cert, self-hosted modem"]
    GP -->|"provider=sentin8:push"| PU["POST /v1/deliver<br/>M2M post-push cert"]
    E8 & SR & TW & SNS & VM & PU --> R{"ProviderError"}
    R -->|"Retryable (429 / 5xx / transport)"| F{"more routes?"}
    F -->|yes| NEXT["next route (failover)"]
    F -->|no| CURVE["backoff curve -> retry"]
    R -->|"Permanent (4xx)"| DLQ["post.dlq immediately"]
    R -->|"Credential (secrets unavailable)"| CURVE
```

**Selection.** `routes_for_channel` reads the env's own enabled gateway
rows (env context), then the platform-plane rows (SYSTEM_ENV_ID context),
returning `env` before `org` before `sys`, ordered by `priority` ascending
(lower first). The first row is primary; later rows are failover targets.

**Failure typing.** A provider answers a typed `ProviderError`:
`Retryable` (429 rate limit, 5xx, transport failure), `Permanent` (4xx the
provider will keep rejecting - a rejected number or sender), `Credential`
(a `*_ref` that could not be resolved). Retryable and Credential keep the
delivery pending and follow the backoff curve; Permanent lands the delivery
in `post.dlq` immediately without burning the retry budget. A retryable
failure on the primary fails over to the next route before the schedule sees
it.

**Credentials.** Every credential is a `*_ref` key in `gateways.config`,
resolved tenant-scoped from Sentin8:Secrets at dispatch time (the
`post-gateways` workload presents `x-sentin8-target-env-id`; secrets
DESIGN.md §5). `resolve_ref` fails with `ProviderError::Credential` when the
reference is missing or unresolvable. Plaintext never enters the database,
never appears in a response, and is zeroized on drop. The email/push
providers use a workload certificate and store no secret at all; the email
adapter derives the env's `email8:mta` host from `sys.environments` /
`sys.organizations` (declared cross-schema SELECT grants) unless the gateway
row names `base_url` explicitly.

**Write-time validation.** `POST /v1/gateways` validates the `(channel,
provider)` pair (`ProviderKind::parse`) and rejects an unsupported pair with
422 - the adapter seam never silently stubs an unknown provider. The
`priority` field accepts a JSON number or a numeric string because the SDUI
form submits its text fields as strings; a non-numeric string is a 422.

**VoIP.ms transport.** VoIP.ms is one endpoint (`POST
https://voip.ms/api/v1/rest.php`) whose operation is the `method` form field;
every request carries `api_username` and `api_password` and the adapter
sends `content_type=json` so the answer is JSON. Config:
`api_username` (identifier, non-secret), `did` (the sender DID; `from_number`
is accepted as an alias), `api_password_ref` (secret reference). The
DID's SMS dialing mode (NANPA 10-digit or E164) is a `setSMS` setting
configured in the portal, not a per-send parameter. The destination is
`msg.recipient_phone`. Because the API answers
200 for business errors, the failure taxonomy comes from the JSON `status`
code, not the HTTP status:

- `success` -> receipt with the `sms` / `mms` message id.
- `api_limit_exceeded`, `method_maintenance`, `sms_wait_message`,
  `sms_failed` -> `Retryable` (per-minute API cap, maintenance window,
  DID cooldown, deferred carrier failure).
- `invalid_credentials`, `ip_not_enabled`, `api_not_enabled`,
  `missing_credentials` -> `Credential` (the operator fixes the API password
  or the server IP allowlist).
- `invalid_did`, `missing_did`, `invalid_dst`, `invalid_contact`,
  `invalid_from_number`, `invalid_to_number`, `message_empty`, `sms_toolong`,
  `sms_apply_regulations`, `missing_method`, `invalid_method` -> `Permanent`.

`sendSMS` accepts at most 160 characters and VoIP.ms answers `sms_toolong`
above that rather than segmenting. The adapter therefore selects the method
from the body length: a body of 160 characters or fewer (by Unicode scalar
value) uses `sendSMS`; a longer body uses `sendMMS` (same `did` / `dst` /
`message` fields, 2048-character ceiling, no media) so a long notification
still delivers as one message and the inbox row is never rewritten or split.
A body above 2048 characters is `Permanent` before the call is made (no
request is spent on a payload the provider would reject). `limit_reached`
(the default 100 API SMS per day) is `Retryable` - the daily quota resets.

## 4.2 Service SDK (mini-facade)

The repo is one cargo workspace: the service binary + its SDK mini-facade
(SDD §3.1). Consumers pin the repo by git tag `post-sdk-vX.Y.Z`
(`sentin8-post-sdk`), never by path, and import through the facade:

```
sentin8-post/
├── src/                      # the service (depend on sdk/facade for the wire types)
└── sdk/
    ├── crates/
    │   ├── post-contracts/   # SendMessageRequest/Response, MessageSummary,
    │   │                     # MessageDetail, DeliveryAttempt, MessageContent,
    │   │                     # ListMessagesQuery, DlqEntry + scope constants
    │   └── post-client/      # PostClient: certificate-presenting HTTP client
    └── facade/               # sentin8-post-sdk (re-exports client + contracts)
```

**Single source for the wire types.** The service's handlers import the DTOs
from `sentin8_post_sdk::contracts` (`pub use` in `handlers.rs`), so the served
OpenAPI schemas and the client's types are the same Rust definitions - the
producer payload and the endpoint cannot drift. `post-contracts` carries no
I/O (serde + utoipa only).

**Client surface** (`PostClient`):

| Method | Endpoint | Gate |
|---|---|---|
| `send(env, &SendMessageRequest)` | `POST /v1/send` | `sentin8:post:write` |
| `list_messages(env, &ListMessagesQuery)` | `GET /v1/messages` | `sentin8:post:read` |
| `get_message(env, id)` | `GET /v1/messages/{id}` | `sentin8:post:read` |
| `get_content(env, id)` | `GET /v1/messages/{id}/content` | `sentin8:post:read` |
| `mark_read(env, id)` | `POST /v1/messages/{id}/read` | `sentin8:post:read` |
| `list_dlq(env)` / `replay_dlq(env, id)` | `GET /v1/dlq` · `POST /v1/dlq/{id}/replay` | read / `post:write` |

**Identity and tenancy.** `PostClient::with_workload_identity(base_url, ca,
cert, key)` presents the caller's Acme client certificate on every call (the
`post-*` workload identity - no bearer token); `new_dev_plain` is the
loopback-only test constructor. Every method takes the target `env` and sends
it as `x-sentin8-target-env-id` (the platform tenancy contract), so one
client serves a cross-tenant outbox drain.

**Send API addressability.** `SendMessageRequest` carries every recipient
column the inbox stores - `recipient_user_id`, `recipient_email`,
`recipient_phone`, `recipient_device_token` - so the SMS and device-token
channels are reachable through the public send API (previously only
`metadata.recipient_phone` worked, a producer-side workaround). The insert
writes all four; the detail response surfaces them.

**Release and consumption.** The SDK crates ship in this repo and are
consumed by git tag `post-sdk-v1.0.0` (the `sdk-release` lane, CICD §2.2)
with a `cargo` `[patch]` pointing at the sibling checkout for local
iteration. A `[patch]` alone does NOT let a consumer compile before the tag
exists: cargo resolves (fetches) the git source named by the dependency
before it applies the patch, so the consumer pin must name a real tag.
Consequently, the three platform pushers that hand-rolled the `/v1/send`
payload (`sentin8-sys` `sys-post`, `sentin8-auth` `auth-post`, `sentin8-bff`
`bff-post`) migrate to `PostClient::send` in the same change that cuts the
first `post-sdk-v1.0.0` tag - until then they keep their inline payload and
continue to send the same wire shape the contracts now type.

## 5. Cross-Cutting Concerns

- **Authentication**: shared bearer verify; the Shield enforced
  scope-mirror set is the only gate (no per-handler scope check); admin
  surfaces add the explicit 5-scope list.
- **Tenant resolution + RLS**: context set on the same pooled connection
  as every query (send also passes the `stream_family` GUC); policy
  admin requires `target_env_id` (400 when missing).
- **Idempotency**: mark-read is idempotent (`read_at = COALESCE`); Bus
  produces carry idempotency keys (`{id}`, `read-{id}`) for
  effectively-once badge counting; the view-channel insert dedupes by
  `(inbox_id, channel)` semantics (single insert per drain).
- **Secrets**: gateway credentials only by `*_ref` keys in
  `gateways.config` (`auth_token_ref`, `secret_key_ref`, `secret_ref`),
  resolved tenant-scoped at dispatch time via
  `sentin8_secrets_sdk::secrets::resolve_credential_as_env` (the
  `post-gateways` workload holds `sentin8:secrets:secret:read`; secrets
  DESIGN.md §5 - zeroize-on-drop, never logged). The email8 and push
  providers need no secret (workload-certificate identity). The SMTP relay
  endpoint itself is declared in `config.gateway_url` (non-secret) and is a
  tenant-supplied target: it must be `https` and is fetched through the
  egress guard (§8 invariant 10).
- **Audit journaling**: `post.audit_journal` for Shield decisions +
  policy-admin writes (fire-and-forget, context-first); the Sys pusher
  is not wired here yet.
- **Graceful drain / TLS posture**: shell-owned.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A[boot: drain pre-existing undelivered] --> B[LISTEN post_inbox_changed]
    B -->|connect/listen fails| PO[poll-only mode 5s]
    B -->|ok| C[NOTIFY wake + 5s safety poll]
    C --> D[batch ≤ 50 undelivered]
    D --> E[view insert] --> F[BusClient produce notification]
    F -->|fail| LOG[debug log; delivery already terminal]
    D --> GW[provider dispatch]
    GW -->|email8 / smtp_relay| SMTP[email provider POST]
    SMTP -->|success| OKD[deliveries SENT]
    SMTP -->|retryable| RETRY[next_retry_at + failover/DLQ]
    GW -->|permanent 4xx| DLQ[post.dlq immediately]
    GW -->|"no route"| LG[channel off]
    GWD2[credential resolve fail] --> W2[Credential error - retry on curve]
    ERR[relay drain error] --> S2[2s sleep; retry next wake]
    LERR[listener error] --> RC[1s reconnect + re-listen]
    REP[replay: DELETE dlq → inbox undelivered → deliveries pending] --> A
```

- **Crash recovery**: the relay drains pre-existing undelivered rows at
  startup before entering the listen loop.
- **External-channel failures** ride the adapter seam: every channel
  dispatches through its configured provider (`email8` / `smtp_relay` /
  `twilio` / `sns` / `voip.ms` / `sentin8:sms` / `sentin8:push`, §4.1). A retryable failure follows
  the backoff curve (1s → 5s → 30s → 2m → 10m) and fails over to the next
  route when one is configured; a permanent failure lands the delivery in
  the DLQ immediately. `simulate_failure` in a gateway config turns every
  attempt into a retryable failure so the curve and DLQ are exercisable
  without a provider. The View record is the source of truth and delivery
  stays terminal.
- **Replay**: resets the inbox row to undelivered + re-pends the
  delivery rows so the relay re-drains (missing ids currently return OK
  without a 404).
- **Policy admin failures**: invalid Shield text → 422 at write time;
  platform-origin overwrite → 409; size caps → 413; event-emit failure →
  warn (hot-reload delay only).
- **Unread count** degrades to 0 on error (badge understates, never
  fails the read).

## 7. Concurrency & Performance Model

```mermaid
graph LR
    SEND["POST /v1/send"] --> TX["INSERT inbox RETURNING id<br/>(context + stream_family GUC)"]
    REL["inbox_relay task<br/>batch 50 · 5s poll · NOTIFY wake"] --> I[("post.inbox")] --> DL[("post.deliveries")]
    REL --> PROD["BusClient produce (DCR)"]
    OB["shell outbox relay<br/>(post_outbox_changed · batch 100)"] --> OBX[("post.outbox")]
    HOT["policy hot-reload SSE<br/>(2s reconnect)"]
    SPAWNS["one-shot spawns ×mutation<br/>(relations/attrs events)"]
    AUD["Shield decision audit writes (spawned)"]
    POOL[("PgPool ≤ 3")]
    TX --> POOL
```

- The relay is the only background consumer; batch 50 keeps per-connection
  work short; view-channel first keeps the record authoritative.
- Hot paths: unread/unread-count queries (partial indexes), the relay
  drain (undelivered partial index), policy evaluation (relation slice
  capped at 10,000 tuples - over-cap fails closed).
- No Valkey dependency in post itself (metrics channels are shell-owned);
  `PostConfig.valkey_url` is parsed but unused.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

1. **Inbox-first**: a producer's domain change and the inbox row commit
   atomically (post outage never loses a notification); producer identity
   rides the verified token (`stream_family = sub`), never caller input.
2. The View channel always delivers (record of truth) before any
   external gateway attempt; delivered rows are terminal.
3. Gateway credentials are secret references only - plaintext provider
   tokens never touch the database; resolution failures proceed without
   credentials rather than failing the notification.
4. RLS context is set on the same connection as every query; event names
   are colon-only and envelopes self-contained (test-pinned).
5. `target_env_id` is required on policy admin + admin data (400 when
   missing); platform-origin policy rows are enroll-managed (PUT → 409,
   tenant-only delete) with mode-flip as the ops lever.
6. Policy writes validate at write time (422), cap text/schema at 64 KiB
   (413), start tenant sets in `shadow`, and bump `version` on upsert.
7. Gateway credentials never appear in responses or logs.
8. Sys/org gateway scope changes require platform admin before any
   tenant mapping happens.
9. No `unsafe` code; credential material is zeroize-on-drop via the
   shared secrets crate.
10. A tenant-supplied provider target rides the egress guard: `smtp_relay`'s
    `gateway_url` is validated as `https` before the client is built, and
    every tenant-configurable target (that URL, the provider `base_url`, the
    SNS region) is transported by a client that refuses redirects and
    interior addresses after DNS resolution unless the operator's allow list
    admits them. Fixed provider endpoints (Twilio, VoIP.ms, the regional SNS
    host built from a validated region label) use the plain client.


**Cross-env tenancy (hardening §3.23.4).** A caller-supplied `target_env_id`
(query param, `x-sentin8-target-env-id` header, or body `env_id`) is
admitted only when it is the token's own env, the caller is a platform
admin, the caller is an enrolled certificate workload, or the token is a
delegated token minted for that env. A scope on the token alone never
crosses an env boundary - `AuthContext::authorize_target_env` is the one
predicate.

## 9. Testing Strategy

```mermaid
graph TD
    U["Unit (13 pure)<br/>notification envelope + naming + idempotency +<br/>publisher identity · gateway dispatch matrix · DTO roundtrips"]
    P["Policy suite (11)<br/>enforced/shadow semantics · forbid-vs-permit ·<br/>write-time validation · role/relation/attr rules"]
    I["Integration (DB-gated via shared suite)"]
    E["E2E<br/>notification → Bus → BFF SSE (lifecycle)"]
    U --> P --> I --> E
```

- Pure tests pin the produce contract (envelope completeness, colon
  naming, idempotency keys, publisher identity), the external-channel
  dispatch matrix, the provider failure taxonomy (retryable vs permanent,
  channel/provider pairing), the AWS SigV4 signing helpers, and the Shield
  engine behavior through `load_from_rows`.
- **Deliberately NOT tested here**: live provider delivery (needs real
  credentials), relay timing (covered by relay integration), TLS
  (platform).

## 10. Open Questions

- The retry curve and priority failover are implemented in the adapters;
  provider-specific rate-limit handling (per-account throttles) may want
  its own limiter if a tenant's volume grows.
- `replay_dlq` returns 404 when the DELETE returns no row (mechanical).
- `delete_gateway` gains `AND env_id = $caller_env` (platform-admin bypass via
  `has_scope("sys:admin")`).
- The README's transport-tier wording is fixed to SSE (the code and design
  already agree).
- The audit-journal → Sys push loop rides the shared `push_journal_to_sys`
  shell task.

---

**Architecture & Design:** sentin8:post and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

