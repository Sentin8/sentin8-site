---
title: "Sentin8:Push - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-push/edit/main/DESIGN.md
---
# Sentin8:Push - Detailed Design Document

Sentin8:Push is the platform's push delivery adapter. It owns the device
registry, the live delivery of a notification over the platform's own stream, and
the device-provider delivery that reaches a client the platform cannot reach live.

It is a captain-managed `sentin8:*` service like every other platform service. It
runs no external sidecar and needs no third-party account for its primary path.

## 1. Scope & Context

### 1.1 What this service owns

- **Device registrations.** One row per `(env_id, user_id, device_id)` in
  `push.devices`, expiring after `SENTIN8_PUSH_DEVICE_TTL_DAYS`.
- **Live delivery.** `GET /subscribe`, a Server-Sent Events stream per connected
  client, held in-process and fanned out over a broadcast channel.
- **Device push.** The `PushProvider` trait with two adapters, `apns` and `fcm`,
  reached through Sentin8:Secrets for the credential.
- **Backlog replay.** A delivery that could not be sent live is retained and
  replayed when the device next opens its stream.
- **Delivery records.** `push.deliveries`, one row per delivery attempt, carrying
  status, attempt count and retry schedule.
- **The delivery API.** `POST /v1/deliver`, called by Sentin8:Post's `push`
  channel adapter.

### 1.2 What this service does NOT own

| Concern | Owner | Why not here |
|---|---|---|
| Message content, templates, preferences, the in-app `view` channel | Sentin8:Post | Post is the multi-channel message service; push is one channel it fans out to |
| Deciding that a notification should be sent | The producing service, via Post | Push is a transport, not a policy engine |
| User identity and tokens | Sentin8:Auth | Single identity plane |
| Provider credentials | Sentin8:Secrets | Secret-reference-only rule |
| Domain truth for hostnames | Sentin8:Sys | Never resolve tenancy from a hostname locally |
| Provider account provisioning | The operator | Push consumes a credential; it does not obtain one |

### 1.3 Transport selection - the three cases

```mermaid
flowchart TD
    D["POST /v1/deliver (from Post)"] --> L{"is the user<br/>SSE-connected?"}
    L -- yes --> S["SSE broadcast, via = sse"]
    L -- no --> E["load the user's device rows"]
    E --> R{"expired<br/>registration?"}
    R -- yes --> B["row pending, provider = backlog"]
    R -- no --> P{"provider AND<br/>token_ref present?"}
    P -- yes --> PR["row pending, provider = apns/fcm"]
    P -- no --> B
    PR -.->|"delivery_relay"| T["provider send"]
    B -.->|"device opens /subscribe"| RP["replayed over SSE"]
```

Three cases, in order:

1. **Connected.** At least one client for `(env_id, user_id)` holds an SSE
   stream, so delivery is one in-memory broadcast: no device row is read, no
   provider is called, no third party is involved. The response is
   `{delivered: n, pending: 0, via: "sse"}`.
2. **Disconnected, with a provider and a token reference.** A `pending` row is
   recorded with that provider and the delivery relay attempts the send. This is
   what makes **iOS background delivery** work, because iOS suspends the app and
   will not keep an SSE connection alive. APNs is therefore mandatory for iOS;
   FCM is its Android counterpart.
3. **Disconnected, with no usable provider path.** A `pending` row is recorded
   with `provider = backlog` and replayed over SSE when the device next opens a
   stream. This is the "offline now, online later" path, and it is why the
   platform works with no provider credential configured at all. An **expired
   registration** takes this branch too: the device will re-register, and
   treating it as backlog keeps the delivery recoverable.

### 1.4 System context

```mermaid
graph TD
    subgraph POST["sentin8:post"]
        API["/v1/send"]
        REL["inbox_relay"]
        GW["push channel adapter"]
    end

    subgraph PUSH["sentin8:push"]
        SSE["GET /subscribe (SSE hub)"]
        DAPI["/v1/devices - /v1/deliver"]
        REG[("push.devices")]
        DEL[("push.deliveries")]
        SEL["dispatch::plan"]
        AP["apns adapter"]
        FC["fcm adapter"]
    end

    CLIENT["mobile app (SSE + local notification)"]
    SECRETS["sentin8:secrets"]
    APPLE["APNs"]
    GOOG["FCM"]

    API --> REL
    REL --> GW
    GW -- "M2M sentin8:push:deliver:write<br/>POST /v1/deliver" --> DAPI
    DAPI --> REG
    DAPI --> DEL
    DAPI --> SEL
    DAPI -. "connected" .-> SSE
    SEL -. "offline + token_ref" .-> AP
    SEL -. "offline + token_ref" .-> FC
    AP -- "HTTP POST + provider JWT" --> APPLE
    FC -- "HTTPS send" --> GOOG
    SSE -- "text/event-stream" --> CLIENT
    APPLE -- "push transport" --> CLIENT
    GOOG -- "push transport" --> CLIENT
    AP -- "secret_ref resolve" --> SECRETS
    FC -- "secret_ref resolve" --> SECRETS
    CLIENT -- "bearer token<br/>POST /v1/devices" --> DAPI
```

Trust boundaries: Post and Push are separate processes with separate credentials;
the only edge between them is the M2M `POST /v1/deliver` call. Push holds no
provider credential in a table - only a reference into Sentin8:Secrets.

## 2. Runtime Architecture

### 2.1 Components

```mermaid
graph TD
    subgraph API_LAYER["API layer (axum, src/server.rs)"]
        DEV["handlers::register_device<br/>POST /v1/devices"]
        REV["handlers::revoke_device<br/>DELETE /v1/devices/{id}"]
        DLV["handlers::deliver<br/>POST /v1/deliver"]
        SUB["handlers::subscribe<br/>GET /subscribe (SSE)"]
        ADM["handlers::admin_deliveries<br/>GET /v1/admin/deliveries"]
    end

    subgraph DOMAIN["Domain"]
        HUB["hub::Hub<br/>(env,user) to broadcast::Sender"]
        PLAN["dispatch::plan<br/>transport selection"]
        AUTH["auth::verify_cert_or_token"]
    end

    subgraph PROVIDERS["Provider adapters (PushProvider)"]
        AP["apns"]
        FC["fcm"]
    end

    subgraph STORAGE["Storage (schema push)"]
        D1[("devices")]
        D2[("deliveries")]
    end

    subgraph WORKERS["Background"]
        RELAY["delivery_relay, spawned at boot"]
    end

    DEV --> AUTH
    REV --> AUTH
    DLV --> AUTH
    SUB --> AUTH
    DEV --> D1
    REV --> D1
    SUB --> HUB
    SUB --> D2
    SUB --> D1
    DLV --> HUB
    DLV --> D1
    DLV --> D2
    DLV --> PLAN
    PLAN --> HUB
    RELAY --> D2
    RELAY --> D1
    RELAY --> AP
    RELAY --> FC
```

### 2.2 Request lifecycle - register a device

```mermaid
sequenceDiagram
    autonumber
    participant C as mobile app
    participant P as sentin8:push
    participant A as sentin8:auth
    participant D as push.devices

    C->>P: POST /v1/devices with device_id, platform, provider?, token_ref?
    P->>A: verify_cert_or_token (issuer, signature, expiry, audience)
    alt token invalid
        P-->>C: 401 unauthorized
    end
    P->>P: resolve env from X-Sentin8-Env-Id (injected by sentin8-tls)
    P->>P: set_tenant_context(env_id, user_id) - async, awaited, same connection
    P->>D: INSERT ... ON CONFLICT (env_id, user_id, device_id) DO UPDATE
    Note over P,D: expires_at = now() + SENTIN8_PUSH_DEVICE_TTL_DAYS
    P-->>C: 200 device_id and expires_at
```

### 2.3 Request lifecycle - delivery

```mermaid
sequenceDiagram
    autonumber
    participant PO as sentin8:post
    participant P as sentin8:push
    participant H as hub
    participant D as push.deliveries

    PO->>P: POST /v1/deliver (M2M)
    P->>P: verify_cert_or_token, require sentin8:push:deliver:write (or sys:admin)
    alt scope missing
        P-->>PO: 403 missing scope
    end
    P->>P: set_tenant_context(env_id, user_id)
    alt a live subscriber exists for this env and user
        P->>H: publish(event)
        H-->>P: subscriber count n
        P-->>PO: 200 delivered = n, pending = 0, via = sse
    else nobody streaming
        P->>D: SELECT devices WHERE env_id AND user_id
        loop each device
            P->>P: device_transport(device)
            P->>D: INSERT delivery pending with the chosen provider<br/>ON CONFLICT (env_id, device_id, idempotency_key) DO NOTHING
            alt duplicate key
                Note over P,D: no-op, so Post's at-least-once relay is deduplicated
            end
        end
        P-->>PO: 200 delivered = 0, pending = n, via = backlog
    end
```

The live path deliberately writes **no delivery row**: the broadcast is
synchronous and its subscriber count is the result, so there is nothing to retry.

### 2.4 SSE stream lifecycle and backlog replay

```mermaid
sequenceDiagram
    autonumber
    participant C as mobile app
    participant P as sentin8:push
    participant H as hub
    participant D as push.deliveries

    C->>P: GET /subscribe (text/event-stream)
    P->>P: verify_cert_or_token, resolve env, set_tenant_context
    P->>H: subscribe(env, user) - registered BEFORE the backlog read
    P->>D: SELECT pending WHERE env AND user AND provider = backlog<br/>ORDER BY created_at LIMIT 200
    loop each backlog row
        P-->>C: event: notification
        P->>D: UPDATE status = sent
    end
    loop while connected
        H-->>C: event: notification (live)
        Note over C,P: keep-alive comment every SENTIN8_PUSH_SSE_KEEPALIVE_SECS
    end
    C->>P: connection closes
    P->>H: drop the receiver
```

The receiver is registered **before** the backlog is read, so a live event can
never overtake the backlog and arrive out of order. The hub drops a key when its
last receiver goes away, plus a periodic sweep for keys whose subscribers all
vanished, so a stale entry cannot leak for the process lifetime.

The hub is process-local, so a client connected to replica A does not receive a
broadcast made on replica B. `/v1/deliver` therefore records a row for every
disconnected device and the relay retries it; delivery stays correct because the
idempotency key is unique per `(env_id, device_id, idempotency_key)`.

### 2.5 Delivery relay

Spawned at boot (`delivery_relay::spawn`). The relay is the only component that
performs a provider send - `POST /v1/deliver` never calls a provider, so a slow
provider cannot hold a request open.

```mermaid
sequenceDiagram
    autonumber
    participant R as delivery_relay
    participant D as push.deliveries
    participant S as sentin8:secrets
    participant PR as provider

    R->>D: claim up to N rows WHERE status = pending AND next_retry_at due<br/>ORDER BY created_at FOR UPDATE SKIP LOCKED
    loop each claimed row
        alt provider is backlog or sse
            R->>D: replay path owns it, no provider send
        else token_ref is NULL
            R->>D: retryable, schedule_retry
        else
            R->>S: resolve token_ref
            R->>PR: send payload with credential
            alt 2xx
                R->>D: status = sent, provider_message_id
            else 4xx permanent (token unregistered)
                R->>D: status = failed AND delete the device row
            else 5xx, 429, or unknown
                R->>D: attempts + 1, next_retry_at = backoff
            end
        end
    end
```

Backoff curve: 1s, 5s, 30s, 2min, 10min, then the final step repeats. It matches
Sentin8:Post's, so a notification that fails at both layers has one predictable
schedule. When `attempts` reaches `max_attempts` the row becomes `dlq`, and a
payload that cannot be decoded is marked `dlq` rather than retried forever.

## 3. Data Model

```mermaid
erDiagram
    DEVICES {
        uuid id PK
        uuid env_id
        uuid user_id
        text device_id
        text platform
        text provider
        text token_ref
        text app_version
        timestamptz registered_at
        timestamptz last_seen_at
        timestamptz expires_at
    }
    DELIVERIES {
        uuid id PK
        uuid env_id
        uuid device_id FK
        text notification_id
        jsonb payload
        text idempotency_key
        uuid user_id
        text status
        int attempts
        int max_attempts
        timestamptz next_retry_at
        text provider
        text provider_message_id
        text last_error
        timestamptz created_at
        timestamptz updated_at
    }
    PROVIDERS {
        uuid id PK
        uuid env_id
        text provider "apns|fcm"
        jsonb config "host+topic / project_id"
        text credential_ref "secrets:// reference"
        boolean is_enabled
        int priority
    }
    OUTBOX {
        uuid id PK
        uuid env_id
        text event_type
        text stream_family
        jsonb payload
        boolean relayed
    }
    AUDIT_JOURNAL {
        uuid id PK
        uuid env_id
        jsonb payload
        boolean pushed
    }

    DEVICES ||--o{ DELIVERIES : "receives"
```

Ownership notes:

- `devices` and `deliveries` are **env-scoped** (`env_id`), with RLS `ENABLE` +
  `FORCE`. `devices` carries a holder-scoped policy (a client sees and mutates
  only its own registrations); `deliveries` carries an env-scoped DML policy.
- `devices.user_id` and `deliveries.user_id` are **`UUID`**, not `TEXT`: the
  holder-match RLS helper returns `UUID`, and comparing a text column against it
  is a type error the migration rejects.
- `devices.token_ref` is a **secret reference**, never the token, and **may be
  NULL**: an SSE-only client needs no provider token. A `token_ref` that is a
  `scheme://` reference resolves tenant-scoped from Sentin8:Secrets at send
  time; a bare legacy value is treated as a literal.
- `providers` is **env-scoped** (`UNIQUE (env_id, provider)`), RLS `ENABLE` +
  `FORCE`: the environment chooses which device-push provider serves it
  (`apns` for iOS, `fcm` for Android), supplies its non-secret config (APNs
  `{host, topic}` or the FCM `{project_id}`) and a `credential_ref` reference.
  The relay reads it through the owner-side SECURITY DEFINER
  `push.sentin8_provider_for_env(env, provider)` (the relay has no tenant
  context). No provider literal (host, topic, project) is hardcoded.
- `devices` has `UNIQUE (env_id, user_id, device_id)`, so a re-registration
  replaces the row and a device cannot be claimed by a second user.
- `deliveries.device_id` is `ON DELETE SET NULL`, so a delivery stays auditable
  after its device row is gone. `deliveries.user_id` is denormalised for the same
  reason.
- `deliveries.payload` is stored, not re-fetched. Replay can happen long after
  Post's message row is pruned, so a replay that had to re-read Post could deliver
  a notification whose source no longer exists; storing it also keeps the replay
  path free of a cross-service call.
- `deliveries.provider` doubles as the **transport** for the attempt: `sse`,
  `apns`, `fcm`, or `backlog`.
- `deliveries` has `UNIQUE (env_id, device_id, idempotency_key)`, which is what
  makes Post's at-least-once relay safe.

Device lifecycle:

```mermaid
stateDiagram-v2
    [*] --> active: POST /v1/devices
    active --> active: re-registration refreshes expires_at
    active --> expired: expires_at passed
    active --> deleted: DELETE /v1/devices by the owner
    active --> deleted: provider reports the token unregistered
    expired --> [*]: skipped as a delivery target, re-registers when next used
    deleted --> [*]
```

An expired registration is **not** reaped by a background job: it is skipped as a
delivery target (`device_transport` returns backlog) and the client re-registers.
Only an owner revoke or a permanent provider rejection deletes a row.

Delivery lifecycle:

```mermaid
stateDiagram-v2
    [*] --> pending: POST /v1/deliver while offline
    pending --> sent: replayed over SSE on reconnect
    pending --> sent: provider 2xx via the relay
    pending --> pending: provider retryable, or secrets unavailable
    pending --> failed: provider permanent (token unregistered)
    pending --> dlq: attempts reached max_attempts
    failed --> [*]
    sent --> [*]
    dlq --> [*]
```

## 4. API Surface

| Endpoint | Audience | Authorization | Notes |
|---|---|---|---|
| `GET /v1/health` | platform | none | liveness; body is the platform `LiveHealth` shape - `status`, `service`, `version` (`build_info::id()`), `build` (`build_info::build_hash()`), `active_connections` when the shell registered the traffic gauge |
| `POST /v1/devices` | client | bearer token; identity from the session | upsert on `(env, user, device)` |
| `DELETE /v1/devices/{id}` | client | bearer token; owner-match | deletes only the caller's row |
| `GET /subscribe` | client | bearer token; owner-match | SSE stream plus backlog replay |
| `POST /v1/deliver` | Post only | M2M `sentin8:push:deliver:write` or `sentin8:sys:admin` | the only cross-service edge |
| `GET /v1/admin/deliveries?limit=` | admin | Shield admin scope | recent deliveries for the tenant |
| `GET /v1/admin/ui/{page}` | admin | Shield `sentin8:push:admin` -> `sentin8:push:read` | SDUI page definitions (`overview`, `devices`, `deliveries`, `settings`, `providers`, `providers/new`) rendered by Sentin8:Dash |
| `GET /v1/admin/{resource}` | admin | Shield `sentin8:push:admin` -> `sentin8:push:read` | SDUI table rows (`devices`, `deliveries`, `providers`) read under an explicit tenant transaction |
| `POST /v1/admin/devices` | admin | Shield `sentin8:push:admin` -> `sentin8:push:write` | revoke alias - the SDUI renderer only emits POST (architecture-principles §4.15) |
| `POST /v1/admin/providers` | admin | Shield `sentin8:push:admin` -> `sentin8:push:write` | save an env's push provider row (`apns`|`fcm`, non-secret config, `credential_ref`); write-time validation (unknown provider, missing config key, inline credential, non-reference credential all 400) |

```mermaid
sequenceDiagram
    autonumber
    participant PO as sentin8:post
    participant P as sentin8:push
    participant H as hub
    participant C as mobile app

    Note over PO,C: push is a real adapter, not a stub (post inbox_relay push channel)
    PO->>P: POST /v1/deliver with the post-push workload certificate
    alt connected
        P->>H: broadcast
        H-->>C: event: notification
    else offline with provider
        P->>P: row pending, provider = apns or fcm
        Note over P: delivery_relay sends and retries
    else offline without provider
        P->>P: row pending, provider = backlog
        Note over C: replayed when the stream opens
    end
```

### 4.4a Operator surface - SDUI

Sentin8:Dash is a pure rendering host: it knows nothing about push. The service
describes its own admin pages, and Dash paints them. The definitions live in
`src/admin_ui.rs`, the sidebar entries are published by `admin_ui` in the
service registration (`--print-registration`) so `vertical enroll` writes them -
the platform never hardcodes a vertical's pages (architecture-principles §4.15).

```mermaid
sequenceDiagram
    autonumber
    participant D as sentin8:dash
    participant B as sentin8:bff
    participant P as sentin8:push

    D->>B: GET /proxy/push/v1/admin/ui/devices?target_env_id=...
    B->>P: GET /v1/admin/ui/devices (delegated token, env header)
    P->>P: verify token, require_any_scope(READ_SCOPES), resolve env
    P-->>B: AdminPage definition (table + row actions)
    B-->>D: page definition
    D->>B: GET /proxy/push/v1/admin/devices
    B->>P: GET /v1/admin/devices
    P->>P: begin_tenant_tx(env_id) - RLS context is transaction-local
    P-->>B: rows for the table
    B-->>D: rows
    D->>B: POST /proxy/push/v1/admin/devices (row action "Revoke")
    B->>P: POST /v1/admin/devices
    P->>P: verify token, require_any_scope(WRITE_SCOPES), tenant tx
    P-->>D: 200
```

Rules that hold for every page:

1. **Read and write scopes are separate lists.** `READ_SCOPES` admits any push
   read/admin scope plus the platform admin scopes; `WRITE_SCOPES` admits the
   mutation scopes only. A read-only operator sees the data and the row actions
   are refused by the service, not merely hidden by the renderer.
2. **Tenant context is transaction-local.** Every data query runs on an explicit
   `begin_tenant_tx(env_id)` transaction - `set_config(..., true)` evaporates
   outside one, and RLS would then deny every row.
3. **The env is resolved and validated, never trusted.** `target_env_id` (BFF
   proxy) or `x-sentin8-env-id` (TLS) selects the env; when it differs from the
   token's env, the caller must hold a platform/org/env admin scope or the
   request is refused.
4. **POST aliases exist for every mutation the renderer offers.** The SDUI
   renderer only emits POST, so revoke is `POST /v1/admin/devices` with the
   device `id`, while the client-facing `DELETE /v1/devices/{id}` stays as it is.

| Page | What it shows | Row actions |
|---|---|---|
| `overview` | fan-out posture: stream, backlog replay, provider seam | none |
| `devices` | the registered fleet for the tenant: device id, platform, app version, last seen | Revoke |
| `deliveries` | the delivery ledger: device, provider, attempt, outcome, last error | none |
| `settings` | provider configuration and the credential `secret_ref` (env-sourced) | none |


### 2.6 Provider target validation

The provider's `host` (APNs) or `project_id` (FCM) is tenant-configured and
interpolated into the request URL, so `provider_for` validates it before
building an adapter: APNs admits only `api.push.apple.com` /
`api.sandbox.push.apple.com` (`validate_apns_host`), and an FCM project id
is restricted to `[A-Za-z0-9_-]` (`validate_fcm_project`). The adapter's
HTTP client is the egress-guarded one (`apply_egress_guard`), so even an
admitted host that resolves to an interior address is refused - hardening
§3.23.8. A refused config resolves no provider (the delivery retries, no
request leaves the process).

## 5. Cross-Cutting Concerns

**Authentication.** Every handler calls `auth::verify_cert_or_token`, which accepts
either a bearer JWT verified against Auth or a workload certificate presented over
the TLS plane. `/v1/deliver` additionally requires the
`sentin8:push:deliver:write` scope (or `sentin8:sys:admin`).

**Tenant resolution + RLS.** `env_id` comes only from the `X-Sentin8-Env-Id`
header that `sentin8-tls` injects. Handlers never parse a hostname.
`set_tenant_context` is async, awaited, and executed on the same connection as the
query that follows it.

**Holder identity.** A device row is owned by the USER, so the holder UUID comes
from `AuthContext::holding_subject()` - `act.sub` on a delegated token (the
Delegating Gateway's `sub` is the `cli-delegator` client id, not a user) and
`sub` on every non-delegated token. A caller token that resolves to no user id
(an M2M workload) is refused with `400`, never coerced: an M2M caller has no
devices of its own, and keying a holder row on a client id would file it under
the delegating service where the real user can never retrieve or revoke it.

**Idempotency.** `POST /v1/deliver` dedupes on
`(env_id, device_id, idempotency_key)`: a replay inserts nothing and the response
counts no new work. The live SSE path writes no row, so it has nothing to dedupe.

**Rate limiting.** Client endpoints are per-user limited by the shell's limiter.
`/v1/deliver` is M2M and limited per workload.

**Provider credentials.** Resolved from Sentin8:Secrets by the provider's
`credential_ref` at send time, per delivery, tenant-scoped
(`x-sentin8-target-env-id`; secrets DESIGN.md §5). The device token
(`devices.token_ref`) resolves the same way when it is a reference. Never
cached in a table, never logged.

**Graceful drain.** Shell-owned. Live SSE streams are closed on drain so clients
reconnect to another replica and replay their backlog. The drain signal is the
`active_connections` gauge carried by the liveness payload.

**Liveness identity.** The service mounts its own `/v1/health` (the shell route
is suppressed via `with_own_health()`), so the handler owns the payload contract:
it reports the binary identity from the build-info stamp - `version` =
`build_info::id()`, `build` = `build_info::build_hash()` - and appends
`active_connections` from `traffic_counter::process_active_connections()` when
the shell registered the gauge. Captain's monitor is the only writer of an
instance's version/build in the registry (`store::update_version_build` runs on
the probe payload alone), so a custom liveness body without these keys leaves
`make status` and `sentin8 captain services` showing an empty version for this
service. The typed body is `sentin8::middleware::health::LiveHealth` in the
OpenAPI document, matching every other platform service.

**TLS posture.** PQ-only, terminated in-process by `sentin8-tls` through the
shared shell. No classical fallback and no `danger_accept_invalid_certs`.

## 6. Failure Modes & Recovery

| Failure | Behaviour | Recovery |
|---|---|---|
| Client offline, no provider token | row `pending`, `provider = backlog` | replayed on the next `GET /subscribe` |
| Client offline, provider 5xx | `pending`, `next_retry_at` set | relay retries on the backoff curve |
| Provider 4xx permanent (token unregistered) | `failed`, device row deleted | client re-registers; SSE keeps working |
| Sentin8:Secrets unreachable | row stays `pending` | relay retries until the budget is exhausted |
| Push process crash mid-delivery | rows left `pending` | relay claims them with `FOR UPDATE SKIP LOCKED` |
| Undecodable stored payload | row marked `dlq` | visible for admin inspection; never looped on |
| Post retries a 5xx from Push | Post's own retry record covers it | two independent bounded layers, both idempotent |
| Replica A delivers, client is on B | A's broadcast finds no subscriber | A writes rows; the relay and replay path deliver |

```mermaid
flowchart TD
    A["delivery attempt"] --> L{"SSE subscriber?"}
    L -- yes --> S["delivered via sse"]
    L -- no --> P{"provider AND token_ref?"}
    P -- no --> B["pending / backlog"]
    B --> R{"device opens /subscribe?"}
    R -- yes --> S
    P -- yes --> T["relay: provider send"]
    T --> C{"2xx?"}
    C -- yes --> S
    C -- no --> D{"4xx permanent?"}
    D -- yes --> E["failed and device deleted"]
    D -- no --> F{"attempts below max?"}
    F -- yes --> G["pending, next_retry_at = backoff"] --> T
    F -- no --> H["dlq"]
```

## 7. Concurrency & Performance Model

```mermaid
graph LR
    REQ["axum handlers"] --> POOL[("pg pool capped per SENTIN8_PG_POOL_MAX")]
    REQ --> HUB["hub: RwLock of<br/>(env,user) to broadcast::Sender"]
    SSE["GET /subscribe tasks"] --> HUB
    RELAY["delivery_relay"] --> POOL
    RELAY --> SECRETS["sentin8:secrets"]
    RELAY --> PROV["provider HTTP calls"]
```

- The pool goes through `sentin8_config::pg_pool::connect`, which caps each
  service (default 3, overridable with `SENTIN8_PG_POOL_MAX`).
- The hub is a `RwLock<HashMap<(env, user), broadcast::Sender>>`. A sender is
  dropped when its last receiver disconnects, and a periodic sweep clears keys
  whose subscribers all vanished, so the map cannot grow for the process lifetime.
- `POST /v1/deliver` never calls a provider, so provider latency cannot pin a
  request handler.
- The relay claims with `FOR UPDATE SKIP LOCKED`, so replicas never contend over
  the same row and never double-send.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

**Invariants.**

1. A `devices` row is owned by exactly one `(env_id, user_id, device_id)`.
2. `token_ref` is either NULL or a reference; it never contains a token.
3. A delivery row survives its device row (`ON DELETE SET NULL`).
4. `env_id` on every row equals the tenant context of the transaction.
5. At most one delivery per `(env_id, device_id, idempotency_key)`.
6. A hub key always contains `env_id`, so a broadcast can never cross tenants.
7. The SSE receiver is registered before the backlog is read, so ordering is
   preserved.
8. A `pending` row's `provider` records which path owns it (`backlog`, `sse`,
   `apns`, `fcm`), so the replay and relay paths never claim each other's work.
9. A device row's `user_id` is the HOLDER's user id (`holding_subject()` - the
   `act.sub` of a delegated token), never the delegator's client id; an M2M
   token that carries no user id is refused rather than filed under a client.

**Insecure defaults rejected.**

- Storing a provider token in `devices`.
- A shared provider credential in config.
- Trusting a client-supplied `user_id` on registration or on `/subscribe`.
- Trusting a hostname for tenant resolution.
- Broadcasting on a key that is not tenant-qualified.
- Calling a provider from a request handler.

**Unsafe.** None.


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
    E2E["E2E: device registers, live notification arrives,<br/>app killed, backlog replayed on reconnect"]
    INT["Integration: live PG + Valkey"]
    UNIT["Unit: transport selection, payload JSON,<br/>status classification, backoff"]
    E2E --> INT
    INT --> UNIT
    INT -- "RLS isolation, idempotency, backlog replay,<br/>retry curve, provider contract against a fake" --> INT
    UNIT -- "dispatch::plan branches, ProviderError classification<br/>(429 retryable, 4xx permanent), next_retry_at curve" --> UNIT
```

Deliberately NOT tested in CI: an actual APNs or FCM delivery. Both need an
operator-provisioned credential and a physical device, so the adapters are covered
by a fake transport plus a documented operator verification step.

## 10. Open Questions

- **Multi-replica hub correctness.** A broadcast on replica A is invisible to a
  client on replica B. The row is still written and the relay re-attempts it, so
  delivery is eventually correct, bounded by the retry curve. A Valkey pub/sub
  fan-out between replicas would tighten this; not needed at the current fleet
  size.
- **Expired-registration reaping.** Expired rows are skipped as delivery targets
  but nothing sweeps them. A retention job, or a dedicated retention window,
  would keep `push.devices` bounded in a long-lived tenant.
- **Per-tenant provider mandate.** Whether an environment may forbid a third-party
  provider is a Sentin8:Sys policy question, not a gap here.

