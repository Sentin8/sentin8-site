---
title: "Sentin8:BFF - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-bff/edit/main/DESIGN.md
---
# Sentin8:BFF - Detailed Design Document

## 1. Scope & Context

`/proxy/command/v1/...` uses the standard runtime service resolver, app service
whitelist, scope delegation, and tenant headers. BFF does not create a
command-center-specific trust path or keep local command state.

Sentin8:BFF is the **Delegation Gateway and token guardian**: the single
backend-for-frontend through which every browser app reaches platform
services. It owns the web session lifecycle (encrypted server-side token
storage), the `/proxy/{service}/...` data path, the three transport tiers
(HTTP/2 mutations + SSE subscriptions + chat WebSocket), the two delegation
paths (platform-admin RFC 8693 delegation to a target env, and customer
CIBA delegation for assisted login / decoupled approval), and the SCIM
proxy.

- **Owns** (schema `bff`): `dcr_clients` (per-auth-domain DCR client
  registry for app-instance OAuth clients). Session state is deliberately
  **not** in PostgreSQL - sessions live in Valkey (`bff:session:{session_id}`)
  as AES-256-GCM envelopes. Stat tagging configuration rides
  `sys.app_instances` (sys-owned; read context-first).
- **Does NOT own**: identity (Sentin8:Auth issues/verifies every token),
  tenant records (`sys.environments`/`sys.organizations` - read-only,
  context-first), app instances and scope whitelists (`sys.app_instances`),
  domain events (the BFF produces none - it consumes and relays), Shield
  policy storage (it boots an engine and evaluates only the
  `/bff/action/{action}` registry surface).

```mermaid
graph TD
    subgraph CLIENTS["Browser clients (no tokens)"]
        DASH["dash (Flutter web)"]
        APPS["App-store Flutter apps"]
    end

    subgraph BFF["sentin8:bff"]
        SESS["Session mgmt<br/>/auth/login · callback · session ·<br/>sign-out · refresh (AES-GCM @ Valkey)"]
        PROXY["Proxy data path<br/>/proxy/{service}/*"]
        SUBS["SSE /subscribe<br/>Bus consumer + stat pub/sub"]
        CHAT["WS /ws<br/>chat rooms"]
        CIBA["CIBA delegation<br/>/delegate/*"]
        SCIM["SCIM proxy<br/>/delegate/scim/*"]
        DELEG["Delegation Gateway<br/>RFC 8693 + downscope"]
    end

    subgraph PLATFORM["Platform services"]
        AUTH["sentin8:auth (issuer)"]
        SYS["sentin8:sys (tenant data)"]
        APPSVC["sentin8:app (instances)"]
        BUS["sentin8:bus (SSE consume)"]
        STAT["sentin8:stat"]
        DOWN["Downstream services<br/>(auth · db · ledger · …)"]
    end

    DASH & APPS -- "cookies + csrf (HTTP/2)" --> BFF
    SESS["SSE clients"] -- "GET /subscribe" --> SUBS
    DASH -- "GET /ws" --> CHAT
    SESS_SSE["SSE clients"] -- "GET /subscribe" --> SUBS
    SESS_WS["WS clients"] -- "GET /ws" --> CHAT
    BFF -- "PKCE auth code + PAR" --> AUTH
    DELEG -- "cert-bound M2M<br/>POST /mtls/oauth/token" --> AUTH
    CIBA -- "bc-authorize + CIBA grant (DPoP)" --> AUTH
    PROXY & DELEG -- "bearer (delegated)" --> DOWN
    PROXY -- "tenant reads" --> SYS
    SUBS -- "bus-client SSE + ACK<br/>M2M sentin8:bus:consume" --> BUS
    SUBS -- "pub/sub stat:rollups:minute" --> STAT
    SCIM -- "delegator M2M" --> AUTH
```

Trust boundaries: everything inside `sentin8:BFF` holds session secrets
and cert-bound M2M identities; the browser holds only opaque cookies and
never receives a token (the CIBA delegation token response is the one
contractual exception - it is the customer's own delegated credential,
delivered to the delegating staff app).

## 2. Runtime Architecture

| Component | File | Role |
|---|---|---|
| Config | `config.rs` | Port, Valkey URL, encryption key, session TTLs (idle 7d / absolute 30d), CSRF toggle, OAuth client id, shared Auth SDK client. |
| Session store | `session.rs` | AES-256-GCM encrypt/decrypt, Valkey `bff:session:{id}`, cookie builders, app-binding check. |
| Auth flow | `handlers.rs` | PKCE login/sign-up/callback, session metadata, sign-out, refresh, multi-session listing/revocation (`/v1/auth/sessions`), Shield-gated service actions, health/readiness. |
| Proxy | `proxy.rs` | Catch-all `/proxy/{service}/*`: session validation → CSRF → token resolution (transparent refresh / delegation / RFC 8693 exchange) → forward. |
| CIBA + SCIM | `ciba.rs` | `POST /delegate/start|poll|status|send-link`; six SCIM handlers with the delegator M2M token. |
| Subscription tier | `subscribe/*` | SSE handler, Bus consumer per session, subscription mutations, delegation poll push, stat pub/sub,
session-reaper Bus subscription (`auth` family, group `bff-session-reaper` -
kills cached sessions on `sentin8:auth:session:revoked`), telemetry stub. |
| Chat tier | `chat/*` | `/ws` WebSocket, conversation rooms, ping loop. |
| Tenant resolution | `tenant.rs` | Header-first context, service identity + backend URL resolution, scope whitelist cache (5-min TTL). |
| Stat tagging | `tagging.rs` | `ServerTagger` trait (`NoopTagger` default / `StatTagger`), fire-and-forget. |
| Key rotation | `key_rotation.rs` | KeyRing blob format `v1:{key_id}:{hex}` with retained old keys. |
| DCR client | `dcr.rs` | RFC 7591 register/update/delete client (compiled, available for future wiring - boot-time DCR rides `sentin8::auth::m2m`). |

```mermaid
graph TD
    subgraph EDGE["Edge"]
        MW["middleware: traffic counter → TLS context → logging → correlation → CORS"]
    end
    subgraph API["API layer"]
        H["handlers.rs (auth/session/action)"]
        C["ciba.rs (delegation + SCIM)"]
        S["subscribe/* (SSE + WS)"]
        P["proxy.rs (fallback)"]
    end
    subgraph DOMAIN["Domain services"]
        SESS["SessionStore (AES-GCM @ Valkey)"]
        DELEG["Delegation engine (8693 + CIBA)"]
        TEN["TenantContext + AppScopeCache"]
        TAG["StatTagger"]
    end
    subgraph STORAGE["Storage / transport"]
        VALKEY[("Valkey<br/>bff:session:* · bff:delegated:* · bff:delegation_*")]
        POOL[("PG pool ≤ 3<br/>schema bff")]
        CLIENTS["Sentin8HttpClient (pooled)"]
    end
    MW --> H & C & S & P
    H --> SESS
    C --> SESS
    P --> SESS & DELEG & TEN
    SESS --> VALKEY
    TEN --> POOL
    P --> CLIENTS
```

### Request lifecycles

**Proxy mutation (the dominant family):**

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant P as proxy.rs
    participant V as Valkey
    participant A as sentin8:auth
    participant D as Downstream service

    B->>P: POST /proxy/auth/v1/o<br/>Cookie bff-session + x-bff-csrf
    P->>V: GET bff:session:{id}
    V-->>P: Session (encrypted tokens)
    P->>P: D2 binding check (fail-closed 401)
    P->>P: CSRF check (403 on mismatch)
    alt access token expired
        P->>A: POST /oauth/token (refresh)
        A-->>P: new access token
        P->>V: put session (updated tokens)
    end
    opt access token + x-bff-target-env-id names another env
        P->>A: RFC 8693 delegate (cert-bound M2M, downscoped)
        A-->>P: delegated token (cached in Valkey)
    end
    P->>D: GET/POST with bearer<br/>x-sentin8-* forwarded
    alt upstream 2xx
        D-->>P: response
        P-->>B: status + body (hop-by-hop stripped)
    else upstream 401
        D-->>P: 401 passthrough
        P-->>B: 401 (session preserved)
    else transport error
        P-->>B: 502 upstream error
    end
```

**OAuth login → session establishment:**

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant F as /auth/login
    participant A as sentin8:auth
    participant C as /auth/callback
    participant V as Valkey

    B->>F: GET /auth/login (app instance from TLS headers)
    F->>F: resolve app instance + auth domain + DCR client
    F-->>B: 302 authorize + PKCE cookie (Max-Age 1200)
    B->>A: authorize (user signs in / MFA)
    A-->>B: 302 callback?code
    B->>C: GET /auth/callback
    C->>A: POST /oauth/token (code + PKCE)
    A-->>C: tokens (access, refresh, id)
    C->>C: D4 claims decode fail-closed → D3 auth-env match → F-A group gate
    C->>V: create session (AES-GCM tokens)
    C-->>B: Set-Cookie bff-session (app-instance domain)
```

**SSE subscription family:**

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as /subscribe (GET)
    participant BUS as sentin8:bus
    participant R as Valkey

    B->>S: GET /subscribe (session cookie)
    S->>S: D2 check → SubscriptionState (types + resource_id)
    S->>BUS: sse_consume (consumer group sse-{session_prefix})
    loop per matching event
        BUS-->>S: event (XADD stream)
        S->>S: filter (user_id / stat.traffic RBAC)
        S->>BUS: POST /v1/ack
        S-->>B: event: {type} / data: {json}<br/>publisher_id_token stripped
    end
    loop 15s
        S-->>B: : heartbeat
    end
    B->>S: POST /subscribe (change types, 409 if no stream)
    B->>S: DELETE /subscribe (stream ends)
```

## 3. Data Model

The BFF's own schema is minimal - the session store is deliberately in
Valkey, and the tenant/app-instance data it reads belongs to sys.

```mermaid
erDiagram
    BFF_DCR_CLIENTS {
        uuid id PK
        text sentin8_auth_domain UK "one per env-scoped auth"
        text client_id
        text client_name
        text[] redirect_uris
        text[] scopes
        bytea registration_access_token_enc
        uuid env_id
        text app_slug
        timestamptz created_at
        timestamptz updated_at
    }
```

- `bff.dcr_clients` - per `sentin8_auth_domain` OAuth client used by the
  CIBA backchannel (app-instance client, public PKCE). `env_id` scopes the
  row; the proxy's per-app scope/service whitelists live on
  `sys.app_instances` and are read context-first.
- **The native handoff scheme is the instance's.** One BFF process fronts
  every app instance, and the deep-link scheme belongs to the app the device
  is (`dev.loon8.app`, `com.bank8.ebank`). `sys.app_instances.
  native_app_scheme` carries the instance's scheme (copied from the app's
  listing at install and reconcile); the callback reads it for the flow's
  instance and redirects to `{scheme}:/oauth2redirect`. The process-wide
  `SENTIN8_BFF_NATIVE_APP_SCHEME` is a fallback only for a surface that
  declares no instance scheme, never an override - an instance scheme always
  wins, or one product's handoff would open another product's app.
- **Valkey keys** (not tables, but part of the durable model):
  `bff:session:{session_id}` (session JSON, TTL = idle TTL),
  `bff:delegated:{session_id}:{env_id}:{service}` (RFC 8693 token cache,
  TTL = token expiry), `bff:delegation_authreq:{delegation_id}`
  (`auth_req_id`, TTL = `expires_in`),
  `bff:delegation_token:{id}` + `bff:delegation_token:{id}:meta`
  (approved customer delegation + metadata).

```mermaid
stateDiagram-v2
    [*] --> Created: /auth/callback (D4+D3+F-A passed)
    Created --> Active: session stored, cookie set
    Active --> Active: transparent refresh / explicit refresh
    Active --> Expired: idle TTL or absolute TTL exceeded
    Expired --> [*]: token rejected, client re-login
    Active --> Destroyed: /auth/sign-out (refresh revoked)
    Destroyed --> [*]
```

## 4. API Surface

### Public (pre-login)

| Endpoint | Gate | Notes |
|---|---|---|
| `GET /auth/login`, `GET /auth/sign-up` | none | Redirect to env-scoped Auth authorize, PKCE verifier cookie. The `bff-pkce` cookie carries `Max-Age=1200` (`PKCE_COOKIE_TTL_SECS`): Auth's PAR `request_uri`, identify continuation token and issued code each live 600 s, so a user who pauses on the hosted sign-in page can still reach the callback with the verifier intact (a 300 s cookie expired first, the callback sent an empty verifier and Auth answered 400 `invalid_grant: PKCE verification failed`). |
| `GET /auth/callback` | code exchange | D4 fail-closed claims decode, D3 auth-env match, F-A app-group gate. |
| `GET /v1/health`, `GET /readiness`, `GET /metrics` | none | Liveness (build hash), Valkey ping, static gauges. |

### Session (cookie + D2 binding)

| Endpoint | Gate | Emits |
|---|---|---|
| `GET /auth/session` | session cookie | metadata + csrf token only - never tokens. |
| `POST /auth/sign-out` | session cookie | refresh revoked at the SESSION'S ISSUER (`/oauth/revoke`, carrying `client_id` - an app-instance client is public, so its client_id is its credential); that revoke ends the OP session behind `__session`. Session destroyed; both cookies cleared - `bff-session` on the app-instance domain, `__session` on the ISSUER's registrable domain. |
| `POST /auth/refresh` | session cookie | token/scope/expiry updated in place. |
| `POST /bff/action/{action}` | session + Shield `evaluate_full` + `service_actions` registry lookup | registry-defined downstream call. |
| `ANY /proxy/{service}/{*rest}` | session + D2 + CSRF (mutations) + delegation logic | upstream call; transparent refresh; Stat tagging. |
| `GET /v1/auth/sessions` | session cookie | caller's active sessions (same `user_id`): `{session_id, created_at, last_seen, current}`; bounded SCAN (`list_session_ids(1000)`). |
| `GET /v1/auth/sessions/{id}` | session cookie | one session detail; 404 when missing or owned by another user (no existence oracle). |
| `DELETE /v1/auth/sessions/{id}` | session cookie + CSRF | destroy record + revoke its stored refresh token at Auth `/oauth/revoke`; 404 predicate as above. |
| `DELETE /v1/auth/sessions` | session cookie + CSRF | revoke all the caller's sessions **except the current one** (destroy + refresh revoke each). |

### Delegation (staff → customer/env)

| Endpoint | Gate | Flow |
|---|---|---|
| `POST /delegate/start` | staff BFF session | `POST /oauth/bc-authorize` at the customer auth; `act` claims from the session, never the body. |
| `POST /delegate/poll` | - | CIBA grant + DPoP proof; caches the approved customer token. |
| `GET /delegate/status` | - | cached token + meta. |
| `POST /delegate/send-link` | - | stub (logs + acknowledges). |
| `/delegate/scim/users…` (6 verbs) | delegator M2M (`sentin8:scim:read/write`) | proxied to `{auth}/scim/v2/Users`. |

### Subscriptions

`GET /subscribe` (SSE; session + D2), `POST /subscribe` (change; 409 when
no live stream), `DELETE /subscribe`; `GET /ws` (chat WebSocket; session +
D2 on upgrade). The BFF emits the internal push types
`sentin8:delegation:result`, `sentin8:delegation:expired`,
`sentin8:bff:session:expired` and relays convention-valid Bus events
(`{vertical}:{service}:{resource}:{operation}`) through the per-service
stream-family map.

**Transport assignment for AI traffic.** The tier rule (principles §4.7a)
decides where each AI interaction travels, and the BFF adds no AI logic of
its own:

| Interaction | Tier | Path |
|---|---|---|
| Agent turn, buffered | HTTP/2 mutation | `POST /proxy/ai/v1/conversations/{id}/turns` |
| Agent turn token deltas | SSE subscription | `/subscribe` → family `ai`, event `sentin8:ai:turn:delta` |
| Conversation history | HTTP/2 query | `GET /proxy/ai/v1/conversations/{id}/messages` |
| Human-to-human chat | WebSocket | `GET /ws` (unchanged) |

Two invariants follow. First, `GET /ws` is **not** the agent channel: it
carries human chat frames and stays out of the AI request path, so a
provider stall can never apply backpressure to a chat socket. Second, the
BFF never talks to a model provider - every AI interaction is a proxy hop
with the session's decrypted bearer, exactly like any other `/proxy/*`
call, and token deltas arrive by subscribing to the Bus relay rather than
by the BFF holding a provider connection.

#### Agent turn delivery - the `ai` family binding

The table above is the *intended* path; the relay needs three bindings to
serve it, and each is a distinct decision.

**1. Family mapping.** `event_type_to_stream_family` maps the `{service}`
segment of an event type to a stream family. `ai` must be in that map, or
`is_bus_sourced` returns false and the consumer drops `turn:delta` before it
ever reaches a session. The map is a closed list of known families, and an
unlisted service is treated as "not Bus-sourced" - a safe default that
silently strands a new family. Adding a service to the platform therefore
requires adding its family, and this is the failure that a missing entry
produces: an event that publishes successfully and is discarded on read.

**2. Run-scoped authorisation.** The consumer's per-user filter keys on a
`user_id` field in the event. `turn:delta` therefore carries the
**conversation owner** in `user_id`, stamped by the publisher, and the existing
per-user rule scopes it. An event that arrives without the claim is dropped
rather than fanned out: a missing owner is a publisher defect, not permission
to broadcast.

The publisher stamps the owner rather than the BFF resolving it. The BFF holds
no grant on the `ai` schema, and a cross-service table read to answer a relay
question would violate the owner-first rule (principles §6.6a). The owner is
also the one fact the producer already holds, so putting it in the envelope is
both cheaper and correct.

```mermaid
sequenceDiagram
    autonumber
    participant BUS as bus stream (family ai)
    participant C as consumer (group sse-{prefix})
    participant S as SubscriptionState
    participant B as Browser

    BUS-->>C: sentin8:ai:turn:delta {user_id, run_id, conversation_id, delta}
    C->>C: family = event_type_to_stream_family -> "ai"
    alt family unmapped (the stranding defect)
        C->>BUS: ACK (dropped - never reaches a session)
    else family mapped
        alt user_id present and == session.user
            C-->>B: SSE data {run_id, iteration, kind, delta, tokens}
        else platform admin
            C-->>B: SSE data (operator cross-tenant view)
        else user_id missing, or another user's conversation
            C->>BUS: ACK (not delivered - fail closed)
        end
    end
```

**3. Frame shape.** The SSE frame carries `run_id`, `conversation_id`,
`iteration`, `kind`, the content, and the token counts. `kind` is what lets a
client distinguish progress from a terminal state: `delta` (an iteration's
content), `tool_call` (a dispatch began), `approval` (the run paused and
needs a decision), `closed` (a final stop reason). A client that only renders
`delta` still works; a client that renders `approval` can surface the human
gate without polling.

**Why owner resolution belongs here and not in `ai`.** The publisher does not
know which sessions are listening, and it must not fan out one event per
subscriber. The consumer already holds the session identity and the pool, so
the ownership check is one indexed read on a table it is already permitted to
read - and the alternative (putting `user_id` in the event) would broadcast
a stable user identifier to every subscriber on the family.

### Event flow (consume path - the BFF produces no domain events)

```mermaid
sequenceDiagram
    participant BUS as sentin8:bus stream
    participant C as bus.rs consumer<br/>(group sse-{session_prefix})
    participant S as SubscriptionState
    participant B as Browser

    BUS-->>C: stream message (family ledger|payments|auth|…)
    alt convention-valid event type
        S->>S: user_id filter / stat.traffic RBAC
        alt passes
            S-->>B: SSE data (publisher_id_token stripped)
            S->>BUS: POST /v1/ack
        else filtered out
            S->>BUS: POST /v1/ack (skip)
        end
    else invalid type
        S->>BUS: POST /v1/ack (dropped)
    end
```

## 5. Cross-Cutting Concerns

- **Authentication**: the browser holds only the `bff-session` cookie
  (`HttpOnly; Secure; SameSite=Lax`, domain scoped to the app instance by
  stripping the leading `bff.`; ≥4 labels required, otherwise exact-host).
  The BFF verifies nothing from the client except the session - bearer
  verification of the stored tokens happens server-side when forwarded.
- **Origin gate** (`src/origin.rs`): a BFF host serves one origin,
  `https://{app_host}` derived from `bff.{app_host}`. CORS allows that
  origin only; a cookie-carrying request with a foreign `Origin`, or a
  state-changing cookie request with no `Origin`, is refused (403).
  Bearer-authenticated native clients are not ambient and unaffected.
- **Tenant resolution + RLS context**: TLS-injected `X-Sentin8-*` headers
  first (hostname fallback only behind `SENTIN8_BFF_HOSTNAME_FALLBACK`);
  `org_id` is never accepted from clients - it is derived from `env_id` in
  a context-first transaction (`sentin8_set_tenant_context` → query →
  rollback, one connection).
- **CSRF**: mutations require `x-bff-csrf` equal to the session's stored
  token (toggle `csrf_enabled`, default on) → 403 on mismatch.
- **Cert-bound M2M**: the delegator identity is minted via DCR at boot
  (fast path loads the credential file; failure spawns a 30×/3s retry
  task); every delegation call goes to `/mtls/oauth/token` with the
  client-cert thumbprint presented - RFC 8705 sender-constraining is
  enforced by auth, not by the BFF.
- **Idempotency**: session writes are keyed by `session_id` (last-write
  wins); delegation caches are keyed by
  `{session_id}:{env_id}:{service}` / `{delegation_id}` - re-polls reuse
  the same key without duplicate side effects downstream.
- **Audit journaling**: `/audit` is a P0 log-only sink; the BFF writes no
  `audit_events` rows itself (all domain audit rides the owning services).
- **TLS posture**: PQ provider installed before any outbound call;
  inbound termination in-process via `Sentin8Tls` (same posture as every
  service); the proxy forwards a fixed header allowlist - arbitrary client
  headers are not re-emitted by construction.
- **Graceful drain**: `Sentin8Tls::serve` handles shutdown; background
  tasks (Bus consumers, stat pub/sub, delegation polls) are spawned
  fire-and-forget and die with the process.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A[Boot: delegator DCR] -->|credential file loads| OK[serve traffic]
    A -->|fast path fails| R1[retry task: 30 × 3s]
    R1 -->|registered| OK
    R1 -->|30 failures| LOG[error log; service still serves]
    B[Bus SSE consumer] -->|stream error| R2[2s backoff → reconnect]
    R2 --> BUS
    C[stat pub/sub] -->|connection lost| R3[3s retry loop]
    R3 --> C
    D[Delegation Gateway call] -->|403| DENY[403 to client - fail closed]
    D -->|transient error| E502[502 - no admin fallback token]
    P[Proxy refresh] -->|refresh fails| FWD[forward expired token<br/>upstream 401 decides]
    S[Session GET] -->|missing/decryption failure| R401[401 - no session]
```

- **Session loss** (Valkey restart): the cookie points at a missing
  session → 401; the browser re-runs the login flow. No server-side
  re-materialization exists.
- **Delegation expiry**: cached CIBA tokens carry `expires_at`; an expired
  or absent delegation on the proxy path → 403
  ("delegation expired or not approved"), never a fallthrough to the
  staff token.
- **Delegation poll task**: bounded (60 polls × interval); terminal states
  (`approved`/`denied`/`expired`/`failed`) are pushed over SSE once.
- **Upstream failures**: unresolved backend → 502
  ("could not resolve backend for service"); transport error → 502 with
  detail; everything else passes through untouched.
- **Readiness** reflects Valkey health (`not_ready` on ping failure) while
  the service keeps serving; captain-level readiness gates registration.

## 7. Concurrency & Performance Model

```mermaid
graph LR
    REQ[Request] --> CTR[RequestCounter<br/>flush loop 10s]
    subgraph TASKS["Spawned tasks"]
        DCR["DCR retry (30×3s)"]
        BUS1["Bus consumer ×session<br/>group sse-{prefix}"]
        STATPS["stat pub/sub loop"]
        CIBAP["CIBA poll ×delegation"]
        PING["chat ping 30s ×conn"]
        PUB["error-metrics publisher"]
    end
    VALKEY[("Valkey<br/>ConnectionManager (1, cloned)")]
    POOL[("PgPool cap 3<br/>SENTIN8_PG_POOL_MAX")]
    HC["Sentin8HttpClient (pooled)"]
    BUS1(("broadcast 256<br/>SSE")) 
    CH(("broadcast 64<br/>chat rooms ×conversation"))
    BUS1 --> BUS
    CTR --> VALKEY
    SESS["SessionStore"] --> VALKEY
    TEN["tenant reads"] --> POOL
    PROXYF["proxy forwards"] --> HC
```

- **One Valkey connection manager** shared by sessions, delegation caches,
  SSE consumer, and stat pub/sub (cloned per use); session get/put are
  O(1) `get`/`set_ex`.
- **Pool cap 3** (platform rule) - the BFF's DB reads are small
  (tenant resolution, whitelist cache, SSE RBAC, service-action registry).
- **Shared pooled HTTP client** for all proxy forwards (a per-request
  client caused socket-exhaustion 502s); body cap 10 MB.
- **Backpressure**: SSE broadcast channel 256 (`Lagged` skips events
  rather than disconnecting the session), chat rooms channel 64; Bus
  consume uses per-family loops so a slow family cannot starve others.
- **Hot caches**: scope whitelist (5-min TTL), delegated tokens (TTL =
  token expiry), JWKS/discovery inside the shared Auth SDK (5-min).

### 7a. Clearing Auth's session cookie mirrors its attributes

`clear_sentin8_auth_cookie` emits `__session=; Path=/; Domain=.{domain};
HttpOnly; Secure; SameSite=Lax; Max-Age=0` - the exact attribute set Auth
issues `__session` with (§3.22.1 / hardening §3.23.9), so every browser
overwrites the cookie on sign-out.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

1. **Tokens never reach the browser.** Sessions store encrypted token
   blobs; `/auth/session` returns metadata + CSRF token only; the Bus
   relay strips `publisher_id_token` before forwarding. (The CIBA
   delegation token response is the delegated customer credential itself -
   delivered once to the delegating staff app, cached only in Valkey.)
2. **Fail-closed binding.** D2 (session ↔ application) must match or both
   be absent; D3 (token auth-env ↔ app instance) mismatches reject at the
   callback; D4 (undecodable claims) yields no session. A request that
   cannot resolve a tenant context is rejected, never defaulted.
3. **Delegation has no fallback.** Gateway 403 → 403 to the client;
   transient errors → 502; a failed delegation never silently forwards
   the staff token.
4. **Cert-bound M2M only.** The delegator token source is always
   `/mtls/oauth/token`; the RFC 8705 thumbprint must be presented or auth
   rejects the mint. `DELEGATOR_SCOPES`
   (`sentin8:delegate:read sentin8:scim:read sentin8:scim:write
   sentin8:sys:instances:read`) is the single source of truth shared by
   the DCR registration and the token request (debug-asserted equal).
5. **App-BFF service blocklist.** App BFFs never proxy `auth`, `app`,
   `sys`, or `tls` (those surfaces are reached by the browser through the
   platform flows, not the generic proxy).
6. **org_id never trusted from the wire** - always resolved server-side
   from `env_id` under a context-first transaction.
7. **Cookie scoping.** The session cookie domain is the app instance's
   domain (never the platform root), preventing cross-app replay;
   non-conforming hosts get an exact-host cookie. The cookie **path is
   always `/`**: an empty `Path=` (which a `Path={domain_attr}` format
   emits when the domain attribute is empty or `; Domain=...`) scopes
   the cookie to the callback's `/auth` directory instead of the host,
   so `/auth/session` answers while `/proxy/*` arrives without it and
   returns 401. Domain is the only scoped attribute; path never narrows.
8. **No `unsafe` code.** Encryption is AES-256-GCM via the shared crypto
   crate; key material comes from `SENTIN8_BFF_ENCRYPTION_KEY` - the service
   refuses to start when it is unset, shorter than 32 bytes, or the retired
   placeholder. The KeyRing rotation module exists for re-wraps.
9. **Multi-session revocation keeps the current session.**
   `DELETE /v1/auth/sessions` and `/sessions/{id}` destroy only records
   whose `user_id` equals the caller's (`user_id` ownership predicate,
   404 otherwise - no cross-user destroy) and always preserve the
   caller's current session id; each destroyed record's encrypted
   refresh token is revoked at Auth so no orphaned live grant survives
   the store delete.
10. **The BFF holds no AI authority and no provider connection.** Every AI
    interaction is a `/proxy/ai/*` hop with the session's decrypted bearer;
    token deltas arrive by Bus subscription (SSE), never by a provider
    stream held open in the BFF. An agent run's tool execution happens
    inside Sentin8:AI, so the BFF never sees or forwards a tool target.
11. **`GET /ws` stays out of the AI request path.** It carries human chat
    frames only; routing agent turns through it would let a provider stall
    apply backpressure to interactive chat sockets.
12. **RLS on `bff.dcr_clients` is a current gap** (no ENABLE/FORCE policy in
    `init.sql`); access is single-role server-side only, and the platform's
    mandatory-RLS rule requires the policy to be added.
13. **The proxy service segment resolves to one canonical identity.** The
    `/proxy/{service}/...` segment is a client-supplied name: a bare platform
    name (`secrets`), a vertical bare name (`ledger`), or the legacy dash form
    (`sentin8-secrets`, `bank8-ledger`). The resolver canonicalises the
    segment (`canonical_service_type`) BEFORE deriving identity candidates and
    matches the registry on the canonical identity, so a dash-form platform
    segment cannot double the prefix into `sentin8:sentin8:secrets` (which
    matched no scope namespace and produced an EMPTY delegated scope).
14. **Cross-env calls are delegated for every access token.** An `access`
    token whose `env_id` claim differs from the request's `target_env_id`
    (other than the system env) is exchanged for a cert-bound delegated
    token minted for the target env (`act` = the session user, downscoped
    to the target service). This is not reserved for platform admins: after
    the operator-only scope boundary (auth §3.23.1) a tenant operator's
    session token is system-env bound and no longer carries
    `sentin8:sys:admin`, and the target service keys the tenant on the
    token's env - so forwarding the system-env token unchanged makes every
    tenant-env call answer 403. The Gateway's `may_act` membership check is
    the authority: a user without org/env membership in the target env gets
    403, never a fallback.

## 9. Testing Strategy

```mermaid
graph TD
    U["Unit tests (in-module)<br/>session crypto + cookie shape · keyring ·<br/>tenant context · scope cache · tagging · CIBA contracts"]
    I["Integration tests (tests/integration.rs)<br/>session roundtrip · tenant isolation ·<br/>wrong-key rejection · PKCE roundtrip"]
    E["E2E (e2e-ts/tests/ui)<br/>login → callback → session → proxy flows<br/>through the real TLS + fleet"]
    U --> I --> E
```

- **Unit layer** (46 tests across modules): encryption roundtrips, wrong-key
  rejection, cookie builders, tenant header parsing, whitelist semantics,
  KeyRing blobs, CIBA request/response contracts, Stat tagging behavior.
- **Integration layer**: session lifecycle against Valkey, tenant
  isolation, deterministic key derivation. DB/Valkey-backed tests
  self-skip when the services are unreachable (platform testing strategy).
- **Deliberately NOT tested here**: full OAuth dance (needs the live auth
  issuer), Bus SSE delivery (e2e), TLS termination (platform TLS suite),
  delegation end-to-end (lifecycle e2e).

## 10. Open Questions

- **Chat rooms are in-process only.** `chat/ws.rs` holds rooms in a
  `static ROOMS` map of broadcast senders, so a conversation spanning two
  BFF instances does not fan out, and nothing is persisted. The room model
  is also membership-by-join rather than membership-from-a-store. Fixing it
  means a durable conversation owner (Sentin8:AI for agent conversations;
  a chat back-end for human chat) plus a Bus/SSE fan-out, and it must land
  with the agent transport work rather than as a separate effort.
- The telemetry fan-out task implements its consumer against
  `stat:rollups:minute` (Valkey pub/sub) instead of per-session Stat SSE -
  fewer connections, same data, reusing the existing subscribe spawn pattern.
- Transparent refresh converges on the shared FAPI client with DPoP (the
  process DPoP key already exists); the plain-POST path remains only as the
  pre-DPoP-bootstrap fallback.
- `bff.dcr_clients` gains the standard ENABLE/FORCE RLS policy set on
  `env_id`, generated the same way the other tenant tables' policies are.
- The session path wires the KeyRing at session-write time (encrypt with the
  current `date_key_id`, decrypt trying `all_keys` - both implemented) plus a
  background re-wrap task (batch 100, mark by key id).

---

**Architecture & Design:** sentin8:bff and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

