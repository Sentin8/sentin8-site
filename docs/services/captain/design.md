---
title: "Sentin8:Captain - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-captain/edit/main/DESIGN.md
---
# Sentin8:Captain - Detailed Design Document

> **Status**: The supervisor/monitor/scaler/upgrade internals are documented
> at the same depth in the upstream monorepo's
> `services/captain/DESIGN.md` (the split's source of truth, RS §4.3). This
> repo-level DDD carries that design forward and adds the **multi-host fleet
> plane (§11)** - machine provisioning, fleet enrollment, placement, and
> remote spawn - which is designed here first and implemented in this repo.

## 1. Scope & Context

The boot catalog includes `sentin8:command`. Its binary path remains owned by
runtime enrollment; Captain does not gain command-center domain knowledge.

Sentin8:Captain is the fleet's process supervisor and cluster autoscaler:
it spawns every service as a child process (own process group), registers
each instance in the Valkey registry, samples CPU/memory/latency per tick,
probes health, self-heals dead instances, runs rolling zero-downtime
upgrades, brokers the first-boot bootstrap enrollment secret, and - on the
fleet plane (§11) - provisions machines through OpenTofu, enforces
per-service placement constraints, and spawns services on remote machines.
There is exactly one captain per machine.

- **Owns**: the Valkey registry (`captain:svc:*`), the machine lock, the
  rolling-upgrade keys, the port pool + reservations, the autoscaler
  leader lock + pending queue + provision order, the bootstrap enrollment
  record (`{run_dir}/bootstrap-enrollment.json.enc`) and its fleet
  publication (`captain:enrollment:{ip}`), the UDS control channel, and
  the PID file. **No PostgreSQL tables of its own** - the DB is used only
  for the Shield policy substrate (boot + hot reload).
- **Does NOT own**: the services' runtime behavior, their M2M identities
  (children self-register via DCR), TLS termination (in-process per
  service), the app registry, or event routing.

```mermaid
graph TD
    subgraph OPS["Operators"]
        CLI["sentin8-cli (device flow)"]
        SDUI["dash SDUI pages"]
    end
    subgraph CAP["sentin8:captain (one per machine)"]
        SRV["TCP API + UDS captain.sock"]
        MON["monitor tick 3s<br/>procfs · health probe · transitions ·<br/>self-heal · scaler · provision"]
        SUP["supervisor<br/>spawn · stop · adopt · heal"]
        PLACE["placement gates<br/>pin / anti / singleton"]
        FLEET["fleet plane (leader)<br/>remote spawn · enrollment publish"]
        PROV["provision (leader)<br/>tofu backends"]
        REG[("Valkey registry<br/>captain:svc:* · captain:host:*<br/>captain:enrollment:*")]
    end
    subgraph CHILDREN["Child services"]
        ALL["…every catalog entry"]
    end
    CLI -- "Shield sentin8:captain:admin" --> SRV
    SRV --> SUP & MON & PLACE
    MON --> SUP & PROV
    PROV -- "tofu apply → new machine<br/>(module owns bring-up)" --> NM["new machine: captain<br/>bootstraps against the same Valkey"]
    FLEET -- "POST /v1/captain/instances<br/>M2M sentin8:captain:instances:write" --> RM["remote captain"]
    SUP -- "spawn_command (env allowlist)" --> CHILDREN
    SUP & PROV & FLEET --> REG
```

Trust boundaries: the TCP API is Shield-gated (step-5 Shield decision, or
UDS `SO_PEERCRED`); the inter-captain spawn channel is a cert-bound M2M
workload with a single granular scope (`sentin8:captain:instances:write`) -
never the operator `sentin8:captain:admin` scope; children inherit only
the deliberate env allowlist.

## 2. Runtime Architecture

| Module | Role |
|---|---|
| `server.rs` | Boot reconcile (binary-identity adoption), advisory machine lock + PID file, health-gated tiered spawn (D6), monitor start, graceful shutdown, TCP + UDS routers. |
| `catalog.rs` | `ServiceCatalogEntry` spawn definitions (static catalog + external `catalog.json`); `spawn_command()` env propagation; placement parsing (`pin:`/`anti:`); provision thresholds. |
| `placement.rs` | Placement decision seams: `placement_admits`, `singleton_violation`, fleet-wide co-location checks. Pure functions over registry rows - testable without Valkey. |
| `store.rs` | Valkey registry: upsert/status marks/metrics/counters, pub/sub `captain:changed`, advisory lock, terminal-state cleanup, daily reset. |
| `handlers.rs` | Management API, Shield gate, upgrade/status SSE streams, catalog merge, start-services, **remote-spawn endpoint**, autoscaler approval. |
| `monitor.rs` | 3s tick: procfs → probes → transitions → self-heal → scaler → host sample (+ cgroup mode) → provision eval → enrollment re-stamp + fleet publication. |
| `supervisor.rs` | Spawn (register + reaper), stop, adoption, self-heal backoff, drain. |
| `scaler.rs` | In-machine scale evaluation (placement-gated); free-port scan + atomic reservation. |
| `provision.rs` | Leader lock, saturation/idle evaluation, OpenTofu backends (`docker`, `cloud`, `hypervisor`, `bare-metal`), pending queue + approval, graceful-leave deprovision. |
| `bootstrap.rs` | Enrollment secret lifecycle (generate → seal 0600 → TTL re-stamp → clear on shutdown → publish to fleet key). |
| `procfs.rs` | Per-pid CPU%, RSS, host samples (`/proc` or cgroup v2 under `SENTIN8_CAPTAIN_TELEMETRY=cgroup`), zombie-aware liveness. |

Boot order (D6): tiers spawn in `start_priority` order and each tier waits
for the previous tier's `Active` (bounded by
`SENTIN8_CAPTAIN_TIER_GATE_TIMEOUT`, warn-degrade on timeout).

**Tier ordering encodes the platform's startup dependency ledger**
(AGENTS rule 3 - every edge declared, one-way, never per-request):

| Tier | Services | Why it starts here |
|---|---|---|
| 0 | captain | self - the supervisor itself |
| 2 | acme | CA plane - every service's cert fetch needs it Active |
| 10 | auth | identity plane - the only issuer; domain-truth boot verifies through it |
| 15 | **sys** | **domain-truth BEFORE the ingress**: the proxy resolves tenant hostnames via Sys's owner API (`GET /v1/resolve/hostname`, M2M `sentin8-proxy-tls`), and the embedded `sentin8-tls` resolver inside EVERY service dials Sys through the proxy on cache miss - a tenant resolve against a not-yet-started sys leaves every tenant SNI unresolvable in the boot window. Sys's own boot is fail-open (MemBus warm-up spawned, DCR loaded from the credential store, SSE consumer retries), so starting it while proxy/bus are still down is safe. One-way edge: sys never calls back into proxy at boot. |
| 20 | proxy, bus | ingress transport (tenant-resolve misses now hit a LIVE sys) + durable change-signals - everything downstream boots through a fully armed ingress |
| 30 | storage, db, post, cron, stat, func, flow, ai, infer, secrets | middleware |
| 40 | app | business |
| 50 | bff, web | gateway + web apps |

The proxy itself boots fail-open (static platform-SNI routing, resolver
seed riding the declared `sys.vertical_services` SELECT + 30s safety
poll), so the ordering is about FULL tenant routing being armed - not a
liveness requirement; the gate is the fast-path guarantee.

**The gate reads the registry through the hash shape it wrote** (D6 gate
correctness): the Valkey registry stores each instance as HASH
`captain:svc:{service_type}` → FIELD `{ip}:{port}` - the exact shape
`store::upsert_instance` writes and `list_for_ip`/`list_all` read. The
gate consults `store::get_instance` (HGET on that pair). A bare
`GET "{ip}:{port}"` - the field string treated as a standalone string
key - reads a key that never exists, so the gate polled `nil` every
second: it could NEVER pass, and every boot degraded to its full
`SENTIN8_CAPTAIN_TIER_GATE_TIMEOUT` per tier (five tiers × 60s of pure
waiting on a healthy fleet - `make start` at ~5 minutes while the
services were all `Active` within seconds, plus the "degraded mode"
warning for a gate that was structurally blind).

### 2.0 Instance resolution - binary paths come from enrollment, never from a search

Where a service's binary lives is **registration data, not supervisor
configuration**. The captain does not search for binaries and holds no
path list: it reads one Valkey key per service and execs what it finds.

```mermaid
flowchart LR
    F["service-registration.json<br/>declares `binary`"] --> EN["sentin8-cli vertical enroll<br/>resolve to an absolute path<br/>(repo dir / install dir)"]
    EN -->|"REFUSES, names service"| X["unresolvable path - enroll fails"]
    EN -->|"SET captain:binary:{service_type}"| V[("Valkey")]
    CAP["captain, at spawn / upgrade"] -->|"GET captain:binary:{service_type}"| V
    V -->|"absolute path"| CAP
    CAP --> EXEC["Command::new(path)"]
```

**The key.** `captain:binary:{service_type}` holds the absolute path of
the service's executable. `vertical enroll` writes it in the same pass
that writes the other `captain:*` registration keys (known verticals,
app dirs, workloads) - one writer, one projection, one consumer. The
captain is the consumer and NEVER the writer: a supervisor that can
rewrite its own exec paths is an RCE surface.

**Fail at the contract, not at the process.** An enroll that cannot
resolve a path REFUSES, naming the service and the locations probed. It
never records an empty path; the captain therefore never has to guess
and an unregistered-but-built service cannot be spawned by ambient
discovery. A missing key at spawn is a hard error for that instance -
the same error class as a missing fragment, with the same fix (enroll).

**No fallback, by construction.** The retired
`SENTIN8_CAPTAIN_BINARY_PREFIX` colon-chain is deleted, not deprecated:
nothing may resolve a binary by probing directories. The resolution
steps that remain in the CLI are the entry's OWN repo dir
(`RegistryService::source_dir` - registration data) and a DECLARED
path in the fragment (the packaged-install shape: `/usr/bin/{binary}`).
The platform's own services register through the same surface as
every vertical - the built-in `default_catalog` keeps per-service
POLICY (tier, ports, probe shape, `upgrade_stop_first`) but carries no
location: `binary`/`binary_path` stop being captain's business.

**Upgrade reads the key, not the spawn-time snapshot.** `run_upgrade`
re-resolves the path from Valkey for the successor instance, so a
re-enroll with a new path takes effect on the next `upgrade-instance`
with no captain restart. There is no per-request path override: an
upgrade request able to set an exec path is the same RCE capability as
`merge-catalog` and the surface is not widened for it.

**Boot order holds.** Valkey is in the infra tier - up before the
captain - so the first spawn of a cold boot reads keys the
provision-on-boot pass wrote moments earlier. The captain never
depends on a service it supervises (it spawns sys; it does not read
sys), and it acquires no database dependency from this: Postgres stays
the system of record, owned by sys, queried by sys.

| Invariant | Statement |
|---|---|
| BIN-1 | Every spawn resolves its binary from `captain:binary:{service_type}`; no filesystem search exists |
| BIN-2 | Enrollment is the only writer of the key; the captain never writes it |
| BIN-3 | An unresolvable path fails enrollment - an empty path cannot be recorded |
| BIN-4 | A missing key fails the instance's spawn with an error naming the service and the enroll fix |
| BIN-5 | Upgrade re-reads the key; a new path lands on the next upgrade without a restart |

**The platform label map is live catalog state, never a boot snapshot.**
`SENTIN8_TLS_PLATFORM_LABELS` is *derived* from the catalog
(`config::platform_labels`: one `label:service_type` pair per entry, the
entry's `extra_env` `sentin8_subdomain` override when declared, the dash
form of its service_type otherwise). It is re-derived whenever the live
catalog changes (`merge-catalog` - what `vertical enroll` calls while the
fleet runs) and stamped on **every** child at spawn
(`config::current_platform_labels`), on both spawn branches. An entry
merged after the captain booted therefore reaches its children, and any
service's resolver answers the new label statically - no captain restart,
no child restart. This is the same rule BIN-5 applies to binary paths,
generalized: registration is the only writer of the fleet's shape, and a
registration applied while the fleet runs must take effect without
restarting the fleet.

The map is an *optimization*, never a correctness gate: a label the map
does not carry falls through to Sys's owner API (`GET
/v1/resolve/hostname`, `sentin8-tls` `context.rs` step 3), so a child
spawned before a merge still resolves the new label - one owner-API call
instead of zero. The two halves are complementary: the closed
core-platform table (`sentin8_config::core_platform_service_for_label`)
keeps boot-order resolution database-free for the platform's own leaves,
and the live refresh keeps the vertical labels warm.

**The enrollment catalog overlay is registration state.** `merge-catalog`
writes the merged entries to HASH `captain:catalog` (field =
service_type) and boot merges that overlay over `default_catalog` before
`AppState` is built - the overlay wins per service_type. Both supervisor
replacement paths (`upgrade-self` and `captain restart`) otherwise lose a
vertical enrolled while the fleet ran: the successor boots with the
platform catalog only, the label map is derived without the vertical, and
`captain start <service>` answers `service not in catalog` for a service
that is still serving. The overlay closes that: enrollment survives every
restart, so registration is restart-free end to end (enroll → durable
catalog → live label map → per-spawn stamp).

### 2.1 Captain as a registered service (policy hot-reload plane)

Captain is a **starter** (builds and boots before any service) but it is
NOT exempt from the platform's identity/authorization architecture: it
boots the SAME Shield pipeline every shell service boots
(`sentin8::shield::runtime::boot_full` - engine load, live role
resolution, hot-reload consumer, decision telemetry). Two consequences:

1. **Captain's admin API is Shield-gated** - `/v1/captain/*` mutations
   evaluate the enforced `scope-mirror` policy set (step 5), so an
   operator's role/scope changes must reach captain WITHOUT a restart.
2. **Policy hot-reload rides Sentin8:Bus** - `sentin8:sys:policy:*` events
   flow over the `policy` SSE stream, consumed by the M2M workload
   `sentin8:captain-policy` (scope `sentin8:bus:consume`; the
   `captain-policy` alias covers the short-form spelling). The M2M/Bus
   dependency exists ONLY for this hot-reload plane (plus decision
   telemetry to Stat via `sentin8:stat:measure`) - never on the
   per-request path, and never for fleet control.

**Enrollment is therefore mandatory**: captain self-describes its six M2M
workloads via `--print-registration --section=m2m_grants`
(`registration.rs`), and the platform group's `enroll` target MUST
include `../sentin8-captain` so `vertical enroll` upserts those grants
into `auth.m2m_scope_grants`. Without enrollment, auth's DCR scope gate
fail-closed 400s every `sentin8:captain-policy` registration
(`workload is not granted M2M scope registration`), the background DCR
task retries every 3s forever, and each retry mints a FRESH bootstrap
client certificate from Acme before the doomed registration attempt -
producing a cert-mint storm at Acme and an unhealable `DCR pending`
token source (policy changes then never reach a running captain).

Boot-order independence is preserved: `build_with_dcr` returns
immediately (captain serves with a fail-closed admin gate while auth is
still cold) and the background DCR task heals the token source once auth
is reachable. The one-time operator duty is running `make enroll` after
`make start` (the same duty every other service carries).

```mermaid
sequenceDiagram
    autonumber
    participant OP as operator
    participant EN as sentin8-cli vertical enroll
    participant A as sentin8:auth
    participant C as sentin8:captain
    participant AC as sentin8:acme
    OP->>EN: make enroll (includes ../sentin8-captain)
    EN->>A: upsert auth.m2m_scope_grants rows<br/>(captain-audit, sentin8:captain,<br/>sentin8:captain-policy, captain-remote, …)
    C->>AC: POST /v1/client-cert (bootstrap enrollment)
    AC-->>C: m2m-sentin8:captain-policy cert (minted ONCE)
    C->>A: POST /oauth/register (mTLS, thumbprint)
    A-->>C: 201 client_id
    C->>A: POST /mtls/oauth/token
    A-->>C: token (scope sentin8:bus:consume)
    C->>C: policy SSE hot-reload connected
```

Failure branches: auth unreachable → background DCR retries every 3s
(captain keeps serving, admin gate fail-closed); auth reachable but grant
rows missing → 400 per attempt AND a fresh cert mint per attempt
(the mint-stability guard in `sentin8::identity::m2m` limits re-issuance
to one mint per boot + probe-verified reuse after that, so the retry
loop can no longer churn certificates while the enrollment gap is being
fixed).

## 3. Data Model

Captain owns **no tables** - the durable state is Valkey:

**Catalog and the boot-spawn filter.** Captain's catalog is always the FULL
union: the built-in platform entries plus every external
`SENTIN8_CAPTAIN_CATALOG_PATHS` entry. `SENTIN8_SERVICES` (comma-separated,
colon-canonical) is a **boot-spawn allow-list, not a catalog prune**: it
filters which tiers `start_and_register_all` spawns at boot ONLY. The live
catalog stays complete, so `POST /start-services`, per-instance actions
(against the live catalog), placement, and remote spawn can name ANY
registered service type at any time - a second repo's `start` after a
trimmed boot works without restarting the captain.

**Boot scope default .** When `SENTIN8_SERVICES` is unset,
boot spawns the PLATFORM services only (`sentin8:*` from the built-in
catalog) - never the external vertical catalog entries. The operator
opts into a full-fleet boot explicitly (`SENTIN8_SERVICES=all` or an
enumerated list). Rationale: the unset case is overwhelmingly a
platform-group `make start` or a plain `sentin8-cli captain start`;
spawning 100+ vertical services there (verified live 2026-10-17: a
boot without the pin started every vertical's services - dozens of
unwanted processes racing the platform for ports
and Valkey connections) is the accident, and "all" is the deliberate
multi-vertical fleet bring-up. The explicit services argument
(`sentin8-cli captain start <types…>`) is honored on the cold-boot
path too: the CLI resolves the types through the catalog and exports
them as the boot allow-list for the spawned captain, so the argument
can no longer be silently dropped when the API is not yet listening.

**Readiness accounting rides the boot scope .** The
`GET /v1/captain/startup-stream` SSE feed computes `total` and the
`pending` list over the EFFECTIVE BOOT SET - the resolved boot
allow-list threaded into `AppState` - never over the live catalog
union. A scoped boot reports its own denominator (e.g. the
platform-core scope → `⏳ 18/19 ready - waiting on: sentin8:sign`) and
turns `ready` the moment the scoped types are Active; an unscoped
(`all` or unset-with-union-default) boot keeps union accounting.
Vertical types deliberately NOT spawned are invisible to the stream -
they are catalog knowledge for `start-services`/per-instance actions,
not pending boot work. The scoped stream completes instead of hanging
to the 300 s cap on types no caller asked to spawn.

| Key | Type | Contents |
|---|---|---|
| `captain:svc:{service_type}` | HASH (field `{ip}:{port}`) | `ServiceInstance` JSON. Union-keyed by `(service_type, port)`. |
| `captain:lock:{ip}` | string (pid, `SET NX EX 30`) | one-captain-per-machine lock. |
| `captain:upgrade:{key}` | string JSON (TTL 600s) | upgrade progress, published under old + new keys. |
| `captain:host:{ip}` | string JSON (TTL 120) | host sample `{cpu_pct, mem_pct, used_mb, saturated, saturated_service}` - cgroup-scoped when `SENTIN8_CAPTAIN_TELEMETRY=cgroup`. |
| `captain:port:reserve:{ip}:{port}` | string (TTL 60) | upgrade port reservation. |
| `captain:alerts` | HASH (`{service_type}` → `ServiceAlert` JSON) | **warn-10 crash-loop alerts**: `{service_type, restarts, reason, log_path, at}` - recorded at give-up (supervisor), cleared when the service reaches `Active` (monitor) or via the operator surfaces. |
| `captain:autoscaler:lock` | string (pid, TTL 30) | provision leader lock. |
| `captain:provision:last`, `captain:deprovision:{ip}` | strings | cooldown anchors (shared by scale-out + scale-in - the flap guard). |
| `captain:provision:order` | list | machine provision order (LIFO scale-in; head = base, never retired). |
| `captain:provision:pending` | hash (`{kind}:{ip}`, EXPIRE 3600) | manual-approval requests. |
| `captain:enrollment:{ip}` | string JSON (TTL 120) | **fleet enrollment record (§11.2)**: `{secret, generated_at, ip}` - the sealed local record published per tick so any machine's acme can verify any machine's first-boot claim. |
| `captain:changed` | pub/sub | registry change notifications (proxy/TLS resolvers). |

## 4. API Surface

| Endpoint | Method | Gate | Notes |
|---|---|---|---|
| `/v1/health` | GET | none | liveness. |
| `/v1/captain/readiness` | GET | **ungated** | 200 when every catalog type has ≥`MIN_INSTANCES` Active. |
| `/v1/captain/services` (list/get/post-action) | GET/POST | Shield `sentin8:captain:admin` | instance lifecycle: `restart|stop|start|upgrade`; captain-self → 409. |
| `/v1/captain/upgrade-status|upgrade-stream|startup-stream|shutdown-stream` | GET | gate | 2s polls; terminal `complete/aborted/rolled_back`. The **startup-stream** additionally emits a first-class `alert` SSE event per crash-looped service (give-up after `MAX_RESTARTS`): `{service, restarts, reason, log_path}` - read from the `captain: alerts` HASH, cleared when the service next reaches `Active` - **on ANY path** (self-heal respawn, last-resort spawn, boot adoption, manual start): the monitor clears the alert on every healthy probe of an Active instance (idempotent HDEL), not only the `Starting → Active` transition - an adopted instance never passes through `Starting`, and a transition-only clear left stale alerts on healthy services for a whole session (follow-up, 2026-10-17) (supervisor records on give-up, monitor clears on recovery; a failed boot is an operator-visible event, never a bare "waiting on" loop ending in timeout). |
| `/v1/captain/machines` | GET | gate | `captain:host:*` scan. |
| `/v1/captain/alerts` | GET | gate | **give-up alert list** - every service captain gave up on (`MAX_RESTARTS`) and that has not recovered yet; consumed by `captain services` (theMANUAL INTERVENTION REQUIRED block after the instance table) and the SDUI surfaces. Cleared when the service reaches `Active`. |
| `/v1/captain/catalog` · `POST /merge-catalog` · `POST /start-services` | GET/POST | gate | runtime catalog + local start (RCE boundary - catalog-resolved only). |
| `/v1/captain/instances` | POST | **M2M `sentin8:captain:instances:write`** (remote-spawn workload) or `sentin8:captain:admin` | **§11.4 remote spawn**: body `{service_types:[…]}`; the local start-services path restricted to the caller's own catalog + placement gates. A leader calling this on another machine places services there. |
| `/v1/captain/shutdown` | POST | gate (or UDS peer) | graceful leave of self + children. |
| `/v1/captain/autoscaler` · `/autoscaler/approve` | GET/POST | gate | pending queue decisions. |
| `/v1/admin/ui/{page}`, `/v1/admin/{resource}` | GET/POST | gate | SDUI overview + machines + pending actions. |
| UDS `{run_dir}/captain.sock` | same minus admin/autoscaler | `SO_PEERCRED` uid 0/owner | local control plane. |

Captain emits no Bus domain events; its publish surface is
`captain:changed` + structured tracing alerts.

## 5-10. Supervisor, upgrade, failure, concurrency, invariants, testing

Carried unchanged from the upstream design of record
(`services/captain/DESIGN.md` in the monorepo source of truth - RS §4.3):
8-step authorization gate, rolling-upgrade state machine, self-heal
backoff (`MAX_RESTARTS=3`), BindFailed termination, carried-`restarts`
rule, `{ip}:{port}` union-key identity, port reservations, never-scale pin
retune procedure (§8.1 there), and the pure-unit + Valkey-gated live test
layering.

### 5.10.2 Duplicate-instance minting - one live row per service

**The invariant**: at any instant, at most ONE registry row per
`(service_type, local_ip)` points at a process that is alive or being
started. Three races minted duplicate rows in a single fleet session
(all verified live 2026-10-17; every service carried doubles, both rows
`Active`, both processes serving - doubling the fleet's Valkey
connection budget and splitting consumer groups across unknowing
replicas):

```mermaid
flowchart TD
    subgraph R1["Race 1 - stale monitor list (upgrade path)"]
        TICK["monitor tick lists N rows<br/>(includes OLD upgrade row)"] --> ITER["iterates slowly<br/>(health probes, 77 rows)"]
        UPG["upgrade completes:<br/>SIGTERM old → HDEL old row"] --> ITER
        ITER --> SH["self-heal on the STALE row:<br/>mark_killed HSETs the field BACK<br/>spawn(same old port)"]
        SH --> DUP1["duplicate: NEW row + resurrected OLD-port row"]
    end
    subgraph R2["Race 2 - boot adoption gap (Starting rows)"]
        LR["last-resort/spawn_one_service<br/>row status = Starting"] --> OLDDEAD["old captain dies before<br/>its monitor tick promotes it"]
        OLDDEAD --> BOOT["new captain boots:<br/>reconcile adopts only Started|Active"]
        BOOT --> GAP["Starting row: not adopted,<br/>not killed, not cleaned"]
        GAP --> SPAWNLOOP["boot spawn loop: adopted-map lacks type<br/>spawns a SECOND instance"]
        SPAWNLOOP --> DUP2["duplicate: Starting orphan + fresh spawn"]
    end
    subgraph R3["Race 3 - row-less live process (give-up + last-resort)"]
        GIVE["give-up: mark_killed + DELETE row of pid A"] --> LIVEB["pid B of the SAME service<br/>is alive but its row was deleted earlier"]
        LIVEB --> LRR["last-resort: existing-row check sees NOTHING<br/>(the live process is row-less)"]
        LRR --> DUP3["duplicate: row-less live process + fresh spawn"]
    end
```

**The fix - five seams, one rule ("check the live process, not just the
row")**:

1. **Monitor self-heal re-validates the row before acting (kills R1).**
   The tick's `ServiceInstance` snapshot can be seconds stale by the
   time its turn arrives. Before `mark_killed`/`self_heal` on a
   `pid_alive == false` finding, the handler RE-READS the row from the
   registry (`get_instance`) and re-checks `pid_alive`; a row that no
   longer exists, or whose pid/status changed under the tick, is
   skipped - the next tick re-evaluates from fresh state. The same
   re-read guards the `Killed` (pid==0) branch.
2. **Boot reconcile adopts `Starting` rows too (kills R2).** The
   `status == "Started" || status == "Active"` filter in
   `reconcile_existing` admits `Starting` - a live-pid orphan in
   `Starting` is adopted exactly like an `Active` one (binary-identity
   check unchanged; a `Starting` row with a DEAD pid is
   crash-reconciled to `Killed` + deleted as today).
3. **Give-up and last-resort consult the PROCESS table (kills R3).**
   Give-up deletes the dead row but FIRST sweeps sibling rows of the
   same service whose pid is alive (a live sibling absorbs the alert's
   recovery duty - the alert stays, the service is not "down"); the
   last-resort respawner's "already running?" check adds a
   binary-identity process scan (`pid_on_port` sweep over the row-less
   live process's listener, or `/proc` comm match) when the registry
   shows no live row - a live process serving the type without a row
   is ADOPTED (row re-created) rather than duplicated.
4. **Self-heal yields to live siblings (kills R4).** Before the
   respawn (below `MAX_RESTARTS`), a dead row with a LIVE sibling row
   of the same service is DELETED, not respawned - the sibling serves
   the type, and two concurrently-dead rows would otherwise mint two
   fresh processes per heal cycle (a kill-looping service makes the
   pair perpetual). The live-sibling yield composes with the give-up
   sibling sweep (seam 3): both heal exits prefer the surviving
   sibling over any respawn.
5. **Boot re-key to the authority port (kills the port-25 trap).** The
   boot sweep's port correction used the process's LOWEST listener -
   for multi-listener services (example:gate: SMTP 25 < management 8103)
   that re-keyed the healthy row to the SMTP port, the health probe
   then hit `/v1/health` on a protocol port, failed, and the monitor
   killed the healthy process in a loop. The correction rule order:
   (a) catalog `fixed_port` the process holds → re-key to it (the
   declared health surface heals rows parked on protocol ports);
   (b) the recorded port the process holds → TRUST it; (c) neither →
   lowest-listener fallback (genuinely stale rows).
6. **Tick-top duplicate sweep (repairs, not only prevents).** The five
   seams above stop new minting; leaves from a botched upgrade still
   survived when the terminal phases raced (the 2026-10-29
   web@8017+8020 split-brain: the proxy round-robined a cert-holding
   and a cert-less instance and dash answered `200/000` alternately).
   The monitor tick now opens with `sweep_duplicate_instances`: group
   live rows by service type; when two or more live siblings exist AND
   no upgrade is in flight for the type, keep ONE (the `Active` row,
   then the newest `started_at`) and stop + delete the rest through the
   regular supervisor path (drain → SIGTERM → row delete). The sweep
   re-reads each loser row before acting (the stale-snapshot rule,
   seam 1) and skips entirely during shutdown. This repairs the live
   registry inside one tick (2 s) without operator intervention -
   `make status` doubles self-converge.

**Convergence (operator surface)**: existing doubles converge
automatically - the tick-top sweep (seam 6) stops the excess instance
inside one tick, after any in-flight upgrade's terminal phase lands. No
operator action, no migration code: the registry is runtime state. The
`sweep` log lines name the loser key it stopped for the audit trail.

**Seam 7 - `start` on a running instance is a refusal, and a bind
failure never unregisters a live holder.** `POST
/v1/captain/services/{key}` with `action: "start"` on an instance whose
row still points at a live pid spawned a SECOND process on the same
port. The duplicate died `Address already in use` inside
`STARTUP_FAIL_WINDOW_S`, and `reap_and_classify` then read its row by
pid - but the registry key is `{ip}:{port}`, so the duplicate's row IS
the healthy instance's row, and the classifier DELETED it. The healthy
process kept serving untracked while the captain forgot it, and a
singleton (acme) silently forked (observed live 2026-12-29 while
re-deploying the TLS resolver fix). Two guards, both at the point of
decision:

1. `service_action` "start" refuses 409 when `pid_alive(inst.pid)` and
   names `restart` / `stop` instead of spawning a duplicate.
2. `reap_and_classify` consults the port's CURRENT holder
   (`pid_on_port`) before touching a row. A different live pid on the
   port means the row belongs to that holder: it is re-seated on the
   live pid (Active, alert cleared) and the collision is logged.
3. The same invariant is the singleton's: `default_catalog` pins acme
   `singleton: true`, and the placement gate refuses a second instance
   of a singleton on any machine (`placement_admits`).

| Invariant | Statement |
|---|---|
| DUP-7 | `start` on an instance whose pid is alive is a 409; the verbs are `restart` or `stop` |
| DUP-8 | `reap_and_classify` retires a row only when the dead child IS the port's current holder; a live holder keeps (and adopts) its row |
| DUP-9 | `reap_and_classify` adopts a live holder ONLY when that process's binary is the row's expected service binary (`expected_binary_for` + `is_expected_binary`); a foreign holder is a collision, logged and left to the terminal `BindFailed` path - never aliased onto a healthy process of another service (PORTRESERVE-1/BINDSEAT-1: a lost NX handed four real8 upgrades the same port and the alias then let four rows claim the live floorplan pid) |
| DUP-10 | `scaler::reserve_free_port` decodes the `SET ... NX EX` reply as `Option<String>` (`Some("OK")` won, `None` lost); typing the reply as the unit type makes nil decode as success and the reservation never blocks |

### 5.10.2b Self-heal must probe the PORT, not just the row

**The defect** (verified live 2026-10-17, the 25-second kill-respawn
loop): after a `stop & start` that leaves live ORPHAN processes
(row-less - their boot spawn died at `bind` against the port held by a
surviving process, so no row was written), the monitor enters a
non-converging cycle on every affected service:

```mermaid
flowchart TD
    ROW["registry row: pid P_old, Active<br/>(P_old is DEAD - stale)"] --> PROBE["probe P_old's port:<br/>live orphan serves it but its<br/>resolver's cert cache is cold<br/>→ 'error sending request'"]
    PROBE -->|"3 failures"| KILL["kill_signal(P_old) -<br/>a NO-OP: the pid is dead"]
    KILL --> HEAL["self_heal: row pid==0 →<br/>blind spawn on the same port"]
    HEAL --> CHILD["fresh child binds the port →<br/>DIES: held by the live orphan"]
    CHILD --> ROW2["no row written<br/>(child died at bind)"]
    ROW2 --> PROBE
```

The cycle period is the failure window (3 ticks) plus the respawn
backoff cap (~25 s with defaults) and NEVER converges: the kill branch
acts on a stale snapshot's pid without re-verifying liveness, and
`self_heal`'s same-key respawn checks SIBLING ROWS but never checks
whether a live process already holds the target port (seam 3 of
guards only the give-up/last-resort paths).

**The fix - two seams, one rule ("the port is the truth; the row is a
cache")**:

1. **Kill-branch liveness re-verification.** Immediately before
   `kill_signal(pid, 9)`, RE-READ the row (`get_instance`) and re-check
   `procfs::pid_alive`. A row that vanished, or whose pid changed or
   died under the probe window, is left to the dead-row/self-heal path -
   the monitor NEVER signals a pid it has not just re-verified as alive.
   Phantom kills of recycled pids (a fresh child can inherit the dead
   row's pid number) become impossible by construction.
2. **Self-heal port-occupancy check (adopt-or-abstain).** Before the
   same-key respawn, scan the process table for a live listener on the
   row's port (`find_rowless_live_service`, the same binary-identity
   rule the last-resort respawner already uses). A live holder of the
   expected binary is ADOPTED - the row is re-created at its port with
   its pid, status `Active`, alert cleared - and NO child is spawned. A
   live holder of a DIFFERENT binary is the foreign-holder case: the
   row is left `Killed` with an ERROR (operator intervention; spawning
   would loop against the holder exactly like `BindFailed`). Only a
   genuinely free port takes the spawn.

**Convergence**: with both seams, the first heal cycle after any
stop/start resolves the split-brain - the orphan is adopted, its row
points at the live pid, the next probe succeeds, and the loop never
restarts. The adoption composes with the boot reconcile (5.10.2 seam 2)
and the last-resort respawner (5.10.3): all three now share the same
adopt-first rule.

### 5.10.3 Crash-loop give-up: alert + last-resort respawn

When self-heal exhausts `MAX_RESTARTS` (3), the give-up is a FIRST-CLASS
operator event AND a self-recovery contract - never a permanent park:

1. **Alert (unchanged)**: `store:: record_alert` upserts
   `captain:alerts` → the hash field `{service_type}`; the SSE
   startup-stream emits a first-class `alert` event; the CLI surfaces it.
2. **Give-up terminal state (unchanged)**: the dead instance row is
   DELETED (port freed) - the monitor's `pid == 0` path never sees it
   again, so the last-resort respawner (below) is the ONLY mechanism
   that re-attempts.
3. **Last-resort respawner**: a background ticker wakes
   every `last_resort_respawn_s` seconds (default 300, `0` disables -
   restoring the manual-intervention-parked semantics when explicitly
   requested) and, for EVERY alerted service with no live instance row,
   re-spawns ONE instance through the SAME seam every operator start
   uses (`handlers::spawn_one_service`: placement gate → port pick →
   spawn → register → `captain:changed`). The respawn is paced - one
   attempt per interval, errors logged and absorbed (retried at the next
   interval), never hot-looped. The alert STAYS RAISED throughout: it is
   cleared by the regular monitor path only when the respawned instance
   reaches `Active` - a give-up that self-heals never silently hides its
   crash-loop history.

```mermaid
flowchart TD
    HE[self-heal: restarts >= MAX_RESTARTS] --> REC[record_alert<br/>captain:alerts hash]
    HE --> DEL[delete_instance - port freed]
    REC --> LRR[last-resort respawner tick<br/>every last_resort_respawn_s]
    DEL --> LRR2["service parked - no instance row"]
    LRR --> CH{"live non-terminal<br/>instance for type?"}
    LRR2 --> CH
    CH -- yes --> SKIP["skip (alert stays raised until Active)"]
    CH -- no --> SPAWN[spawn_one_service<br/>placement gate → port → spawn → register]
    SPAWN -- ok --> WAIT[monitor probes → Active]
    WAIT -- Active --> CLR[clear_alert - recovery visible]
    SPAWN -- err --> LOG[log + absorb - retry next interval]
```

**Shared spawn seam.** `spawn_one_service` is the ONE local spawn body:
placement gate, fixed-port/auto-assign, spawn + `register_child`
(reaper), registry row (`Starting`, `restarts: 0`), `captain:changed`
publish. Its call sites: the operator `POST /start-services` API (a
placement refusal maps to structured 409; spawn/upsert errors to 500;
skip conditions to silent skips in the response summary) and the
last-resort respawner (captain-internal, errors absorbed). The boot
spawn (`server.rs`) keeps its own body - it additionally holds port
adoption, tier gating, and the semaphore, which are boot-only concerns.

**Invariant (new)**: an alerted service is never left with neither a
live instance nor a pending re-attempt (while the respawner is enabled) -
give-up means "slow, capped-pacing recovery", not "parked forever".

### 5.10.4 TLS warm-up grace on probe failures

A freshly-spawned service binds its listener FIRST but accepts TLS
handshakes only once its on-demand server cert has landed from acme.
Under a fleet-wide cold start / upgrade retry storm, acme's mint path
can stay saturated LONGER than the raw probe-failure kill threshold, and
killing on warm-up mass-murders just-started installs (observed: every
freshly-spawned service killed at 3 probes while `timed out waiting for
in-progress cert fetch` saturated acme; each respawn re-entered the
storm until give-up).

- **Config**: `cert_grace_s` (env `SENTIN8_CAPTAIN_CERT_GRACE_S`, default
  120, `0` disables) - measured from the instance's `started_at`.
- **Classification** (`monitor::probe_error_signature`, pure seam): the
  warm-up shapes are (a) `WarmRejected` - the listener answered the TCP
  connect but the TLS layer refused until the cert lands (error text
  carries `AccessDenied` / certificate / handshake) - and (b)
  `NeverConnected` - nothing answered at all yet (connect refusal /
  timeout on a transport error, no HTTP layer reached). A **non-2xx
  status is an HTTP-layer answer** and is NEVER masked (`NonTls`) - a
  broken-but-listening service counts toward the kill exactly as before.
- **Grace behavior**: within the window, a warm-up-classified failure
  RESETS the consecutive-failure counter instead of counting toward the
  kill (the failure is logged at debug with the error string, so the
  grace remains auditable). Past the window, failures count normally -
  a permanent TLS misconfig is killed exactly like the old behavior.
- **Scope note**: the grace applies ONLY to live processes (the failure
  branch runs after the pid-alive check) - a dead pid always self-heals.

```mermaid
sequenceDiagram
    autonumber
    participant MON as monitor tick
    participant SVC as fresh service
    participant AC as sentin8:acme
    SVC->>SVC: bind listener (process alive)
    SVC->>AC: on-demand cert fetch (queued behind storm)
    loop every monitor_tick_s
        MON->>SVC: probe /v1/health
        SVC--)MON: TLS AccessDenied / connect refused (no cert yet)
        alt within cert_grace_s AND warm-up signature
            MON->>MON: consecutive_failures = 0 (debug log)
        else stale process / non-2xx
            MON->>MON: failures count → kill → self-heal
        end
    end
    AC-->>SVC: cert lands
    MON->>SVC: probe 2xx → Active
```

### 5.10.5 Registry freshness keep-alive (the consumers' 30s gate)

Every consumer of the `captain:svc:*` registry drops an instance whose
`last_health_check` is `>= 30s` old: `sentin8-proxy`'s `backend_registry`
(`HEALTH_FRESHNESS_S`, 30) and the SDK's service discovery (same constant).
That gate is a consumer invariant, not a captain one - so the producer has to
keep the registry inside it.

The monitor sweep is SEQUENTIAL, and a single unresponsive probe costs
`HEALTH_TIMEOUT_MS` (15000) x its retry-once - up to 30s. One bad instance
therefore aged every other row past the gate: the proxy saw **zero** Active
instances for the service and refused every connection (`no Active instances
for service - closing connection`). Measured live 2026-12-29: tick span ~34s
against the 30s gate, with the worst case sustained while one service waited
on its own on-demand TLS leaf - the cert fetch rides the same proxy, so the
outage sustained itself (a fresh tenant's `chain8-node` leaf could never mint).

- **Fix (producer side)**: a `health_heartbeat_s` task (env
  `SENTIN8_CAPTAIN_HEALTH_HEARTBEAT_S`, default 5, well inside 30) re-stamps
  the rows the monitor has ALREADY confirmed healthy in the current state.
  The sweep keeps its own cadence and still owns every status change; the
  heartbeat only keeps the freshness anchor from aging while a sweep runs.
- **Scope**: only `Active`, live-pid, already-stamped rows are candidates
  (`monitor::heartbeat_eligible`, pure seam). `Starting`, `Stopped`, `Killed`,
  `BindFailed` and a drained `Inactive` keep their own stamp and age out of
  the consumers' view exactly as before - a keep-alive must never keep a
  non-serving row in the load balancer.
- **Never resurrects**: `store::refresh_last_health_check` re-reads the row
  before writing and returns without writing when the row vanished or its
  status is no longer `Active` (a stop / upgrade / give-up under the caller).
- **Silent write**: the stamp rides `upsert_metrics` (no `captain:changed`
  publish) for the same reason the per-tick metrics write does - a publish
  per instance per heartbeat is the ~20 msg/s fanout the registry design
  rejects.
- **Tests**: `tests/integration.rs::heartbeat_candidates_are_confirmed_active_rows_only`
  pins the candidate seam; `tests/live.rs::freshness_heartbeat_stamps_active_rows_only`
  and `..::freshness_heartbeat_never_revives_a_removed_row` exercise the pass
  against a real registry; the defaults test pins the interval inside the
  freshness gate.

```mermaid
sequenceDiagram
    autonumber
    participant HB as freshness heartbeat (5s)
    participant REG as captain:svc:* (Valkey)
    participant PX as sentin8:proxy backend_registry
    participant MON as monitor sweep (sequential)
    MON->>REG: probe A -> 15s timeout -> 15s retry (one bad instance)
    HB->>REG: re-stamp every confirmed Active row (fresh < 30s)
    PX->>REG: read backend lists
    Note over PX: rows stay fresh -> 0 "no Active instances" gaps
    MON->>REG: sweep finishes, stamp + metrics as before
```

---

---

## 11. The fleet plane - multi-host placement & provisioning (FLEET)

### 11.1 Scope & problem

The autoscaler decision loop (leader lock, sustained saturation, cooldowns,
one-machine-per-window, LIFO scale-in, manual queue) is complete and
correct in `provision.rs`. What was missing to make multi-host real:

- **G1** `SENTIN8_CAPTAIN_MAX_MACHINES` defaulted to 1 - the headroom
  gate never passed.
- **G2** the backend defaulted to `noop` (dry-run).
- **G3** no OpenTofu modules existed - `tofu apply` bailed on an empty dir.
- **G4** bootstrap enrollment was machine-local: acme (pinned to the base
  machine) could not verify a first-boot claim minted on machine B.
- **G5** no remote spawn: placement keys parsed but never enforced; a
  leader could not put service X on machine Y.
- **G6** the tofu bootstrap vars carried only `valkey_url` +
  `catalog_paths` - DSNs, master keys, domain never reached the new
  machine.
- **G7** `/proc/stat` is not namespaced - every docker backend container
  reported host-level telemetry, so all siblings "saturated" together.
- **G8** deprovision destroyed the machine without a graceful leave.
- **G9** no operator-facing dev flow to drive the whole path.

### 11.2 Fleet enrollment (closes G4)

The enrollment record stays exactly as it is - generated locally, sealed
0600, TTL re-stamped (never rotated). The **fix is publication**, not a
new trust root:

1. On every monitor tick, captain publishes its current `(secret, ts)` to
   `captain:enrollment:{local_ip}` with a 120s TTL - the same freshness
   window as `captain:host:{ip}`, so a dead machine's record expires with
   its host sample.
2. Acme's `current_enrollment_claim()` verification order becomes:
   **(a)** the local sealed file (unchanged - machine-local first-boot
   mints keep working with zero Valkey dependency), then **(b)** on miss,
   a fleet scan over `captain:enrollment:*` - any live record whose
   secret matches the caller's claim admits the mint.
3. The freshness anchor stays the record's `generated_at` (captain
   re-stamps fleet-published records with the same TTL rotation), and the
   mint stays scoped: `m2m-*` client certs only, warn-logged.

Trust model: the enrollment secret's threat boundary was "processes on
this machine" (captain's env distribution). Fleet publication widens the
*verification* reach, not the *distribution* reach - the secret still
exists only in captain processes' env + sealed records on machines that
run one. A captain on any machine can publish; only machines the operator
provisioned (via the tofu module, which installs the sentin8 package) run
one. The compromise cost is unchanged: a holder can mint `m2m-*` certs for
names the DCR scope gate already bounds.

### 11.3 Placement (closes G5, enforcement half)

One pure module, four call sites. `placement.rs`:

- `placement_admits(entry, local_ip, local_instances) -> Result<(), Reason>`
  - a catalog entry admits spawning on this machine iff:
  - `pin:{ip}`: `ip == local_ip`, else `Err(PinMismatch)`;
  - `anti:{svc}`: no instance of `svc` runs on this machine, else
    `Err(AntiViolation)`;
  - no `singleton` violation: `entry.singleton` is true and an instance
    of this type is Active anywhere in the fleet (checked by the caller
    over the registry) → `Err(SingletonViolation)`;
  - unconstrained → `Ok(())`.
- Malformed keys stay fail-safe unconstrained (existing parse contract).

Call sites (all four, no exceptions):
1. **Boot spawn** (`start_and_register_all`) - a local pin mismatch skips
   the spawn (another machine owns it); `anti`/singleton violations warn +
   skip. This is how machine B boots its correct subset without a
   per-machine `SENTIN8_SERVICES` list.
2. **`POST /start-services`** - placement gate before the spawn; a
   violation returns 409 with the reason.
3. **Scaler scale-up** - the existing placement skip now consults the
   real gate (pin mismatch on this machine = never scale here).
4. **Remote spawn (§11.4)** - the leader filters candidate machines by
   the same gate before choosing one.

Catalog placement values (platform, this change):
`sentin8:acme → singleton` (one CA for the fleet - the cert plane must
never fork), `sentin8:proxy → pin:edge` + `singleton` (fixed :443 ingress;
an operator-pinned edge machine), `sentin8:captain → singleton` (one per
machine is the machine lock's job, the catalog entry mirrors it).
`singleton` is a new boolean `ServiceCatalogEntry` field - parsed from
catalog JSON, defaulted false; `pin:edge` is a special pin value resolved
at spawn time via `SENTIN8_CAPTAIN_EDGE_IP` (unset = the machine is not
the edge; the operator sets it on the edge host only, like any other
placement).

**Single-machine self-election .** When `SENTIN8_CAPTAIN_EDGE_IP`
is unset AND the fleet observed in the registry is one machine or empty,
`pin:edge` admits on that machine - the sole machine self-elects as the
edge (the single-machine dev fleet has no other honest choice; refusing
would make the :443 ingress unspawnable everywhere). With a multi-machine
fleet the unset refusal stands: the operator must pin the edge, fail-safe
- never a wrong-machine :443. The election re-decides every spawn (it is
not sticky): a second machine registering flips unset-edge spawns to the
refusal, and the proxy keeps running where it self-elected until
drained/upgraded.', 'old_collapse': False

### 11.4 Remote spawn (closes G5, spawn half)

```mermaid
sequenceDiagram
    autonumber
    participant L as Leader captain<br/>(autoscaler)
    participant S as Leader-side selection
    participant T as Target captain (machine Y)
    participant R as Valkey registry

    L->>S: scale decision for service X<br/>(saturation, at MAX_INSTANCES locally)
    S->>R: list machines + Active instances
    S->>S: filter: placement_admits(X, m) per machine<br/>+ capacity + least-loaded
    S->>T: POST /v1/captain/instances<br/>Bearer M2M sentin8:captain:instances:write<br/>body {service_types:[X]}
    alt placement/capacity deny
        T-->>S: 409 {reason}
        S->>S: try next machine / record alert
    else accepted
        T->>T: start-services path<br/>(own catalog + own ports + own env)
        T->>R: upsert instance {ip_Y}:{port}
        T-->>S: 200 {started_services:[X], keys:[…]}
    end
    R-->>P: captain:changed → proxy round-robins the new instance
```

Contracts:

- **Body carries service_types only.** The target resolves binary,
  ports, env, DSNs from its own catalog + operator env - identical to
  the local `start-services` RCE boundary; the wire adds no
  machine-controlled parameters.
- **Auth**: the `captain-remote` M2M workload (DCR-declared in this
  repo's registration, `--section=m2m_grants`), cert-bound, scope
  `sentin8:captain:instances:write`. The endpoint ALSO accepts the
  operator path (`sentin8:captain:admin` bearer) so the CLI can place
  services by hand. Shield step-5 evaluates `EvalTarget::new(
  "sentin8:captain:instances:write")` for the M2M path; the
  scope-mirror policy set gains the matching permit row.
- **No leader-tries-leader deadlock**: the leader calls the endpoint on
  OTHER machines only; its own machine's placement happens through the
  normal local path.
- **Failure isolation**: a refused/timeout spawn is a structured alert -
  the leader never crash-loops on a bad machine (it just retried next
  tick under the existing cooldown rules).

### 11.5 Tofu module kit (closes G3, G6, G8)

`tofu/` in this repo, one directory per backend - the operator sets
`SENTIN8_CAPTAIN_TOFU_DIR` to the shipped module (or their own):

```
tofu/
├── docker/          # dev/test backend (first-class)
│   ├── main.tf      # kreuzwerker/docker, macvlan network (own LAN IP),
│   │                # sentin8 image (built from packaging deb),
│   │                # entrypoint: install deb → captain bootstrap,
│   │                # SENTIN8_CAPTAIN_TELEMETRY=cgroup
│   └── variables.tf # backend, action, trigger_ip, busy_service,
│                    # target_ip, valkey_url, catalog_paths,
│                    # sentin8_env_file, edge_ip
├── cloud/           # AWS reference (EC2 instance + user-data bring-up)
├── hypervisor/      # Proxmox VE reference (clone template + cloud-init)
└── README.md        # the module contract (outputs new_ip, env delivery)
```

The var set grows by two:

- `sentin8_env_file` - a file var whose content is the operator's
  machine-scoped env (DSNs, master keys, domain, PG OAuth config).
  Provider-native secret handling (`sensitive = true`); never logged by
  tofu or captain; the module materializes it as the machine's
  `/etc/sentin8/sentin8.env` (the packaging layout's env file -
  `sentin8-captain.service` already sources it).
- `edge_ip` - set by the operator ONLY when provisioning the edge
  machine, so the proxy placement pin (`pin:edge`) resolves there.

**Deprovision = graceful leave (G8)**: before `tofu destroy`, the
provisioner calls the target captain's `/v1/captain/shutdown` (best-effort,
10s timeout) - services stop, registry rows delete, the machine leaves the
fleet cleanly - then destroys the resource. A machine that cannot be
reached is destroyed anyway (its rows age out via host-sample TTL + the
existing cleanup paths).

### 11.6 Telemetry mode (closes G7)

`SENTIN8_CAPTAIN_TELEMETRY=procfs|cgroup` (default `procfs`).
`cgroup` reads `cpu.stat`/`memory.current` from
`/sys/fs/cgroup` (the container's own cgroup namespace) - the docker
module sets it in the entrypoint. Saturation signals then reflect the
container, not the host; sibling containers no longer saturate in
lockstep. The `procfs` default keeps bare-metal/cloud behavior unchanged.

### 11.7 Defaults & operator flow (closes G1, G2, G9)

`.env.example` gains the active fleet defaults:

```
SENTIN8_CAPTAIN_PROVISION_PROFILE=auto
SENTIN8_CAPTAIN_PROVISION_BACKEND=docker
SENTIN8_CAPTAIN_MAX_MACHINES=3
SENTIN8_CAPTAIN_MIN_MACHINES=1
```

and the group Makefile ships `make fleet-up` (compose infra + base fleet +
`SENTIN8_SERVICES` boot-spawn filter - see §3's catalog note: the filter
gates only the boot spawn, the catalog itself stays complete) -
the standard dev entry into a
multi-machine run. Saturation stays the honest signal: the
`PROVISION_*_CAP` thresholds are already reachable (every service sits at
`MAX_INSTANCES=1`, so the in-machine-exhaustion gate passes trivially);
nothing in the never-scale pin set changes - the retune procedure
(upstream §8.1) governs those and this design does not touch them.

### 11.8 Failure modes & recovery (fleet plane)

```mermaid
flowchart TD
    SAT[saturation ≥60s on machine A] --> EXH{local scale exhausted?}
    EXH -->|no| LOCAL[in-machine scaler path - unchanged]
    EXH -->|yes| LEADER{leader lock held?}
    LEADER -->|no| SKIP[another captain decides - no-op]
    LEADER -->|yes| COOL{cooldown ok? fleet < max?}
    COOL -->|no| ALERT[warn - at cap / in cooldown]
    COOL -->|yes| TOFU[tofu apply → new machine]
    TOFU -->|apply error| FAILOUT[Failed outcome - alert,<br/>cooldown starts, next tick retries]
    TOFU -->|new_ip| WAIT[new captain boots against Valkey]
    WAIT -->|registers| FLEET[host sample + enrollment<br/>records appear; proxy picks up]
    WAIT -->|never appears| TTL[host/enrollment TTLs expire -<br/>machine invisible, scale-in skips it]
    IDLE[idle ≥600s, fleet > min] --> LEAVE[graceful shutdown call] --> DEST[destroy + LREM from order]
    LEAVE -->|unreachable| DEST
    RSPAWN[remote spawn 409/timeout] --> NEXT[alert + next-candidate /<br/>next-tick retry under cooldown]
```

### 11.9 Invariants (fleet plane)

1. One captain per machine; one autoscaler leader per fleet (lock TTL 30).
2. At most one machine provisioned per cooldown window; scale-out and
   scale-in share the cooldown family (flap guard); LIFO scale-in never
   retires the base machine.
3. Placement is enforced at every spawn site - there is no spawn path
   that bypasses `placement_admits` (boot, start-services, scaler,
   remote spawn all call it).
4. `sentin8:acme` and `sentin8:proxy` are fleet singletons; their spawn
   refuses (409/skip) anywhere a live twin exists.
5. The enrollment secret is never rotated mid-fleet (re-stamp only); the
   fleet key is a *read model* of the sealed local record - the file
   remains authoritative for the machine that owns it.
6. Remote spawn body carries service types only; no binary path, port,
   env, or command crosses the wire.
7. Deprovision is graceful-leave-first (best-effort) - destroy always
   proceeds; a machine's records age out by TTL even if it cannot be
   reached.

### 11.10 Testing strategy (fleet plane)

- **Pure unit**: `placement_admits` matrix (pin match/mismatch, anti
  violation, singleton violation, malformed → unconstrained, `pin:edge`
  resolution); selection ranking (least-loaded + admits); deprovision
  candidate picking; enrollment-record JSON shape; cgroup telemetry parse
  (fixture strings).
- **Valkey-gated live**: enrollment publish/expiry; remote-spawn auth
  (401/403/200 paths against a real M2M token); leader selection
  filtering with a fake fleet registry.
- **Deliberately NOT tested here**: real `tofu apply` against a cloud
  (docker-macvlan covered by the E2E story), operator env file
  materialization (module-owned).
### 11.11 The core appliance profile (COREAP - dev/test split-plane)

The fleet plane's second dev shape: the platform core runs as ONE docker
container ("the appliance") on the dev host, while verticals (and any core
service under active debugging) run as host processes. Two captains, one
shared Valkey - the appliance's captain supervises the 17 core services,
the host's captain supervises everything else. Vertical development gets a
stable, never-touched core with zero workflow change.

```mermaid
graph TD
    subgraph HOST["dev host - one loopback namespace"]
        CLI["sentin8-cli"]
        HC["host captain<br/>LOCAL_IP = host LAN IP<br/>verticals + handed-off core services"]
        subgraph APP["appliance container (make core-up)"]
            PG["postgres :5432"]
            VK["valkey :6379"]
            CC["core captain<br/>LOCAL_IP = 127.0.0.1<br/>17 core services + proxy :443"]
        end
    end
    CLI -->|"per-key routing:<br/>key ip == appliance -> TCP 127.0.0.1:18000<br/>else -> local UDS"| CC
    CLI -->|"UDS {run_dir}/captain.sock"| HC
    CC -->|"registry rows key=127.0.0.1:800x"| VK
    HC -->|"registry rows key=LAN:80xx"| VK
    HC -->|"https://*.local.sentin8.dev -> 127.0.0.1:443"| CC
    CC -->|"proxy dials LAN:80xx (bridge NAT)"| HC
```

- **Loopback truth model**: the proxy dials `{local_ip}:{local_port}` from
  registry rows, and `SENTIN8_CAPTAIN_LOCAL_IP` is operator-set identity,
  not detected truth. The appliance runs with `LOCAL_IP=127.0.0.1`, so its
  services register and dial on loopback; the container's published ports
  are exactly the four entry points (`443`, `5432`, `6379`, captain API on
  `18000`). The service port range is NEVER published - which is also what
  keeps host ports free for handed-off services.
- **Bridge netns (the verified model - group DESIGN §3.3)**: postgres and
  valkey are sibling containers on the appliance's bridge network; the
  machine container dials them by compose service name, and the infra
  TLS leaves carry those names as SANs (`--infra-sans`, acme
  `--ensure-infra-tls`). A shared-netns variant was rejected in live
  E2E: a `network_mode: service:core` join binds at infra start, so
  every machine-container restart strands the listeners in the old
  netns - fatal for a restartable supervisor container.
- **Same binaries, no image build**: the container bind-mounts the group's
  `sentin8-*/target/{profile}` trees and `{state_dir}/secrets`; its binary prefix
  points at the mounted paths. `upgrade-instance` works verbatim against
  appliance keys - the operator rebuilds on the host and the mounted
  binary path is fresh.
- **Hand-off** (the dev loop for debugging a core service):
  `captain stop-instance 127.0.0.1:{port}` (CLI routes to the appliance
  captain) then `captain place {host-lan-ip} sentin8:{svc}` (already
  implemented, §11.4) - the host captain spawns it, the registry row
  flips, the in-container proxy round-robins to the host LAN address on
  the next request. Reverse: stop on the host, place back on the
  appliance. Placement singletons compose: a stopped instance is not
  Active, so the start is admitted.
- **Locality guard (the correctness rule that makes this safe)**:
  per-instance actions in `service_action` operate on PROCESS ids - a
  non-local key would signal an unrelated pid in the caller's namespace.
  Captain refuses any per-instance action whose instance `local_ip` is
  not its own `SENTIN8_CAPTAIN_LOCAL_IP` (409, naming the owning
  captain's address). The CLI is the router: it picks the transport per
  KEY ip (`appliance ip -> appliance captain URL`, otherwise local UDS),
  so a well-formed CLI call always lands on the owning captain and the
  guard never fires in practice - it exists for direct API misuse.
- **Fleet invariants preserved**: the appliance's `127.0.0.1` and the
  host's LAN IP are DISTINCT machine identities in the shared registry -
  the leader lock, singleton gates, host-sample TTLs, and port
  reservations all key correctly. The single-machine `pin:edge`
  self-election does NOT trigger: the fleet observed is two machines and
  the appliance sets `SENTIN8_CAPTAIN_EDGE_IP=127.0.0.1` explicitly.
- **Deliberate non-goals**: vertical containers (verticals run on the
  host); macvlan (loopback is the whole point); building a packaged image
  from the deb (bind mounts keep dev iteration zero-cost).

**Operator surface** (the platform group Makefile):

```
make core-up      # build missing binaries, infra-tls, compose up the appliance,
                  # wait for health, print the fleet
make core-down    # graceful captain stop inside the container, compose down -v
make core-logs    # follow the appliance captain log
make start        # REFUSES while the appliance is up (double-boot guard)
```

`make stop`/`make status`/`make enroll` are fleet-wide (UDS + TCP to the
appliance where relevant) and unchanged in meaning.
---

**Architecture & Design:** sentin8:captain and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

