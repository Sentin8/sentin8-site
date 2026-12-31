---
title: "Sentin8:Keys - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-keys/edit/main/DESIGN.md
---
<!--
SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
SPDX-FileCopyrightText: Copyright Contributors to the Sentin8:Keys
SPDX-License-Identifier: Apache-2.0
-->

# Sentin8:Keys - Protocol Signing-Key Boundary - Detailed Design Document

> Audience: maintainers, reviewers and architects modifying the service. For
> the overview read `README.md`; for the business view read `BUSINESS.md`.

## 1. Scope & Context

Sentin8:Keys is the platform's signing boundary for product protocol keys. It
owns:

- registering a protocol key in a tenant by a product-chosen role label;
- producing one ML-DSA-65 signature over caller-supplied canonical bytes;
- verifying a supplied signature against a registered public key;
- immediate revocation of a key;
- sealed custody of the private key material under the deployment master key;
- an audit record of every key creation, revocation and signature request.

It does NOT own what a signature means in a product protocol (the product's own
validator), canonical operation encoding (the product and its SDK), approval
policy for key creation or rotation (the product's operator roles), document
e-signature ceremonies (Sentin8:Sign), secret value storage for other
credentials (Sentin8:Secrets by reference), or post-quantum TLS certificates
(Sentin8:ACME and Sentin8:TLS).

```mermaid
graph TD
    subgraph callers["Callers"]
        Svc["Product workload<br/>certificate identity"]
        Op["Operator<br/>bearer via Sentin8:BFF"]
    end
    subgraph keys["Sentin8:Keys"]
        API["/v1/keys, /v1/keys/{id}, /v1/keys/{id}/revoke,<br/>/v1/signatures, /v1/keys/verify,<br/>/v1/admin/*"]
        CUS["Key custody<br/>generate, seal, open"]
        REG["keys.keys<br/>public key + sealed material only"]
    end
    AUTH["Sentin8:Auth"]
    SHIELD["Sentin8:Shield"]
    MASTER[("SENTIN8_KEYS_MASTER_KEY<br/>deployment secret")]
    BUS["Sentin8:Bus"]
    SYS["Sentin8:Sys"]

    Svc -->|"POST /v1/signatures"| API
    Op -->|"list, create, revoke"| API
    API --> REG
    API --> CUS
    CUS <-->|"AES-256-GCM envelope"| MASTER
    API -->|"token or certificate"| AUTH
    API -->|"step-5 decision"| SHIELD
    API -->|"outbox"| BUS
    API -->|"audit"| SYS
```

Why a platform boundary rather than a key in each product service: product
protocols refuse an operation unless the acting authority signs it, and both
platform rules and product invariant rules forbid a private key in any table,
config, log or artifact. Putting the key in a product service would put
private material beside that product's business tables and duplicate custody,
sealing, revocation and audit in every repository. Isolating it keeps product
services pure verifiers - they hold public keys only - and gives one
revocation point and one audit trail for protocol keys. Why not the platform
secret store: Sentin8:Secrets stores and resolves references; it is the
reference plane and not a signing oracle. Why not Sentin8:Sign: that service
runs document signature ceremonies over a trust-service provider and does not
sign arbitrary protocol bytes. The boundary is deliberately product-agnostic:
roles are opaque labels a product supplies, and the platform code contains no
product vocabulary.

## 2. Runtime Architecture

The service boots on the platform `sentin8::shell` (registration flag, PQ
provider, config, capped pool, state binding, OpenAPI merge, middleware stack
and PQ-TLS listener are shell-owned). This repository supplies registration
data, state, routes and the key-custody module.

```mermaid
graph TD
    Req["HTTPS request<br/>PQ TLS, X-Sentin8-* injected"] --> Auth["auth::verify<br/>certificate first, bearer second"]
    Auth --> Policy["Shield step-5 policy"]
    Policy -->|denied| Deny["403"]
    Policy -->|allowed| Tenant["resolve tenant env"]
    Tenant --> Tx["BEGIN + set_tenant_context"]
    Tx --> Handler["handler logic"]
    Handler -->|"create"| Custody["KeyCustody::generate<br/>ML-DSA-65 keypair"]
    Handler -->|"sign"| Custody
    Handler -->|"revoke"| Custody
    Handler -->|"read/write"| DB["keys schema<br/>FORCE RLS"]
    Handler -->|"audit row + outbox row"| DB
    DB -->|"COMMIT"| Resp["JSON response"]
```

Components:

- `auth.rs` - certificate-first identity resolution against the boot-loaded
  `WorkloadMap`, then bearer verification against Sentin8:Auth. A certificate
  workload carries map-granted scopes; every other caller carries a verified
  JWT. A certificate that is not enrolled or is disabled fails closed rather
  than falling back to bearer.
- `policy.rs` - the Shield gate at step 5, the only authorization decision.
- `custody.rs` - ML-DSA-65 key generation, PKCS#8 encode/decode and the
  AES-256-GCM sealed envelope under the deployment master key.
- `handlers.rs` - the public API: key registration, key read and list,
  revocation, signing, verification and health. Tenant resolution: a
  certificate workload may name a tenant on `x-sentin8-target-env-id`; a bearer
  token is bound to its own environment.
- `admin_ui.rs` - the SDUI operator surface: overview, keys table with a
  revoke row action, key registration form, and the shared Shield policy
  pages.
- `config.rs` - environment configuration, including the required master key.
- `registration.rs` - the registration printer; `sql/init.sql` is the schema
  migration for the `keys` schema and the `sentin8_keys_service` role.

The shell spawns the outbox relay on `keys_outbox_changed` and the audit
pusher that drains `keys.audit_journal` to Sentin8:Sys `POST /v1/audit`.

## 3. Data Model

```mermaid
erDiagram
    ENV ||--o{ KEY : owns
    KEY ||--o{ AUDIT : records
    KEY {
        uuid key_id PK
        uuid env_id
        text role
        text label
        bytea public_key
        text material
        bool active
        timestamptz revoked_at
    }
    AUDIT {
        uuid id PK
        uuid env_id
        text action
        text target_resource_type
        text target_resource_id
    }
```

`keys.keys` is the only domain table. Every table is ENABLE and FORCE RLS on
`env_id`:

| Table | Purpose and visibility |
|---|---|
| `keys.keys` | One row per protocol key: `key_id`, `env_id`, `role` (product-chosen label), `label`, `public_key` (ML-DSA-65 verifying key), `material` (sealed `sentin8` AES-256-GCM envelope of the PKCS#8 DER), `active`, `revoked_at`; unique per env on `key_id` |
| `keys.outbox` | Producer table drained by the shell relay to Sentin8:Bus; insert trigger on `keys_outbox_changed` |
| `keys.audit_journal` | Append-only audit spill drained by the shell pusher to Sentin8:Sys |

The private key is never a plaintext column: `material` holds a `v2:`
envelope produced by `sentin8::crypto::seal` under `SENTIN8_KEYS_MASTER_KEY`
and is opened only inside the signing request. A database dump without the
master key does not contain usable key material.

### Key state

```mermaid
stateDiagram-v2
    [*] --> Active: key registered
    Active --> Active: signature produced / verified
    Active --> Revoked: revoke
    Revoked --> [*]
```

A revoked key is terminal: it refuses signatures and verification of new
signatures, and the active flag persists across a restart.

## 4. API Surface

| Route | Gate and behavior |
|---|---|
| `GET /v1/health` | None. Returns `status`, `service`, `version`, `build` and `active_connections` when metrics are enabled |
| `POST /v1/keys` | `sentin8:keys:key:write`. Validates role and label, generates an ML-DSA-65 key, seals the material, stores the public key, audits and emits `sentin8:keys:key:created`; returns 201 with the public view |
| `GET /v1/keys` | `sentin8:keys:key:read`. Lists the tenant's keys, optionally filtered by role; public view only |
| `GET /v1/keys/{id}` | `sentin8:keys:key:read`. Returns one key or 404 |
| `POST /v1/keys/{id}/revoke` | `sentin8:keys:key:write`. Locks the row, sets inactive, audits and emits `sentin8:keys:key:revoked`; idempotent on an already-revoked key |
| `POST /v1/signatures` | `sentin8:keys:signature:write`. Validates the message, requires an active key, opens the sealed material, signs the exact bytes, audits |
| `POST /v1/keys/verify` | `sentin8:keys:key:read`. Verifies a supplied signature over the supplied message against the registered public key |
| `GET /v1/admin/ui/{page}` | Read scope. SDUI page definitions (overview, keys, keys/new, settings, policy pages) |
| `GET /v1/admin/{resource}` | Read scope. Rows for the SDUI tables (`keys`, `overview`) |
| `POST /v1/admin/keys` | Write scope. Form adapter creating a key, answers an SDUI redirect |
| `POST /v1/admin/keys/{id}/revoke` | Write scope. Row action adapter revoking a key |
| `/v1/admin/policy-sets*`, `/v1/admin/relations*`, `/v1/admin/attributes*` | Shared Shield policy-administration surface |

### Signing request lifecycle

```mermaid
sequenceDiagram
    participant C as Caller (product workload or operator)
    participant K as Sentin8:Keys
    participant DB as keys schema
    participant M as Master key
    C->>K: POST /v1/signatures { key_id, message(hex) }
    K->>K: verify certificate or token + Shield gate
    K->>K: decode hex + validate message bounds
    K->>DB: BEGIN + set_tenant_context
    K->>DB: SELECT key WHERE env_id AND key_id
    alt key missing
        K-->>C: 404
    else key revoked
        K-->>C: 409
    else key active
        K->>K: open sealed material with master key
        alt master key wrong or material corrupt
            K-->>C: 503, no signature
        else material opened
            K->>K: ML-DSA-65 sign over exact message bytes
            K->>DB: insert audit row
            K->>DB: COMMIT
            K-->>C: 200 { key_id, public_key, signature }
        end
    end
```

The message is signed exactly as supplied, byte for byte. The boundary does
not prefix a domain tag, canonicalize encoding or append a nonce: domain
separation belongs to the caller's canonical encoding, so a verifier that
reconstructs the same bytes verifies the same signature.

### Error mapping

| Condition | HTTP status | Meaning |
|---|---|---|
| Invalid role, label, key id or hex message | 400 | Refused before any state change |
| Key not found in this tenant | 404 | Unknown key identity |
| Key revoked | 409 | The key is inactive and refuses signatures |
| Shield denied or missing scope | 403 | Authorization refusal |
| Missing master key, wrong master key or corrupt material | 503 | Fail closed; no signature |
| Database failure | 500 | Internal error; no signature returned |

## 5. Cross-Cutting Concerns

### Authentication and authorization

Every route follows the platform pipeline: certificate or bearer identity
verification via Sentin8:Auth, tenant resolution, the Shield step-5 decision
from live-resolved roles, RLS context on the same transaction, execution and
audit. A certificate workload is authenticated by the TLS-injected identity
against the boot-loaded workload map; a bearer token is verified against
Sentin8:Auth. Certificate-first resolves product services that sign an
operation without minting a user token. A disabled or unenrolled workload
fails closed.

Scopes are declared at enrollment (`sentin8:keys:key:read`,
`sentin8:keys:key:write`, `sentin8:keys:signature:write`,
`sentin8:keys:policy:read`, `sentin8:keys:policy:write`,
`sentin8:keys:admin`) and bound to the `scope-mirror` policy set. No service
mints its own token or JWKS.

### Tenant resolution and RLS

`env_id` is the tenant key. A bearer token is bound to its claims environment.
A certificate workload may act for a tenant named on
`x-sentin8-target-env-id`, because a product service legitimately serves many
tenants. `set_tenant_context` runs on the same connection and in the same
transaction as every query, and each query also carries an explicit
`WHERE env_id = $1`. The role `sentin8_keys_service` has no `BYPASSRLS` and
owns only the `keys` schema.

### Key custody and evidence

Key material exists in plaintext only for the duration of one request:

1. on creation, an ML-DSA-65 signing key is generated, encoded as PKCS#8 DER,
   sealed with `sentin8::crypto::seal` under the deployment master key and
   stored in `keys.keys.material`; only the public verifying key is returned;
2. on signing, the envelope is opened with the master key, decoded to a
   signing key, used for one signature and dropped.

The deployment master key is `SENTIN8_KEYS_MASTER_KEY` (base64, 32 bytes).
A missing or invalid value stops configuration (fail closed at boot); a
wrong key at open time is a signing failure (503), never a silent fallback.
The platform PQ posture applies in full: the listener is `sentin8-tls`
(X25519MLKEM768 key exchange, ML-DSA-65 certificates, SLH-DSA root, no
classical fallback) and the boundary produces ML-DSA-65 signatures only.

### Idempotency and exactly-once effects

Key creation allocates a fresh key identity per request; a key is a distinct
identity, not a keyed resource. Revocation is idempotent: an already-revoked
key returns its inactive view without a second event or a second revocation
time change. Signing and verification are pure functions of key and message;
the boundary does not deduplicate signatures, because idempotent operation
submission belongs to the product's own intake key.

### Audit journaling and TLS

Every key creation, revocation, signature request and verification writes a
`keys.audit_journal` row in the same transaction as the effect; a failed
audit write aborts the domain change. The shell pushes audit rows to
Sentin8:Sys `POST /v1/audit`. Logs carry the service, tenant, key identity
and outcome, never key material, a master key or a bearer token.

The listener runs the shared TLS stack: `X-Sentin8-Client-Ip` is injected
from the PROXY protocol v2 source (a registered proxy instance) or the TCP
peer, a client-supplied copy is stripped, and the client certificate the
handshake carried arrives as `X-Sentin8-Client-Cert-*`. The service holds no
client certificate of its own until the `sentin8:keys-tls` workload is
minted through the platform certificate authority (`POST /v1/client-cert`),
which is certificate-authenticated and entitled per workload.



### Health, scaling and observability

`GET /v1/health` (no bearer) reports `status`, `service`, `version`, `build`
and, when metrics are enabled, `active_connections`. Captain probes it for
placement and rolling replacement. A healthy process may still fail to sign
when the master key or material is wrong; that is a signing error, not a
liveness claim.

Handlers are stateless between requests: keys live in PostgreSQL, so the
service scales horizontally for all routes. Revocation uses a row lock and the
unique key identity rather than process state. Database access uses the capped
platform pool (default three connections).

Domain telemetry covers keys registered, signatures produced, signing
failures, verifications and revocations. Logs identify the tenant, key and
outcome, never the message contents in full or key material.

### Drain and upgrade

`upgrade-instance` starts the replacement, waits for it to become active and
drains the old process through the traffic gauge. An in-flight signing request
completes or fails; there is no in-process key cache to lose, and an unrelayed
outbox row remains for the next relay.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    Req -->|"key missing"| Err404["404"]
    Req -->|"key revoked"| Err409["409"]
    Req -->|"open material"| Open{"master key opens envelope?"}
    Open -->|no| Err503["503, no signature"]
    Open -->|yes| Sign["sign and audit"]
    Sign -->|audit fails| Rollback["rollback, no signature"]
    Sign -->|audit ok| Done["200 signature"]
```

- **Missing or wrong master key.** Opening the envelope fails; the request
  fails closed with 503 and no signature. The service does not synthesize a
  key or fall back to unsealed material.
- **Revoked key.** The row is inactive; signing returns 409 from the same
  transaction that reads the key, so a revocation is observed immediately.
- **Corrupt stored material.** The envelope fails to open; the request fails
  closed. A stored blob that is not an envelope is refused rather than read
  as raw material.
- **Process crash mid-transaction.** The transaction rolls back the domain
  row, audit row and outbox row together. No key is left half-registered.
- **Audit write failure.** The domain transaction aborts, so no key, signature
  or revocation is recorded without its audit intent.
- **Restart after revocation.** The inactive row persists; the key stays
  unusable.
- **Pool saturation.** The capped pool queues bounded work and requests fail
  fast rather than opening unbounded connections.
- **Bus or Sys outage.** Local outbox and audit rows stay durable and drain
  on recovery; consumers deduplicate on the row id.

## 7. Concurrency & Performance Model

```mermaid
graph LR
    Caller -->|"stateless request"| Handler
    Handler -->|"SELECT key"| DB
    Handler -->|"open + sign"| Custody
    Custody -->|"AES-256-GCM open"| Master
    Handler -->|"audit insert"| DB
```

Signing is a bounded CPU operation (one ML-DSA-65 signature over a bounded
message) plus small database operations. `MAX_MESSAGE_BYTES` bounds the input
so an attacker cannot force a multi-megabyte signing operation. Key creation
generates one ML-DSA-65 keypair, seals it and inserts one row. No figure is
claimed before measurement.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

Invariants:

1. No private key appears unsealed in any table column, configuration file,
   log, event or response.
2. Every signature is ML-DSA-65; there is no classical fallback.
3. A caller receives a signature, never key material.
4. A revoked key never signs again, including after a restart.
5. Missing master key or corrupt material fails closed; no partial signature
   is returned.
6. Every key creation, revocation, signature request and verification is
   audited with the acting identity.
7. The message signed is exactly the bytes supplied.

Insecure defaults rejected: a plaintext private-key column, an in-memory
software key when the master key is missing, an unauthenticated signing
endpoint, a signature that succeeds without its audit row, and a certificate
workload falling back to bearer when the certificate is not enrolled. No
unsafe code is used.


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
    Unit["Core tests<br/>message bounds, role labels, hex"] --> Custody["Custody round-trip<br/>seal, open, sign, verify"]
    Custody --> Contract["Registration contract<br/>policy parse and dry-run"]
    Contract --> Drift["OpenAPI drift guard"]
    Drift --> RLS["RLS and journal contract"]
    RLS --> E2E["Browser and BFF journeys<br/>platform sentin8-e2e"]
```

- `make test` runs the unit tests (message bounds, role and label validation,
  hex codec), the custody tests (seal and open round-trip, wrong master key
  fails closed, signed bytes verify and altered bytes fail) and the
  registration contract (policy set parses, passes the dry-run mirror and uses
  the double-colon action token).
- `tests/openapi_drift.rs` asserts every served route appears in the compiled
  spec.
- `tests/rls_contract.rs` asserts every tenant table has ENABLE and FORCE RLS
  with the tenant policy, the outbox and audit journal mirror the canonical
  SDK DDL and the shell workloads are declared in `m2m_grants`.
- No test uses a live HSM; the sealed master-key envelope exercises the same
  custody seam.

## 10. Open Questions

- Which external key-management or HSM adapter replaces the sealed database
  envelope in a high-assurance deployment, and what attestation proves the key
  never left the device?
- Should a key carry an allowed-usage constraint beyond its role label so a
  key registered for one purpose cannot sign another class of message?
- Which rotation procedure replaces an active key without a verifier outage,
  and how long should the superseded public key remain published?
- Should the boundary record a deduplicated signature for an identical
  retried request, or is per-request signing the preferred fail-closed
  behavior?

