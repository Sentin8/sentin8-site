---
title: "Sentin8:Sys - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-sys/edit/main/DESIGN.md
---
# Sentin8:Sys - Detailed Design Document

## 1. Scope & Context

Sentin8:Sys is the platform control plane: organizations, environments,
app instances and bindings, service enablement, memberships and
invitations, branding, the hostname resolver, the bootstrap surface, the
canonical audit trail, and the Shield substrate (`policy_sets`,
policy_relations`, `policy_principal_attrs`. Org/env creation is a
**synchronous, in-process lifecycle**: the handler writes the record,
provisions the access model through auth's membership API, seeds the
env's platform policy sets, and returns 200 only when the org/env is
fully usable - a success response means the caller's next request
already carries its new membership. The access model is provisioned
through auth's membership API - sys never touches another service's
tables, and the sys→Flow delegation edge does not exist.

- **Owns** (schema `sys`): `organizations`, `environments`,
  `app_instances`, `app_environment_bindings`, `services`,
  `invitations`, `branding`, `audit_events` (canonical),
  `audit_journal`, `policy_sets`, `policy_relations`,
  `policy_principal_attrs`, `outbox` (DBX), `post_outbox` (drained
  to Post's send API by the `sys-post` pusher), plus the runtime-registered
  `vertical_admin_scopes` (created by `vertical enroll`, read by sys
  provisioning).
- **Does NOT own**: identity (auth issues/verifies), roles/groups
  (auth's membership API is the writer and the reader - sys holds no grants
  on auth's tables; org/env teardown of the access model calls auth's
  `provision.teardown` owner endpoint, hardening §3.22.8), MemBus transport (Valkey), and
  vertical domain records (runtime-registered). Sentin8:Flow is NOT a
  sys dependency - no sys lifecycle rides a workflow engine (a
  fundamental service's org/env lifecycle is synchronous by design).

```mermaid
graph TD
    subgraph CALLERS["Callers"]
        BFF["sentin8:bff (tenant resolvers)"]
        PROXY["sentin8:proxy (DomainResolver)"]
        TLSR["sentin8-tls (cert SNI resolution)"]
        VERT["Vertical services (service:updated consumers)"]
        ADM["Admins (dash/SDUI/CLI)"]
    end
    subgraph SYS["sentin8:sys"]
        LIFE["org/env/app/binding/branding CRUD<br/>+ synchronous access-model provisioning"]
        MEMB["memberships + invitations"]
        RESOLVER["resolver endpoints<br/>resolve/hostname · auth-domain · scopes · auth-mode"]
        AUDIT["POST /v1/audit ingest + list"]
        PROV["AuthProvisioner<br/>→ auth membership API"]
        E[("sys.* tables")]
        OB[("sys.outbox → bus")]
        MEM["MemBus sys-domain (post-commit)"]
    end
    AUTH["sentin8:auth (issuer + provision API)"]
    BUS["sentin8:bus"]
    ADM2["Admins"] -- "Shield sys:* + target env" --> SYSX["API"]
    BFF & PROXY & TLSR -- "M2M instances:read" --> RESOLVER2["resolver endpoints"]
    VERTICALS -- "consume service:updated" --> BUS
    LIFE -- "provision roles/groups/creator (M2M, idempotent)" --> PROV
    PROV -- "POST /v1/admin/provision/*<br/>GET /v1/admin/users/{id}/groups" --> AUTH
    LIFE -- "emit_sentin8_sys_event_tx (same tx)" --> E
    E -- "shell relay<br/>M2M sentin8:bus:produce" --> BUS
    LIFE -- "publish_domain_changed (post-commit)" --> MEM
```

Trust boundaries: the audit ingest stamps `service` from the verified
M2M client_id (never caller-supplied); provisioning rides auth's API
with the target-env header; every tenant-context set rides an explicit
in-handler transaction (never a proxy-back envelope).

## 2. Runtime Architecture

| Module | Role |
|---|---|
| `handlers.rs` (~4900 lines) | All domain handlers (lifecycle, enablement, applications, bindings, memberships, invitations, branding, resolver, bootstrap, catalog, verticals, audit ingest/list); `emit_sentin8_sys_event_tx` / `emit_policy_identity_event_tx` (outbox-first, best-effort); `emit_post_notification_tx` (local `post_outbox` queue, same tx); `audit_tx` (audit row env = caller env); `authorize_org` (platform-admin / delegated / live role closure via auth API). |
| `post_pusher.rs` | `sys-post` pusher task (10 s loop): drains `sys.post_outbox` to Post `POST /v1/send` with the process-lifetime `sys-post` M2M token source (`sentin8:post:write`); unpushed rows retry on the next pass - a Post outage never drops notifications. |
| `server.rs` | State build (`SysConfig`, MemBus warm, workload registry), routes, Shield admin impl. |
| `auth_provision.rs` | M2M provisioning client (`sentin8:sys` workload, dual admin scopes), provision verbs + live group reads, target-env transport rule. |
| `domain_events.rs` | MemBus `sentin8:sys:domain:changed` post-commit publisher (best-effort, once-connected handle). |
| `policy.rs` / `auth.rs` / `config.rs` / `registration.rs` / `openapi.rs` | Shield bridge; bearer verify; env config; self-description (5 M2M grants, enforced scope-mirror); OpenAPI (43 paths). |

```mermaid
graph TD
    subgraph EDGE["Edge (shell middleware)"]
        MW["counter · TLS context · logging · correlation · CORS"]
    end
    subgraph API["API layer"]
        H["handlers.rs (48 utoipa paths)"]
        ADMX["SDUI + Shield admin"]
    end
    subgraph DOMAIN["Domain services"]
        ORG["org/env/app lifecycle<br/>(synchronous provisioning)"]
        PROVX["provision_org|env_access_tx<br/>+ provision_env_realm_tx (auth API)"]
        INV["invitation lifecycle (email-bound)"]
        AUDX["audit ingest (M2M-stamped service)"]
        DE["domain_events (MemBus)"]
    end
    subgraph STORAGE["Storage"]
        TX["explicit tx + set_rls_context (same connection)"]
        T2[("sys.* tables (RLS FORCE)")]
        OB2[("sys.outbox → shell relay")]
        J2[("audit_journal")]
        POOL[("PgPool ≤ 3")]
    end
    MW --> H & ADMX
    H --> ORG & PROVX & AUDX["audit"]
    ORG --> TX
    PROVX --> AUTH_API["auth provision API (M2M)"]
    ORG --> OBX[("outbox (same tx)")]
    ORG --> DE2["MemBus publish (post-commit)"]
```

**Org creation lifecycle (the flagship family) - synchronous, in-process:**

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller (org:admin)
    participant H as POST /v1/o
    participant A as auth provision API
    participant DB as sys tables
    participant OB as sys.outbox

    C->>H: create org (slug, display_name, domain)
    H->>H: Shield org:admin
    H->>DB: tx1: context(SYSTEM) + INSERT organizations
    H->>DB: outbox org:created (same tx) + COMMIT
    H->>A: provision roles/nesting/groups/creator (idempotent ON CONFLICT upserts)
    alt provision failure
        H->>DB: compensate: DELETE org row
        H-->>C: 500 (provisioning failed - org rolled back)
    else success
        H->>DB: tx2: context(SYSTEM) + identity:updated outbox (family policy) + COMMIT
        H->>H: invalidate_local_identity_caches (SYSTEM_ENV sweep)
        H-->>C: 200 OrgResponse - fully provisioned (+audit)
    end
    Note over H,A: 200 means DONE: the caller's next request<br/>already carries its membership (read-your-writes)
    Note over C,OB: The bus event is the FLEET-WIDE channel<br/>(other services' resolver caches), the local sweep closes<br/>THIS process's window - sys's own RoleResolver was primed<br/>with the creator's pre-grant identity during the request's<br/>own Shield evaluation, and until the SSE event lands<br/>(outbox→relay→bus→SSE, seconds) every read would<br/>evaluate against the stale 30s-TTL entry and 403.
```

## 3. Data Model

`sys.environment_operation_contracts` stores one validated declaration per
enrolled owner and operation. This deployment registry has no tenant business
data and is separate from `sys.service_actions`. Enrollment atomically
replaces only the declaring owner's set. A contract is not an authorization
grant or an assertion that a particular environment supports an operation.

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ ENVIRONMENTS : "org_id"
    ENVIRONMENTS ||--o{ APP_INSTANCES : "env_id"
    ENVIRONMENTS ||--o{ SERVICES : "env_id"
    ENVIRONMENTS ||--o{ POLICY_SETS : "env_id"
    ENVIRONMENTS ||--o{ INVITATIONS : "org_id"
    ORGANIZATIONS ||--o{ BRANDING : "org_id"
    APP_INSTANCES ||--o{ BINDINGS : "env_id"
    ORGANIZATIONS ||--o{ AUDIT_EVENTS : "org_id"
    ORGANIZATIONS {
        uuid id PK
        text slug UK
        text status "active|suspended|archived"
        text domain
    }
    ENVIRONMENTS {
        uuid id PK
        uuid org_id FK
        text slug
        text status
        text auth_domain
    }
    APP_INSTANCES {
        uuid id PK
        text hostname UK
        text sentin8_bff_hostname UK
        text group_gate "strict|self_service"
        text_array allowed_scopes
        text_array allowed_services
        bool domain_verified
    }
    SERVICES {
        uuid id PK
        text service
        bool enabled
        jsonb config
    }
    POLICY_SETS {
        uuid id PK
        uuid env_id FK
        text service
        text policy_set_name
        text policies
        text origin "platform|tenant"
        text mode "shadow|enforced"
        bool enabled
    }
    POLICY_RELATIONS {
        uuid id PK
        uuid env_id FK
        text subject_type
        text subject_id
        text relation
        text object_type
        text object_id
    }
    POLICY_ATTRS {
        uuid id PK
        uuid env_id FK
        text subject_id
        text attr_key
        jsonb attr_value
    }
    INVITATIONS {
        uuid id PK
        uuid org_id FK
        text email
        text status "pending|accepted|revoked"
        text token UK
    }
    BRANDING {
        uuid id PK
        uuid org_id FK
        uuid env_id FK
        text scope "org|env|app"
        text app_id "NULL unless scope=app"
        text logo_url
        text logo_icon_url
        text logo_url_light
        text logo_icon_url_light
        text primary_color
        text accent_color
        text font_family
        text theme_mode
        text custom_css
        text sign_in_text
        text privacy_url
        text terms_url
    }
    OUTBOX {
        uuid id PK
        uuid env_id
        text event_type
        text stream_family
        boolean relayed
    }
    POST_OUTBOX {
        uuid id PK
        uuid env_id
        text message_type
        text category
        text priority
        uuid recipient_user_id "nullable"
        text recipient_email "nullable"
        text subject
        text body
        jsonb metadata
        boolean pushed
    }
```

- **RLS**: every tenant table is `ENABLE`+`FORCE`-RLS'd. Select policies
  admit the caller's own org/env plus the SYSTEM-env clause
  (`00000000-…-0002`) for the platform plane; write policies require
  `sentin8_context_initialized()`. `sys_environments_select` needs the
  SYSTEM clause so `INSERT … RETURNING` re-checks the SELECT policy.

### 3.1 Branding hierarchy

Branding has exactly three scopes and one resolution order: **org base →
env override → app override**, per field, non-empty wins. Every merge
reads the rows fresh inside one tenant context; there is no cached
branding anywhere in sys.

```mermaid
flowchart LR
    ORG["sys.branding<br/>scope='org'<br/>env_id IS NULL<br/>app_id IS NULL"]
    ENV["sys.branding<br/>scope='env'<br/>env_id = target"]
    APP["sys.branding<br/>scope='app'<br/>env_id = target<br/>app_id = oauth_client_id"]
    OUT["BrandingResponse<br/>(merged)"]
    ORG -->|"base"| OUT
    ENV -->|"override"| OUT
    APP -->|"override"| OUT
```

- **Scope keys**: the uniqueness tuple is `(org_id, env_id, app_id, scope)`
  with `NULLS NOT DISTINCT`, so the org row (`env_id` NULL, `app_id` NULL)
  and every env/app row collide correctly on conflict. Org rows carry
  both keys NULL; env rows carry `env_id`; app rows carry both.
- **What keys the app scope**: `app_id` is the OAuth `client_id` string
  (PKCE public client) that `sys.app_instances.oauth_client_id` records for
  an installed app instance. The hosted Auth UI receives `client_id` on the
  authorize redirect, so the same identifier resolves both the RFC 7591
  display strip and the app branding row. Every scope is written by
  Sentin8:Dash through this API (`sys:org:admin` / `sys:env:admin`);
  Sentin8:Auth never writes `sys.branding` - it holds a declared
  `SELECT` grant and merges the rows on the sign-in surface.
- **Light-mode assets**: `logo_url_light` / `logo_icon_url_light` exist
  because a dark logo is invisible on a light `theme_mode`. Per-field
  non-empty merge applies to them exactly like every other column.
- **The brand typeface is two fields**: `font_family` names the face,
  `font_url` says where its file lives. They are separate because the
  name is what the renderer asks for while the URL is what the browser
  must fetch, and a tenant may legitimately change one without the
  other. The platform CSP is `font-src 'self'`, so the hosted UI never
  loads `font_url` directly - Sentin8:Auth re-serves the bytes from its
  own origin at `GET /v1/branding/font`. `font_url` is therefore an
  upstream source, not a browser-facing URL.
- **Read paths**: `GET /v1/env/{env_id}/branding/merged` merges org → env
  (admin preview); `GET /v1/env/{env_id}/branding/merged?app_id=…` adds
  the app row. Sentin8:Auth's `GET /v1/branding?client_id=…` performs the
  same org → env → app merge over its declared `sys.branding` SELECT
  grant, so the hosted sign-in surface needs exactly one round trip and
  no sys call on the request path. Every scope read - the single-scope
  `GET /v1/org/{org_id}/branding`, `GET /v1/env/{env_id}/branding`,
  `GET /v1/env/{env_id}/applications/{app_id}/branding` and the merged
  preview - runs inside a context-bearing transaction
  (`read_branding_scope`): the `sys_branding_select` policy requires
  `sentin8_context_initialized()`, so a bare-pool read is filtered to zero
  rows and returns an all-null body for a row that exists.
- **Write path context**: the outbox INSERT takes `env_id` from the
  connection's tenant context (`env_id = sentin8_current_env_id()`), and
  `audit_tx` ends with the context at `SYSTEM_ENV_ID`. `set_env_branding`
  therefore re-set the context to the target env before its emit; the
  same rule now lives in `emit_sentin8_sys_event_tx`, which sets the
  context to the event's env on entry, so every handler that emits for a
  non-system env is correct by construction (a mismatch aborted the
  transaction, whose `COMMIT` rolled back silently while the handler
  returned 200).
- **Emitted events**: `sentin8:sys:branding:org:updated` /
  `:env:updated` / `:app:updated`. Consumers (Auth's TTL cache, App's
  runtime context) refresh from the signal; a missed signal degrades to the
  consumer's TTL.
- **Gap**: `sys.app_environment_bindings` has no RLS statements in
  init.sql (single-role server reads today; the mandatory-RLS rule
  requires the policy).
- **`sys.audit_events`** - canonical audit: `service` stamped from the
  verified M2M `client_id` (never caller-supplied); indexes by
  `(service, timestamp DESC)`, `(env_id, timestamp DESC)`, correlation.- **`public.sentin8_boot_policy_load(service)`** - SECURITY DEFINER
  (search_path `sys, public`) - the sanctioned cold-start read for
  NOBYPASSRLS engines; `EXECUTE` granted to every `*_service` role via a
  dynamic `DO` loop.
- `sys.vertical_admin_scopes` - created by `vertical enroll`; sys
  provisioning merges vertical admin roles into every realm.
- Seed: System Org `…0001` (`sys`), System Env `…0002` (`ops`), dash
  instance `…000a` (self_service gate, allow_signup false) with auth
  group + role + bootstrap admin membership.

```mermaid
stateDiagram-v2
    direction LR
    state ORG {
        [*] --> ACTIVE: create (synchronous: record + access model in one request)
        ACTIVE --> SUSPENDED: suspend
        ACTIVE --> ARCHIVED: archive
        ARCHIVED --> DELETED: delete (cascade)
        ACTIVE --> DELETED
    }
    state INVITATION {
        PENDING --> ACCEPTED: accept (email-bound)
        PENDING --> REVOKED: revoke
        ACCEPTED --> [*]
        REVOKED --> [*]
    }
    state INSTANCE {
        PROVISIONING --> ACTIVE
        ACTIVE --> MAINTENANCE
        MAINTENANCE --> ACTIVE
        ACTIVE --> OFFLINE
    }
```

## 4. API Surface

### Environment operation contracts

`GET /v1/environment-operation-contracts?env_id={uuid}` returns only enabled,
caller-scoped owner declarations for Command planning. Enrollment-resolved
preflight and read-back paths are included. The endpoint is read-only and does
not authorize or dispatch an owner operation.

### Environment operation discovery

```mermaid
sequenceDiagram
  participant C as CLI
  participant S as Sentin8:Sys
  participant R as Sys registry
  C->>S: GET /v1/environment-operations / bearer and env_id
  alt Target or read permission denied
    S-->>C: Reject without catalog data
  else Target visible
    S->>R: Read registrations and scoped service enablement
    S-->>C: Resolved org_id and env_id with scoped operations
  end
```

`GET /v1/environment-operations?env_id={uuid}` resolves the organization
from the exact environment, requires a matching bearer environment claim and
`sentin8:sys:read`, and reads registry and service state without changing either. Return
only actions whose declared scope passes the caller's coarse scope filter.
Action names are opaque enrollment keys, returned separately from their
vertical and qualified service. Missing enablement is unknown.
Owner-declared operations appear with their qualified `operation_id`,
declared `exposure`, and `ai_draft_visible` flag when their contract admits
environment targets. Legacy aliases have no operation ID and are discovery
only. The catalog omits dispatch paths and contract schema bodies.
Discovery does not evaluate owner authorization
or expose registered routes as executable plans.

| Family | Endpoints | Gate actions |
|---|---|---|
| **Lifecycle** | `POST/GET /v1/o`, `GET/PUT/DELETE /v1/org/{id}`, `POST /v1/org/{id}/archive`; `POST/GET /v1/e`, `GET/PUT/DELETE /v1/env/{env_id}`, `POST …/archive` | `sys:org:admin` / `sys:env:admin` / `sys:read` (+ `authorize_org`). |
| **Enablement** | `GET/PUT /v1/env/{env_id}/services` | `sys:services:admin` (emits `service:updated`). |
| **Applications** | CRUD under `/v1/env/{env_id}/applications`, bindings `/bindings`, custom domain | `sys:app:admin` / `sys:read`. |
| **Memberships** | `GET/DELETE /v1/org/{org_id}/memberships` | `sys:read` / `sys:memberships:admin`. Both resolve through auth's owner API (`/v1/admin/provision/org_memberships` and `membership_remove`) - sys holds no grants on auth tables and its role's search_path excludes the `auth` schema (hardening §3.22.8). |
| **Invitations** | list/create/accept/revoke under `/v1/org/{org_id}/invitations…` | `sys:memberships:admin`. |
| **Branding** | org base, env override, app override (`/v1/env/{env_id}/applications/{app_id}/branding`), `/merged[?app_id=]` | `sys:read` / `sys:org:admin` / `sys:env:admin`. The app scope keys on the OAuth `client_id` that `sys.app_instances.oauth_client_id` records; Dash edits all three scopes through this API. |
| **Resolver (BFF/TLS)** | `/v1/resolve/hostname`, `/v1/app-instance/scopes`, `/v1/app-instance/auth-mode`, `/v1/env/{id}/auth-domain`, `/v1/env/{id}/app-custom-domain`. An app instance resolves by its stored address OR by the address its org's current domain implies (`{app}.{env}.{org_domain}`, `default` addresses only); an `org` domain change reaches requesters before the stored row is repaired. `resolve/hostname` also answers the hostname's declared certificate **exposure** (`internal`/`external`) from the boot-loaded `tls:exposure` map collapsed through the force-internal override (`Exposure::effective`), so the TLS resolver gates a cached platform-CA leaf without a second lookup and agrees with the issuer (sentin8-tls README §6.5). An app-instance hostname reports the `bff.` form's fronting service (`sentin8:bff`) - the routing decision and the issuance entitlement compare the same value. | `sys:instances:read`. |
| **Bootstrap** | `GET /v1/bootstrap` | `sys:read`. |
| **Catalog** | `GET /v1/scopes/catalog`, `GET /v1/verticals/services` | open / `sys:read`. |
| **Audit** | `GET /v1/audit` (`audit:read`; non-admins forced to own env; keyset pagination `after_ts`/`after_id` over `limit`/`offset`), `POST /v1/audit` (`audit:write`, **M2M-only**; `service` = DCR client_id). |
| **Tenant snapshot** | `GET /v1/tenants/{env_id}` (`tenants:read`, **M2M-only**, cert-bound; scoped discovery: answers only for envs where the caller's own service is enabled - see VDC §VDC.5). |
| **Shield admin** | `/v1/admin/policy-sets|relations|attributes…` | policy-admin surface. |
| `/v1/health`, `/v1/readiness`, `/openapi.json` | GET | none. |

Event flow (DBX outbox + MemBus):

```mermaid
flowchart LR
    W["domain write<br/>(context = target env)"] -- same tx --> AUD["audit_tx<br/>(context re-set to CALLER env)"] -- last write --> EM["emit block<br/>(context re-set to SYSTEM env)"] -- same tx --> OB[("sys.outbox")]
    EM2["emit_policy_identity_event_tx<br/>(family policy)"] --> OB
    OB -- "shell relay<br/>LISTEN sys_outbox_changed · batch 100 · 5s poll" --> BUS["bus: bus:{env}:sys|policy"]
    COMMIT["tx.commit"] --> MB["MemBus publish_domain_changed<br/>(best-effort, scope org|env|app|branding)"]
    MB2["proxy/TLS resolvers"] -- "surgical refresh" --> MB
```

Family `sys` events: `org:created|updated|archived|deleted`,
`env:created|updated|archived|deleted`, `service:updated`,
`app:created|updated|archived`, `binding:created|deleted`,
`branding:org:updated|env:updated|app:updated`,
`membership:removed`, `invitation:sent|revoked|accepted`,
`audit:recorded` - emitted from BOTH the `POST /v1/audit` ingest AND
every internal `audit_tx` write (same transaction, best-effort), so
Stat's audit-volume aggregate sees the platform's full audit volume.
All `audit:recorded` rows carry SYSTEM_ENV_ID with the target env in
the payload (`env_id`) - the shell relay produces with sys's
system-env-bound M2M token, so a caller-env row would be rejected 403
by Bus (cross-tenant) and hot-loop the relay.
**Org/env creation is synchronous** - the org/env lifecycle handler:
(1) commits the record with its `org:created`/`env:created` outbox row,
(2) provisions the access model through auth's API (idempotent),
(3) commits the `identity:updated` outbox row (policy family),
(4) sweeps its own `RoleResolver` cache for every realm just granted
(`invalidate_local_identity_caches` - org creation: SYSTEM_ENV; env
creation: SYSTEM_ENV + the new env; invitation acceptance:
SYSTEM_ENV), and only then returns 200. The caller's next request is
already authorized: `authorize_org` reads the creator's live group
closure from auth, and the group rows exist before the response leaves
sys. The bus event remains the fleet-wide invalidation channel (other
services' caches); the local sweep exists because THIS process's
resolver was primed with the pre-grant identity during the create's own
Shield evaluation, and the bus event reaches sys's own SSE consumer
only after the outbox→relay→bus→SSE hop - without the sweep, the
read-your-writes contract would hold for every process except the one
that granted.
**VDC (design/sentin8-vertical-data-plane-contract.md §VDC.4)**: the
`org:created|updated` and `env:created|updated` envelopes are
**payload-complete tenant snapshots** -
`{env_id, env_slug, env_display_name, org_id, org_slug, org_domain,
org_display_name, auth_domain, status}` (+ the org fields on org
lifecycle events) - so a consumer never needs a lookup to act. All
other lifecycle payloads remain id-only (no consumer reaction depends
on their content).
Family `policy` events: `identity:updated`
(`{env_id, subject_ids}`), `policy:updated` (payload-complete envelope:
service `*`, scope-mirror, version, mode, `seeded: true`).

## 5. Cross-Cutting Concerns

- **Authentication**: bearer verify (shared Auth SDK); Shield enforced
  scope-mirror per action; resolver endpoints gated by
  `sys:instances:read` (the BFF/TLS vocabulary). The request
  authentication order is **Bearer-first, certificate fallback**: a
  Bearer JWT (user/delegated/actor token) always wins and the client
  certificate is consulted only when no Authorization header is
  present. A delegated token carries the acting user in `act.sub`
  (RFC 8693) - the certificate-first order would resolve the
  hop's `auth-sys` workload instead of the delegated JWT and lose the
  acting user entirely (the `authorize_org` membership probe would then
  query auth with the nil UUID and fail with 403 "not a member of this
  organization" - the e2e invite-form incident). The mTLS-transported
  proxy hop presents BOTH; the Bearer names who acts.
- **Tenant resolution + RLS**: `set_rls_context(conn, env_id)` awaited
  inside every explicit transaction; the emit block re-sets context to
  `SYSTEM_ENV_ID` (platform-family outbox rows live there) as the last
  write; `audit_tx` re-sets to the CALLER's env before its INSERT (the
  audit row's env IS the caller's env); invitation post-mail writes ride
  the local `post_outbox` queue in the SAME domain
  transaction as the invitation change - the row carries the ORG's env
  under the caller's (already set) context, so the same-context INSERT
  passes RLS and the exactly-once coupling with the domain change is
  preserved. The `sys-post` pusher task (10 s loop) drains `post_outbox`
  to Post `POST /v1/send` with the `sys-post` M2M identity
  (`sentin8:post:write`); sys never writes `post.inbox` directly and
  holds no INSERT grant on Post's internal tables. The queued rows carry
  category `system` (Post's `inbox_category_check` vocabulary:
  `transaction|security|marketing|system`) - the pusher forwards it
  verbatim, so an out-of-vocabulary value would 500 at the send API and
  retry forever. The helper re-sets the tenant context to the row's env
  (transaction-local) because the preceding platform-plane outbox emit
  needs the SYSTEM context on the same transaction.
- **Idempotency**: provisioning verbs are auth-side-idempotent
  (`ON CONFLICT` upserts end-to-end) - a caller retrying a create that
  failed mid-provisioning converges to the same access model without
  duplicates. The slug/env uniqueness constraints remain the
  create-level dedupe point.
- **Audit journaling**: `audit_events` (canonical, service-stamped) +
  `audit_journal` spill (unpushed index) for the shared pusher.
- **Graceful drain / TLS posture**: shell-owned (PQ provider, pool cap,
  PG18 check, PQ-TLS serve; callbacks use the derived platform hostname
  because the SNI-routed listener refuses plain connects).

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A["invitation accept"]
    A -->|status != pending| R409["409 invitation is {status}"]
    A -->|expired| R410[410 GONE]
    A -->|no email claim or mismatch| R403[403 email binding enforced]
    A -->|group_member written == 0| R409B[409 org access model not provisioned]
    CO[create org/env] -->|provisioning API error| COMP[compensate: DELETE just-created record] --> S500C[500 provisioning failed - org rolled back]
    CO -->|success| OK200[200 fully provisioned]
    CRASH[process crash between record commit and provision] --> ORPHAN[orphan record without access model<br/>operator archives/deletes; next retry reuses slug conflict → 409]
    OUTX[outbox emit failure] --> ERRLOG[error log; tx still commits<br/>heals via TTL/safety-poll backstops]
    MB[MemBus down] --> DEGRADE[warnings; 30s resolver poll covers]
    B[boot: port/policy/PG] --> FAILFAST[panic / refuse-to-start]
    ACCEPT2[accept group write] --> ONETX[status + group + audit + emit in ONE tx]
```

- **Provisioning failure compensation**: the create handlers delete
  the just-created record and return 500 - a caller retry starts clean
  (no half-provisioned orgs; auth-side upserts are idempotent so a
  retry that raced with the compensating delete converges).
- **Crash window** (record committed, provisioning not done): a
  narrow, documented operator-recovery case - the record exists
  without its access model. The operator archives/deletes the orphan
  (platform-admin path); a same-slug retry 409s until then. The
  window is two HTTP calls wide and a saga engine would not remove
  it (the engine itself would need the same compensation).
- **Outbox emit failure** logs and commits (downstream heals via the
  30s resolver poll / 30s identity TTL backstops).
- **MemBus** is fail-soft: notifications disabled/degraded never fail a
  mutation.

## 7. Concurrency & Performance Model

```mermaid
graph LR
    REQ[request] --> TX["explicit tx<br/>context → statements → emit → commit"]
    TX --> T3[("sys.* tables")]
    TX --> OB3[("sys.outbox")]
    REL3["shell outbox relay<br/>(sys_outbox_changed · batch 100 · 5s poll)"] --> OB3
    HOT["policy hot-reload SSE (2s)"]
    EM3["metrics publishers 10s ×2"]
    MEM2["MemBus OnceCell (borrowed per publish)"]
    POOL3[("PgPool ≤ 3")]
    TX --> POOL3
    PROV3["AuthProvisioner (per-process cached M2M + reqwest)"] --> AUTH2["auth API"]
```

- No service-owned background tasks; shell spawns the outbox relay,
  policy hot-reload consumer, and metrics publishers; `domain_events::init()`
  is an awaited OnceCell warm-up (no task).
- Hot paths: resolver endpoints (hostname lookups under RLS context),
  audit ingest (per-event context + insert), bootstrap (groups via
  auth's API).
- Pool cap 3; provisioning calls are HTTP (auth API) - the DB holds no
  auth state.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

1. **Same-transaction context rule**: `set_config(…, true)` is
   transaction-local - the context set and every statement of the write
   path share one explicit transaction; any statement needing a different
   env re-sets it inline (emit blocks end on the system env).
2. **Every tenant read carries a context**: a read of a FORCE-RLS table
   runs inside an explicit transaction after `set_rls_context`, never
   directly on the pool. A pool read carries no context, the SELECT
   policy admits nothing, and an existing row reads as absent. The
   organization update reads its before-snapshot in the same transaction,
   under the SYSTEM env, as the update itself.
3. **Outbox-first**: event rows insert in the SAME transaction as the
   domain change; a failed emit never blocks the request (heals via
   backstops).
4. **No cross-service DML**: sys holds no grants on `auth.*`;
   provisioning rides auth's provision API (target-env header), reads
   ride `GET /v1/admin/users/{id}/roles|groups`; the direct DML helpers
   are deleted.
5. **Audit row env = caller env** (`audit_tx` re-sets context before its
   INSERT); audit ingest stamps `service` from the verified M2M
   client_id only (user tokens 403).
6. **Org/env lifecycle is synchronous in-process**: the create handler
   provisions the access model through auth's API before responding -
   200 means fully provisioned (record + access model + events); a
   provisioning failure compensates by deleting the record and
   returning 500. No workflow engine, no background steps, no
   settle-window on the caller's side. Read-your-writes holds for the
   granting process itself: the handler sweeps its own `RoleResolver`
   cache (whole-env, the same granularity the bus consumer uses) for
   every realm just granted, in the same request as the 200 - the bus
   `identity:updated` event remains the fleet-wide channel but is
   asynchronous (outbox→relay→bus→SSE) and cannot be read-your-writes
   for the process that granted.
7. **Invitation acceptance is email-bound** (proof-of-possession);
   acceptance never fabricates groups (missing access model → 409).
8. **Branding merge**: env override → org base, non-empty wins;
   `merged` is read-only.
9. **Resolver endpoints are read-only** and scoped to
   `sys:instances:read` - tenant resolution data cannot be mutated
   through them.
9b. **An app address follows its org's domain.** The address rule is
   `{app}.{env}.{org_domain}`: a function of the org's domain, not a
   constant. The resolver matches an app instance by the address its
   org's CURRENT domain implies as well as by its stored address, so an
   org domain change is reachable at once and a lost repair event
   cannot make an instance unreachable. A `custom` address is the
   operator's own verified choice and is matched by its stored form
   only.
8b. **`GET /v1/resolve/hostname` fails closed on an
   unresolvable env.** The org-domain pattern path
   (`{service}.{env_slug}.{org_domain}`) answers ONLY when the env row
   exists: when the org matches but the `environments` lookup misses,
   the hostname is NOT resolvable (404 with the slug in the message) -
   never an org-only mapping with `env_id` omitted. The consumer
   contract (the SDK `HostContextResolver`) substitutes the SYSTEM env
   for a missing `env_id` and caches the result with no invalidation, so
   an org-only answer silently pins a tenant hostname to the platform
   plane (the observed rig failure: `auth.cert-haip` resolved to the
   SYSTEM env from its pre-provisioning TLS warm-up and served the
   platform ML-DSA family instead of the tenant's ES256 until an auth
   restart). A 404 keeps the tenant miss un-cached and the next request
   re-resolves once the env exists (plus the SDK-side tenant-plane
   cache TTL - sentin8-tls README §6).
   The `ops`-slug system-env branch (a real env by construction) is
   unaffected.
10. **`authorize_org` reads group names** (auth's
   `GET /v1/admin/users/{id}/groups`): provisioning assigns the creator
   to the group `sentin8:org:{org_id}:owners` - the UUID-embedded
   GROUP name proves membership in THIS org (a foreign org's group
   names never embed this org_id). The role names carried by those
   groups (`sentin8:org:owner|admin|viewer`) are realm-static and do
   NOT embed the org id - matching on them would admit every org's
   members to every org.
10. No `unsafe` code; outbound calls ride the platform CA + DCR
    cert-bound identities (static tokens are dev-bootstrap only).
11. **Tenant provisioning never offers an operator-only role**
    (hardening §3.23.1): `platform_admin_roles` and `tenant_vertical_roles`
    filter the role catalog against `OPERATOR_ONLY_ROLES` /
    `OPERATOR_ONLY_SCOPES` (sys, captain, proxy, web, cli, delegate and the
    platform policy-admin scopes) before nesting it under
    `sentin8:org:owner`, `sentin8:org:admin` or `sentin8:env:admin`.
12. **Every org-owned mutation/deletion performs the org check**
    (hardening §3.23.3): `delete_org` calls `authorize_org` like its
    siblings, and `revoke_invitation` resolves the invitation's org under
    the SYSTEM context and calls `authorize_org` - the scope alone is a
    tenant-wide grant every org owner holds.
13. **Cross-tenant metadata lookups are M2M-only** (hardening §3.23.5):
    `auth-domain`, `app-custom-domain`, `app-instance/scopes`,
    `app-instance/auth-mode` and `resolve/hostname` refuse a user token
    unless it is a platform admin, matching `get_tenant_snapshot`.

## 9. Testing Strategy

```mermaid
graph TD
    U["Pure unit (5)<br/>logic/config key contracts · no TLS-derive steps ·<br/>branding merge (org→env→app, light assets)"]
    I["Integration (DB-gated, runtime-skip, 9)<br/>scope negation (9 routes) · resolver token/scope matrix ·<br/>invitation accept/unprovisioned/email-binding ·<br/>set_service outbox event · provisioning groups ·<br/>org update reads under row security"]
    E["E2E<br/>org/env lifecycle through the live platform (create → immediately usable)"]
    U --> I --> E
```

- The integration harness runs a local issuer (discovery/JWKS/userinfo),
  connects as `sentin8_sys_service` (NOBYPASSRLS - unqualified `outbox`
  resolves correctly), seeds the enforced scope-mirror engine for both
  the SYSTEM env and `ENV_A`, and cleans up in reverse order.
- **Deliberately NOT tested here**: relay mechanics (platform), MemBus
  delivery (membus suite), TLS.

## 10. Open Questions

- `sys.app_environment_bindings` gains the standard ENABLE/FORCE RLS policy
  set on `env_id` in init.sql, generated the same way the outbox tables'
  policies are.
- `GET /v1/scopes/catalog` stays open (a pre-login surface consumed by app
  bootstraps; the design's "no unauthenticated endpoints" rule names its
  exceptions). If exposure concerns grow, gate it with `sys:read` and have the
  BFF's runtime-context response embed the catalog slice; the chosen posture
  is documented in the README.
- The audit-journal → Sys push loop rides the shared `push_journal_to_sys`
  shell task (sys journals its own admin/lifecycle actions; the loop pushes
  them to the ingest API).

---

**Architecture & Design:** sentin8:sys and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

