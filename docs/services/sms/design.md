---
title: "Sentin8:SMS - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-sms/edit/main/DESIGN.md
---
# Sentin8:SMS - Detailed Design Document

Sentin8:SMS is the platform's SMS delivery adapter for self-hosted GSM
hardware. It owns the modem registry, the AT-command session against each
modem over a USB serial port or a TCP AT bridge, the outbound queue with
retries, inbound receipt with multipart reassembly, status-report correlation,
and the operator surface.

It is a captain-managed `sentin8:*` service like every other platform service.
It has no third-party account and no external sidecar: the modem is the
transport.

## 1. Scope & Context

### 1.1 What this service owns

- **Modem registry.** One row per `(env_id, name)` in `sms.modems`. Modems
  are strictly environment-owned: a modem belongs to one environment and no
  other environment can use it.
- **Outbound queue.** `sms.outbound`, one row per message, carrying the
  target MSISDN, the rendered body, the encoding/part split, the selected
  modem, retry state, and the per-part message references.
- **Inbound messages.** `sms.inbound`, one row per reassembled message, plus
  `sms.inbound_parts` for the staging of concatenated segments.
- **AT transport.** `ModemTransport` with two implementations: USB serial
  (`/dev/...` path, baud rate) and TCP (a ser2net-style AT bridge).
- **Protocol handling.** PDU-mode encode/decode (GSM 7-bit and UCS-2, UDH
  concatenation, SMS-SUBMIT, SMS-DELIVER, SMS-STATUS-REPORT), URC handling
  (`+CMTI`, `+CDSI`, direct `+CDS`), and stored-message recovery (`AT+CMGL=4`).
- **Per-modem worker.** One task per claimed modem on the host that owns it,
  holding the modem lease, serialising commands, pacing sends, and polling
  the SIM storage.
- **Retention.** A configurable sweep that prunes terminal outbound rows and
  inbound rows past `SENTIN8_SMS_RETENTION_DAYS`.
- **The delivery API.** `POST /v1/send`, called by Sentin8:Post's `sms`
  channel adapter when the environment's gateway provider is `sentin8:sms`.

### 1.2 What this service does NOT own

| Concern | Owner | Why not here |
|---|---|---|
| Message content, templates, preferences, channel selection | Sentin8:Post | Post is the multi-channel message service; SMS is one channel it fans out to |
| Deciding that an SMS should be sent | The producing service, via Post | SMS is a transport, not a policy engine |
| User identity and tokens | Sentin8:Auth | Single identity plane |
| Secret custody (the SIM PIN reference) | Sentin8:Secrets | Secret-reference-only rule |
| SIM plan, carrier account, sender registration | The operator | SMS consumes a SIM; it does not provision one |
| Domain truth for hostnames | Sentin8:Sys | Never resolve tenancy from a hostname locally |

### 1.3 System context

```mermaid
graph TD
    subgraph POST["sentin8:post"]
        API["/v1/send"]
        REL["inbox_relay"]
        GW["sms channel adapter (provider = sentin8:sms)"]
    end

    subgraph SMS["sentin8:sms"]
        DAPI["POST /v1/send - GET /v1/messages - GET /v1/inbound"]
        REG[("sms.modems")]
        OUT[("sms.outbound")]
        IN[("sms.inbound / sms.inbound_parts")]
        W["worker supervisor"]
        MW["modem_worker (one task per modem)"]
        SESS["AT session + PDU codec"]
        TS["SerialTransport"]
        TT["TcpTransport"]
        OB[("sms.outbox")]
        AUD[("sms.audit_journal")]
    end

    BUS["sentin8:bus"]
    SYS["sentin8:sys"]
    SEC["sentin8:secrets"]
    USB["USB GSM modem"]
    TCP["TCP AT bridge"]

    API --> REL
    REL --> GW
    GW -- "M2M post-sms<br/>POST /v1/send (202)" --> DAPI
    DAPI --> REG
    DAPI --> OUT
    DAPI --> IN
    W --> REG
    W --> MW
    MW --> OUT
    MW --> IN
    MW --> SESS
    SESS --> TS
    SESS --> TT
    TS --> USB
    TT --> TCP
    SESS -- "pin_ref resolve" --> SEC
    MW -- "outbox relay (shell)" --> OB
    OB -- "M2M produce" --> BUS
    DAPI -- "audit push" --> AUD
    AUD -- "M2M sentin8:sys:audit:write" --> SYS
```

Trust boundaries: Post and SMS are separate processes with separate
credentials; the only edge between them is the M2M `POST /v1/send` call. The
SMS service holds no PIN in a table - only a reference into Sentin8:Secrets.

### 1.4 Modem ownership - strict environment ownership

Modems are environment-owned. `sms.modems.env_id` is required and RLS is
`ENABLE` + `FORCE`; there is no platform-plane modem row and no cross-env
fallback. An inbound message is therefore owned by the environment of the
modem that received it, and a reply is sent through a modem in that
environment: there is no cross-environment disambiguation step.

Locality is a separate attribute: a USB modem exists on one machine. For a
serial modem the row carries `host` (the `SENTIN8_CAPTAIN_LOCAL_IP` of the
machine that owns the device); for a TCP modem `host` is empty when any
instance may claim it. A service instance only claims modems its own host
can open, and a database lease (`lease_owner`, `lease_expires_at`) makes
the claim exclusive across instances that can reach the same modem.

## 2. Runtime Architecture

### 2.1 Components

```mermaid
graph TD
    subgraph API_LAYER["API layer (axum, src/server.rs)"]
        SND["handlers::send_message<br/>POST /v1/send"]
        MSG["handlers::list_messages / get_message<br/>GET /v1/messages"]
        INB["handlers::list_inbound<br/>GET /v1/inbound"]
        ADM["admin_ui::get_admin_ui / get_admin_data<br/>POST /v1/admin/modems"]
        HLT["handlers::health<br/>GET /v1/health"]
    end

    subgraph DOMAIN["Domain"]
        SESS["at::Session<br/>command / URC / PDU exchange"]
        PDU["pdu::encode_submit / decode_deliver / decode_status_report"]
        ENC["pdu::encode_parts<br/>GSM 7-bit / UCS-2 / UDH"]
        DISP["handlers::classify_cms_error"]
    end

    subgraph WORKERS["Background"]
        SUP["worker::supervise<br/>claim, lease, sweeps"]
        MW["modem_worker::run<br/>one per leased modem"]
        RET["worker::retention_sweep"]
        DL["worker::deadline_sweep"]
    end

    subgraph STORAGE["Storage (schema sms)"]
        D1[("modems")]
        D2[("outbound")]
        D3[("inbound")]
        D4[("inbound_parts")]
        D5[("outbox")]
        D6[("audit_journal")]
    end

    SND --> D1
    SND --> D2
    SND --> D5
    MSG --> D2
    INB --> D3
    ADM --> D1
    ADM --> D2
    ADM --> D3
    SUP --> D1
    SUP --> MW
    SUP --> RET
    SUP --> DL
    MW --> D1
    MW --> D2
    MW --> D3
    MW --> D4
    MW --> D5
    MW --> SESS
    SESS --> PDU
    SESS --> ENC
    MW --> DISP
    RET --> D2
    RET --> D3
    RET --> D4
    DL --> D2
```

### 2.2 Request lifecycle - enqueue an SMS

```mermaid
sequenceDiagram
    autonumber
    participant PO as sentin8:post
    participant SMS as sentin8:sms
    participant A as sentin8:auth
    participant D as sms.outbound / sms.modems

    PO->>SMS: POST /v1/send (post-sms cert, x-sentin8-target-env-id)
    SMS->>SMS: verify_cert_or_token (issuer, signature, expiry)
    SMS->>A: Shield evaluation of sentin8:sms:message:send
    alt denied
        SMS-->>PO: 403 missing scope
    end
    SMS->>SMS: resolve env from x-sentin8-target-env-id (validated against caller)
    SMS->>D: begin tenant tx (set_tenant_context awaited, same connection)
    SMS->>D: SELECT enabled modem ORDER BY priority, created_at LIMIT 1
    alt no enabled modem
        SMS-->>PO: 503 no enabled modem for environment
    end
    SMS->>SMS: encode body -> encoding, parts_total
    SMS->>D: INSERT sms.outbound (status = queued, idempotency_key)
    alt duplicate idempotency key
        SMS->>D: SELECT existing row
        SMS-->>PO: 202 id, status
    end
    SMS->>D: commit
    SMS-->>PO: 202 id, status = queued
```

`POST /v1/send` is enqueue-only. The modem worker owns the send, so a slow
or offline modem never pins a request handler.

### 2.3 Request lifecycle - operator reads and SDUI

```mermaid
sequenceDiagram
    autonumber
    participant D as sentin8:dash
    participant B as sentin8:bff
    participant SMS as sentin8:sms

    D->>B: GET /proxy/sms/v1/admin/ui/modems?target_env_id=...
    B->>SMS: GET /v1/admin/ui/modems (delegated token, env header)
    SMS->>SMS: verify token, require_any_scope(READ_SCOPES), resolve env
    SMS-->>B: AdminPage definition (table + row actions)
    B-->>D: page definition
    D->>B: GET /proxy/sms/v1/admin/modems
    B->>SMS: GET /v1/admin/modems
    SMS->>SMS: begin_tenant_tx(env_id) - RLS context is transaction-local
    SMS-->>B: modem rows
    D->>B: POST /proxy/sms/v1/admin/modems (enable/disable, probe)
    B->>SMS: POST /v1/admin/modems
    SMS->>SMS: verify token, require_any_scope(WRITE_SCOPES), tenant tx
    SMS-->>D: 200
```

### 2.4 Modem worker lifecycle

```mermaid
stateDiagram-v2
    [*] --> unclaimed: modem row created (is_enabled = true)
    unclaimed --> claimed: conditional lease UPDATE wins
    claimed --> connecting: task opens transport
    connecting --> ready: AT session initialized
    connecting --> backoff: open or init failure
    backoff --> connecting: retry after backoff
    ready --> sending: due outbound row claimed
    sending --> ready: parts submitted (status = sent)
    sending --> ready: transient failure (status = queued, next_retry_at)
    ready --> receiving: +CMTI / +CDSI URC or storage poll
    receiving --> ready: PDU decoded, stored, deleted from SIM
    ready --> backoff: transport error or timeout
    backoff --> [*]: lease lost or modem disabled
    ready --> [*]: lease lost or modem disabled
```

### 2.5 Outbound send sequence

```mermaid
sequenceDiagram
    autonumber
    participant MW as modem_worker
    participant D as sms.outbound
    participant S as AT session
    participant M as modem

    MW->>D: claim due row (status queued -> sending, attempts + 1)
    MW->>S: AT+CMGS=<length>
    S->>M: AT+CMGS=<length>\r
    M-->>S: >
    S->>M: <PDU hex>\x1a
    M-->>S: +CMGS: <ref>
    M-->>S: OK
    S-->>MW: message reference
    alt more parts
        MW->>S: next part (UDH ref, seq, total)
    end
    MW->>D: status = sent, part_refs, report_deadline_at
    MW->>D: insert sms.outbox event sent (same tx)
```

### 2.6 Inbound and status-report sequence

```mermaid
sequenceDiagram
    autonumber
    participant M as modem
    participant S as AT session
    participant MW as modem_worker
    participant D as sms.inbound / sms.inbound_parts
    participant O as sms.outbound
    participant B as sentin8:bus

    M-->>S: +CMTI: "SM",<index>
    MW->>S: AT+CMGR=<index>
    S->>M: AT+CMGR=<index>\r
    M-->>S: +CMGR: 0,,<length> + PDU + OK
    MW->>S: AT+CMGD=<index>
    MW->>MW: decode SMS-DELIVER (sender, scts, body, UDH)
    alt single part
        MW->>D: INSERT sms.inbound (dedupe_key)
    else concatenated part
        MW->>D: INSERT sms.inbound_parts (dedupe_key)
        MW->>D: COUNT distinct seq for (sender, ref, total)
        alt complete
            MW->>D: INSERT sms.inbound (assembled body)
            MW->>D: DELETE the assembled parts
            MW->>D: insert outbox event message:received (same tx)
        end
    end
    D-->>B: outbox relay publishes sentin8:sms:message:received

    M-->>S: +CDSI: "SM",<index>
    MW->>S: AT+CMGR=<index> (status report PDU)
    MW->>O: match modem + TP-RA + TP-MR in part_refs
    MW->>O: mark part delivered or failed
    MW->>O: all parts delivered -> status = delivered, outbox event
```

## 3. Data Model

```mermaid
erDiagram
    MODEMS {
        uuid id PK
        uuid env_id
        text name
        text transport
        text device_path
        int baud
        text tcp_addr
        text host
        text pin_ref
        bool is_enabled
        int priority
        text lease_owner
        timestamptz lease_expires_at
        text sim_msisdn
        int signal_dbm
        text health
        text last_error
        timestamptz last_probe_at
        timestamptz created_at
        timestamptz updated_at
    }
    OUTBOUND {
        uuid id PK
        uuid env_id
        uuid modem_id FK
        text to_msisdn
        text from_msisdn
        text body
        text encoding
        int parts_total
        int parts_sent
        jsonb part_refs
        text idempotency_key
        text status
        int attempts
        int max_attempts
        timestamptz next_retry_at
        timestamptz report_deadline_at
        text provider_message_id
        text last_error
        timestamptz created_at
        timestamptz updated_at
    }
    INBOUND {
        uuid id PK
        uuid env_id
        uuid modem_id FK
        text from_msisdn
        text to_msisdn
        text body
        text encoding
        int parts_total
        text dedupe_key
        timestamptz tp_scts
        text raw_pdu
        timestamptz received_at
    }
    INBOUND_PARTS {
        uuid id PK
        uuid env_id
        uuid modem_id FK
        text from_msisdn
        text to_msisdn
        text body
        text encoding
        int part_ref
        int part_seq
        int parts_total
        timestamptz tp_scts
        text dedupe_key
        text raw_pdu
        timestamptz received_at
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
        jsonb details
        boolean pushed
    }

    MODEMS ||--o{ OUTBOUND : "carries"
    MODEMS ||--o{ INBOUND : "receives"
    MODEMS ||--o{ INBOUND_PARTS : "stages"
```

Ownership notes:

- Every table is **env-scoped** (`env_id`), with RLS `ENABLE` + `FORCE` and
  the standard `sentin8_context_initialized() AND env_id = sentin8_current_env_id()`
  policy. The service role carries no `BYPASSRLS`.
- `modems` has `UNIQUE (env_id, name)`, so a modem name is unique inside an
  environment, and `UNIQUE (host, transport, device_path)` in a partial index
  where `device_path` is not null, so one serial device cannot be registered
  twice on the same machine.
- `modems.pin_ref` is a **secret reference**, never the PIN. A row containing
  a literal PIN is a defect.
- `outbound` has `UNIQUE (env_id, idempotency_key)`. `modem_id` is
  `ON DELETE SET NULL` so a message stays auditable after its modem is
  removed.
- `outbound.part_refs` is a JSON array `[{"part": 1, "mr": 0, "status": "submitted"}]`,
  where `mr` is the TP-MR the modem reported for that part.
- `inbound` has `UNIQUE (env_id, modem_id, dedupe_key)`; the key is derived
  from the sender, the TP-SCTS value, and the UDH coordinates when present,
  so a repeat `AT+CMGL=4` after a crash is a no-op.
- `inbound_parts` has `UNIQUE (env_id, modem_id, dedupe_key)` and carries the
  unassembled segments of a concatenated message until every segment arrived.
- `outbox` and `audit_journal` use the canonical platform DDL
  (`sentin8_outbox::outbox_table_sql("sms")`,
  `sentin8_audit::audit_journal_sql("sms")`).

Outbound state machine:

```mermaid
stateDiagram-v2
    [*] --> queued: POST /v1/send
    queued --> sending: worker claims the row
    sending --> sent: every part accepted (+CMGS + OK)
    sending --> queued: transient failure, next_retry_at set
    sending --> failed: permanent failure (bad number, rejected PDU)
    sending --> dlq: attempts reached max_attempts
    sent --> delivered: +CDS reports every part delivered
    sent --> failed: +CDS reports a permanent failure
    sent --> unknown: report_deadline_at passed with no report
    unknown --> [*]
    delivered --> [*]
    failed --> [*]
    dlq --> [*]
```

Modem state:

```mermaid
stateDiagram-v2
    [*] --> disabled: registered with is_enabled = false
    disabled --> enabled: operator enables
    enabled --> enabled: lease renewed every LEASE_TTL / 3
    enabled --> healthy: session initialized
    healthy --> degraded: signal lost / SIM unavailable
    healthy --> degraded: transport error
    degraded --> healthy: reconnect and re-initialize
    healthy --> disabled: operator disables
    degraded --> disabled: operator disables
```

## 4. API Surface

| Endpoint | Audience | Authorization | Notes |
|---|---|---|---|
| `GET /v1/health` | platform | none | liveness; platform `LiveHealth` shape (`status`, `service`, `version`, `build`, `active_connections` when the shell registered the traffic gauge) |
| `POST /v1/send` | Post (`post-sms`) or tenant | Shield `sentin8:sms:message:send` (or `sentin8:sys:admin`) | body `{to, body, from?, idempotency_key}`; env from `x-sentin8-target-env-id` (M2M) or the token; 202 `{id, status}` |
| `GET /v1/messages` | tenant | Shield `sentin8:sms:message:read` | filter `status`, `to`; ordered by `created_at DESC`, limit 200 |
| `GET /v1/messages/{id}` | tenant | Shield `sentin8:sms:message:read` | outbound detail with `part_refs` |
| `GET /v1/inbound` | tenant | Shield `sentin8:sms:message:read` | inbound messages, ordered by `received_at DESC`, limit 200 |
| `GET /v1/admin/ui/{page}` | operator | Shield `sentin8:sms:read` / `sentin8:sms:admin` | SDUI pages `overview`, `modems`, `inbound`, `outbound`, `settings` |
| `GET /v1/admin/{resource}` | operator | Shield `sentin8:sms:read` / `sentin8:sms:admin` | SDUI table rows (`modems`, `outbound`, `inbound`) |
| `POST /v1/admin/modems` | operator | Shield `sentin8:sms:modem:write` | create/update a modem row; enable/disable |
| `POST /v1/admin/modems/probe` | operator | Shield `sentin8:sms:modem:write` | queue an immediate signal/registration probe (`AT+CSQ`, `AT+CREG?`) for the worker |
| `GET/PUT/DELETE /v1/admin/policy-sets...` | operator | shared Shield admin surface | policy administration, same implementation as every service |

Authorization scopes:

| Scope | Meaning |
|---|---|
| `sentin8:sms:message:read` | read outbound and inbound messages |
| `sentin8:sms:message:send` | enqueue an outbound message |
| `sentin8:sms:modem:read` | read the modem registry |
| `sentin8:sms:modem:write` | create, update, enable, disable, probe modems |
| `sentin8:sms:read` / `sentin8:sms:write` | SDUI operator surface read / write |
| `sentin8:sms:admin` | role name covering the service's admin scopes |
| `sentin8:sms:policy:read` / `sentin8:sms:policy:write` | Shield policy administration |

Events (outbox rows in the same transaction as the domain change; stream
family `sms`; payload-complete so consumers never call back):

```mermaid
sequenceDiagram
    autonumber
    participant MW as modem_worker
    participant D as sms.outbox (same tx)
    participant R as shell outbox relay
    participant B as sentin8:bus
    participant C as consumer

    MW->>D: INSERT event (same tx as status change)
    R->>D: drain unrelayed rows (owner-side helper, per-env tx)
    R->>B: POST /v1/produce (M2M sentin8:bus:produce)
    B-->>C: stream sms event
    R->>D: relayed = true
```

| Event type | Fires when |
|---|---|
| `sentin8:sms:message:sent` | every part of an outbound message was accepted by the modem |
| `sentin8:sms:message:delivered` | every part was reported delivered by the SMSC |
| `sentin8:sms:message:failed` | a part failed permanently or the retry budget was exhausted |
| `sentin8:sms:message:received` | an inbound message was stored (single part or reassembled) |

## 5. Cross-Cutting Concerns

**Authentication.** Every handler calls `auth::verify_cert_or_token`, which
accepts either a workload certificate presented over the TLS plane (TLS
injects `x-sentin8-client-cert-subject` and the thumbprint) or a bearer JWT
verified against Sentin8:Auth. The certificate path is what lets
Sentin8:Post call `/v1/send` without minting a user token.

**Tenant resolution + RLS.** `env_id` comes from `x-sentin8-target-env-id`
(M2M, validated against the caller's scope) or from the token's `env_id`
claim. Handlers never parse a hostname. `set_tenant_context` is async,
awaited, and executed on the same connection as the query that follows it;
the context is transaction-local, so every query family opens one explicit
transaction.

**Modem targets are validated.** A modem row names a host target the worker
opens: a serial `device_path` or a TCP `tcp_addr`. Both are validated at
registration (`POST /v1/admin/modems` refuses 400) and again before every
open, so a row written before the rule existed cannot bypass it. A serial
path must be absolute, free of `.`/`..` components, and under the configured
device root (`SENTIN8_SMS_DEVICE_ROOT`, `/dev` by default). A TCP address
must be `host:port` with a numeric port, and every address it resolves to
must be admitted by the platform egress policy (`address_allowed`: a
non-interior address, or one the operator's `SENTIN8_EGRESS_ALLOW_CIDRS`
names) - so a tenant admin cannot make the service dial an interior
control-plane address.

**Background workers.** The worker has no tenant context of its own and RLS
is FORCE'd on every table. Cross-environment reads therefore go through
owner-side `SECURITY DEFINER` helpers that return only identifiers and env
ids (`sms.sms_candidate_modems`, `sms.sms_retention_envs`,
`sms.sms_report_deadline_envs`); every read and write of row content runs in
a per-env transaction with the context set on that connection.

**Idempotency.** `POST /v1/send` dedupes on `(env_id, idempotency_key)`; a
replay returns the existing row with 200. Inbound dedupes on
`(env_id, modem_id, dedupe_key)`. Sending is at-least-once at the AT layer:
if the transport dies after `+CMGS` but before the status update commits, the
row is retried and the recipient may receive a duplicate; the event payload
carries `id`, so consumers can dedupe.

**Secrets.** A modem's SIM PIN is resolved through Sentin8:Secrets by
`pin_ref` at session initialization and used only in the `AT+CPIN` exchange.
The PIN is never logged, never returned by an API, and never stored.
`modems.pin_ref` is a reference; a literal PIN is rejected by the admin
handler.

**Lease and locality.** A lease is `lease_owner` + `lease_expires_at` in
`sms.modems`, renewed every `LEASE_TTL / 3` seconds. The claim UPDATE is
conditional (`lease_owner IS NULL OR lease_owner = $owner OR lease_expires_at < now()`)
inside the env's tenant transaction, so two instances on the same host cannot
both claim a modem and a crashed instance's modem is reclaimed after the TTL.
A worker whose lease-renew update touches zero rows stops its task.

**Pacing and backpressure.** The worker sends one part at a time with
`SENTIN8_SMS_SEND_PACING_MS` between commands. The queue is capped by the
`outbound` table itself: `POST /v1/send` refuses with 503 when the count of
`queued` rows for the selected modem exceeds `SENTIN8_SMS_QUEUE_MAX` (default
500). Retries use the platform curve: 1s, 5s, 30s, 2min, 10min, then the
last step repeats.

**Audit journaling.** Modem mutations, sends, deliveries, and failures write
a row in `sms.audit_journal` in the same transaction as the domain change;
the shell's audit push drains it to Sentin8:Sys `POST /v1/audit`.

**Graceful drain.** On `upgrade-instance`, the shell reports the active
connection gauge; the worker checks a shutdown flag between commands, lets
the in-flight AT command finish (bounded timeout), stops claiming new rows,
and exits; the lease expires and the replacement instance claims the modem.

**TLS posture.** The service terminates PQ TLS in-process through the
`sentin8-tls` library; the modem link is a local serial device or a trusted
TCP bridge on the operator's network. A TCP modem address is validated to be
a `host:port`; plaintext TCP is accepted only because the operator bridges a
local device (a serial-over-TCP gateway); the row records the address and the
operator is responsible for network isolation.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A["AT command issued"] --> B{"reply within timeout?"}
    B -- no --> C["close transport, mark modem degraded"]
    C --> D["reconnect after backoff"]
    D --> E{"session initialized?"}
    E -- no --> D
    E -- yes --> F["poll stored messages AT+CMGL=4"]
    F --> G["process stored PDUs, delete from SIM"]
    B -- "ERROR / +CMS ERROR" --> H{"permanent code?"}
    H -- yes --> I["outbound.status = failed, event failed"]
    H -- no --> J{"attempts < max_attempts?"}
    J -- yes --> K["status = queued, next_retry_at = curve"]
    J -- no --> L["status = dlq, event failed"]
```

- **Process crash mid-send.** The row is `sending` with `attempts` already
  incremented and a lease that expires after `LEASE_TTL_SECS`. The next
  instance to claim the modem treats a `sending` row whose lease is gone as
  due: it retries the send (the recipient may see a duplicate, which is the
  documented at-least-once rule).
- **Transport dies after a stored-message event.** `+CMTI` is acknowledged by
  the modem before the service reads the index. The recovery is the periodic
  `AT+CMGL=4` scan: every stored message is read, decoded, and deduped; the
  deleted index is deleted after the store commits.
- **SMSC status report lost.** `sent` rows carry `report_deadline_at`
  (`SENTIN8_SMS_REPORT_DEADLINE_MINS`, default 120). The deadline sweep flips
  overdue `sent` rows to `unknown`; the delivery is not retried, because the
  message was accepted.
- **Secrets outage at session init.** If `pin_ref` cannot be resolved, the
  worker keeps the modem in `degraded` and retries; sends stay `queued`.
- **Lease contention.** Two instances on one host race to claim a modem; the
  conditional UPDATE lets exactly one win; the loser skips it on the next
  supervisor tick.
- **Retry exhaustion.** `attempts` reaching `max_attempts` lands the row in
  `dlq` with `last_error`; the event `sentin8:sms:message:failed` fires. An
  operator can requeue from the SDUI page (`POST /v1/admin/outbound/retry`),
  which resets `status = queued`, `attempts = 0`, `next_retry_at = NULL`.

## 7. Concurrency & Performance Model

```mermaid
graph LR
    SUP["worker::supervise (tokio task)"] -- "5s tick" --> CLAIM["claim candidate modems"]
    SUP --> SPAWN["spawn modem_worker per modem"]
    SPAWN --> W1["modem_worker A<br/>AT session + lease renew"]
    SPAWN --> W2["modem_worker B<br/>AT session + lease renew"]
    SUP -- "60s tick" --> RET["retention sweep"]
    SUP -- "60s tick" --> DL["deadline sweep"]
    W1 --> P1["postgres pool (capped)"]
    W2 --> P1
    RET --> P1
    DL --> P1
    SUP --> P1
```

- **Task layout.** One supervisor task per process; one task per leased
  modem. Each modem task owns its transport and is the only reader and
  writer of that serial port; there are no shared locks on the AT link.
- **AT link.** A single in-flight command per modem. A URC can arrive
  between commands and is queued; the session classifies every line it reads
  so a URC never corrupts a command reply.
- **Pool.** The shell owns the capped pool (`SENTIN8_PG_POOL_MAX`); workers
  take short-lived connections for claim/update transactions and never hold
  a connection across an AT command.
- **Pacing.** `SENTIN8_SMS_SEND_PACING_MS` between parts limits the burst to
  what a GSM modem accepts (typically one SMS per second or slower); a
  queued backlog drains at that rate by construction.
- **Inbound scan.** `SENTIN8_SMS_SCAN_INTERVAL_SECS` (default 30) for the
  `AT+CMGL=4` recovery scan; a modem's own `+CMTI` URC is the low-latency
  path.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

1. Every modem row belongs to one environment; there is no platform-plane
   modem row and no cross-env modem read.
2. Only one worker task holds a modem lease; a lease renewal that updates
   zero rows stops the task.
3. Every `outbound` row is sent through a modem in its own environment.
4. `pin_ref` is NULL or a `secrets://` reference; a literal PIN is a defect.
5. RLS is `ENABLE` + `FORCE` on every table; the service role has no
   `BYPASSRLS`; the explicit `env_id` clauses in queries are defence in
   depth.
6. `set_tenant_context` is awaited on the same connection as the query; no
   handler or worker queries tenant tables under a bare pool.
7. Every state transition that emits an event writes the outbox row in the
   same transaction as the state change.
8. An outbound row that reached `sent` is never retried; only `queued` and
   stale `sending` rows are sent.
9. `sms.modems.modem_id` references are `ON DELETE SET NULL` so deleting a
   modem never erases message history.
10. The PDU codec never accepts a malformed TPDU silently: decode returns an
    error and the worker records it on the modem and skips the message
    (`AT+CMGD` still runs so a corrupt SIM slot cannot block the queue).
11. A modem host target is admitted before it is opened: a serial
    `device_path` stays under `SENTIN8_SMS_DEVICE_ROOT`, and a TCP
    `tcp_addr` resolves only to addresses the egress policy admits.

No `unsafe` code is used; the crate sets `#![forbid(unsafe_code)]`.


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
    E["E2E (sentin8-e2e CLI spec):<br/>health, modem list, inbound read"] --> I
    I["Integration (DB):<br/>RLS env isolation, idempotency,<br/>state transitions, retention sweep"] --> U
    U["Unit:<br/>PDU vectors, GSM 7-bit / UCS-2,<br/>AT parser, error classification,<br/>fake-modem session test"] --> B
    B["Build gates:<br/>make build (0 warnings), make test,<br/>make lint, openapi drift guard"]
```

- **Unit.** PDU encode/decode vectors from 3GPP TS 23.040 examples
  (address odd/even, GSM 7-bit with extension characters, UCS-2, UDH
  concatenation, status report decode). The AT session is exercised against
  an in-memory fake modem implementing `ModemTransport`: command reply,
  `>` prompt, URC interleaving, `+CMGS`, `AT+CMGR`, `AT+CMGL=4`, error
  classification.
- **Integration.** DB-backed tests skip when tables are absent. They cover
  RLS isolation between two environments, idempotent enqueue, the outbound
  state machine on the fake modem, inbound dedupe + reassembly, and the
  retention sweep deleting only terminal rows older than the window.
- **Router guard.** The OpenAPI drift guard asserts the compiled spec covers
  every served route.
- **Registration contract.** `tests/registration.rs` validates the policy
  sets the binary prints for `--print-registration` with the same
  `sentin8::shield::validate_record_text` gate and the enroll dry-run mirror
  (`dry_run_mirror`) `vertical enroll` applies, plus the double-colon
  `Action::"` token every permit must carry. A malformed permit therefore
  fails `make test` instead of the enroll run.
- **Not tested here.** Real-hardware AT variance (vendor-specific `AT+CNMI`
  quirks) is covered by the operator runbook; the platform E2E suite covers
  the HTTP surface through the BFF proxy.

## 10. Open Questions

- **MMS / flash / WAP push.** Out of scope; only text SMS (GSM 7-bit and
  UCS-2) is encoded and decoded.
- **Multi-modem routing policy.** The first modem by `priority` is selected
  at enqueue; weighted load distribution across several modems of the same
  environment is a future design, not a phased rollout.
- **Per-sender alphanumeric addresses.** Only E.164 numeric destinations are
  encoded; alphanumeric TP-OA decode is supported on inbound.
- **SIM storage capacity.** The scan deletes messages after storing them; a
  SIM that fills faster than the scan interval degrades to `AT+CMGL` error
  handling, which is surfaced on the modem's health.

