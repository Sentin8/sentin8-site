---
title: "Sentin8:Proxy - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-proxy/edit/main/DESIGN.md
---
# Sentin8:Proxy - Detailed Design Document

## 1. Scope & Context

Sentin8:Proxy is the platform's **single ingress**: an L4 SNI router on
port 443 with an optional L7 TLS-bridging path. Internal (private) traffic
pipes raw TLS bytes to the backend (byte-piping - the backend terminates
PQ-TLS in-process); external traffic is bridged (TLS terminated at the
edge, HTTP parsed, WAF/rate-limit evaluated, tenant headers injected,
forwarded). The proxy holds no domain state - routing data comes from
sys's lifecycle tables (deduced from orgs/envs/app instances) and the
Valkey instance registry.

- **Owns**: nothing persistent - no tables, no outbox, no Bus producer.
  Runtime state is the backend registry (from `captain:svc:*`), the
  domain resolver caches, the in-memory rate limiter, L7 metrics, and
  the optional plain-HTTP `:80` listener that exists solely to hand
  `/.well-known/acme-challenge/*` requests to acme (everything else a
  fixed 404 -, acme DESIGN §4.3).
- **Does NOT own**: tenant data (read-only `sys.*` caches), TLS
  certificates (resolved per-SNI via `sentin8-tls`; a self-signed 24h
  bootstrap cert breaks the first-boot chicken-and-egg), and
  authorization of the data plane (transport only - Shield gates only
  the management API).
- **Startup dependency on Sentin8:Sys (domain-truth plane, one-way)**:
  the ingress arms FULLY only once Sys is Active - the boot tier order
  starts sys (15) before proxy (20) so the two sys-backed resolve paths
  are live before the ingress takes traffic: (1) the resolver seed /
  30s-poll reload reads `sys.vertical_services` (the one declared
  SELECT - table rows come from `vertical enroll`, so the seeding is
  fail-open and never blocks liveness, but a fresh bootstrap boots
  tenant-blind until seeded), and (2) tenant-SNI resolve misses call
  Sys's owner API `GET /v1/resolve/hostname` (M2M `sentin8-proxy-tls`)
  - a per-miss call, sanctioned as the cold-start/cache-miss edge
  (AGENTS rule 3), never a per-request hot-path dependency. Platform-
  plane SNIs (`{label}.ops.sys.{domain}`) resolve statically regardless.

```mermaid
graph TD
    subgraph EDGE["Public ingress :443"]
        ACC["accept loop<br/>traffic split by source IP"]
    end
    subgraph HTTP80["Public ingress :80 (optional, SENTIN8_PROXY_HTTP_PORT)"]
        H80["acme-challenge listener<br/>/.well-known/acme-challenge/* → acme<br/>everything else → fixed 404"]
    end
    subgraph PROXY["sentin8:proxy"]
        SNI["peek_sni (TcpStream::peek ≤ 4096)"]
        L4["handle_l4_passthrough<br/>raw TCP pipe (never decrypts)"]
        L7["handle_l7_connection<br/>TLS terminate → HTTP parse → policy →<br/>header inject → forward"]
        WAF["PolicyEngine<br/>WAF (sqli/xss/traversal) · rate limit · header cap"]
        RES["DomainResolver<br/>(sys lifecycle tables + MemBus reload)"]
        BE["ServiceBackendRegistry<br/>round-robin + suspect skip"]
        MGMT["mgmt API (HTTP :10000)"]
        BOOTC["bootstrap cert (24h, rcgen)"]
    end
    CLIENTS["Clients (internal + external)"]
    CHILDREN["Services (in-process PQ-TLS)"]
    BACKENDS[("Valkey captain:svc:*")]
    MEMBUS["MemBus sys-domain (invalidation)"]
    CLIENTS -- ":443 (TLS)" --> ACC
    CLIENTS -- ":80 (plain HTTP)" --> H80
    H80 -- "forward challenge GET" --> CHILDREN
    ACC -- "internal (loopback/private)" --> L4
    ACC -- "external" --> L7
    L4 & L7 -- "resolve hostname" --> RES["DomainResolver"]
    L4 & L7 -- "pick Active instance" --> BE
    L4 -- "raw bytes" --> CHILDREN
    L7 -- "bridge/offload forward" --> CHILDREN
    BE -- "captain:changed pub/sub + 30s poll" --> BACKREG[("Valkey")]
    RES -- "reload on domain:changed" --> MEMBUS
    MGMT -- "Shield proxy:*:read" --> ADM["Admins"]
```

Trust boundary: the edge strips every client-supplied
`X-Sentin8-*` headers before injecting the resolved context - clients
can never spoof tenant identity. The L4 path never decrypts anything.

## 2. Runtime Architecture

| Module | Role |
|---|---|
| `server.rs` | Dual-mode accept loop (`tokio::select!` + shutdown signal), mgmt router, L7 state build, `connect_with_failover`, connection counter flush. |
| `sni.rs` | Non-destructive `TcpStream::peek` of the ClientHello (record `0x16`, handshake `0x01`, ext `0x0000`). |
| `domain_resolver.rs` | Hostname → `DomainMapping`: platform plane static, app instances via the Sys owner API, fleet-domain tenant shape gated by `is_fleet_hostname` (invariant 8); MemBus subscription + 30s safety poll; seed 10×3s. |
| `backend_registry.rs` | Per-service instance lists from `captain:svc:*` (only `status == Active` + `last_health_check < 30s`); `captain:changed` pub/sub + debounce + 30s poll; round-robin with suspect skip (TTL 30s). |
| `tls_proxy.rs` | L7 bridging: SNI peek + ownership gate before TLS (invariant 9), HTTP parse (64KB header cap), Host/SNI agreement, ACME challenge bypass, policy, header injection, upstream forward, response pipe; `L7ConnectionGauge` in-flight counter (drain signal, §5). |
| `tls_acceptor.rs` | Edge TLS acceptor (Graviola PQ provider, platform cert resolver, no client auth). |
| `header_injector.rs` | Strip client `X-Sentin8-*` (11 headers) → inject `env-id`, `app-id`, `service`, `hostname`, `correlation-id`, `caller-service: proxy`. |
| `policy_engine.rs` | WAF (SQLi/XSS/path-traversal), per-IP token-bucket rate limit, header-count cap. |
| `upstream_tls.rs` | Backend connect: `Offload` (plain TCP) / `Bridge` (rustls + optional mTLS + native root store incl. Acme Root CA). |
| `upstream_idle_pool.rs` | Per-`(backend_addr, sni)` idle-connection pool for L7 upstreams : warmed TLS/TCP sessions reused across requests; stale pooled connections fail transport once and the request **retries once on a fresh connection** - a handoff-warm pool, not a per-request handshake. |
| `bootstrap_cert.rs` | Self-signed 24h leaf for `proxy.ops.sys.{domain}` (SAN = local IP) until Acme is healthy. |
| `l7_metrics.rs` / `mapping_cache.rs` / `pipe.rs` / `traffic_split.rs` | Counters + flush; always-empty mapping stats; bidirectional copy; internal/external decision. |

```mermaid
graph TD
    subgraph EDGE["Edge"]
        ACC2["accept loop (per-connection spawn)"]
    end
    subgraph L4LAYER["L4 passthrough"]
        SNIP["peek_sni"]
        RESV["DomainResolver.resolve"]
        PICK["backends.pick → failover"]
        PIPEx["raw pipe (no TLS, no timeout)"]
    end
    subgraph L7LAYER["L7 bridge"]
        TLS["ProxyTlsAcceptor (cert resolver)"]
        HTTP["read/parse HTTP (64KB header cap)"]
        ACME["acme challenge bypass"]
        POL["PolicyEngine (WAF · rate · headers)"]
        INJ["header injector (strip 11 · inject 5)"]
        POOL["upstream_idle_pool<br/>per-host warm conns"]
        UP["upstream_tls.connect (offload/bridge)<br/>cold miss only + stale-retry"]
    end
    subgraph CTRL["Management"]
        MGMT2["mgmt axum (Shield-gated)"]
        METS["metrics flush 10s ×2"]
    end
    ACC2 --> L4LAYER & L7LAYER
    ACC2 --> MGMT
```

**External (L7) request lifecycle:**

```mermaid
sequenceDiagram
    autonumber
    participant C as External client
    participant P as L7 bridge
    participant T as TLS acceptor
    participant PE as PolicyEngine
    participant HJ as header injector
    participant U as Upstream (offload)
    participant B as Backend service

    C->>P: TCP connect :443 (TLS ClientHello)
    P->>P: peek SNI (non-destructive)
    P->>P: resolve_for_routing(sni)
    alt no mapping (foreign / unknown SNI)
        P-->>C: close + info log peer (handshake error metric)
    else mapped
        P->>T: accept + resolve cert by SNI
        alt handshake fails
            P-->>C: close + info log peer (handshake error metric)
        end
    end
    C->>P: HTTP request
    P->>P: parse (400 on bad, missing Host)
    P->>P: Host must match SNI (else 421)
    alt /.well-known/acme-challenge/*
        P->>B: forward raw (no policy, no headers)
    else normal request
        P->>P: mapping = the SNI-approved mapping
        P->>PE: evaluate (WAF/rate/headers)
        alt blocked
            P-->>C: 429 / 403 / 431
        else allow
            P->>HJ: strip client X-Sentin8-* → inject resolved context
            P->>B: connect (offload plain / bridge TLS+mTLS)
            alt connect fail
                P->>P: mark suspect → try alternate → else 502
            else ok
                B-->>P: response (16KB chunks, status parsed)
                P-->>C: response + metrics
            end
        end
    end
```

The upstream-connect step is pool-first :

```mermaid
sequenceDiagram
    autonumber
    participant P as L7 bridge
    participant POOL as upstream_idle_pool
    participant B as Backend service

    P->>POOL: take(backend_addr, sni)
    alt pooled connection available
        POOL-->>P: warm conn (no TCP/TLS setup)
        P->>B: write request
        alt transport error (stale pooled conn)
            P->>POOL: discard + connect() fresh<br/>(count = retry, sampled)
            P->>B: retry once → else 502
        end
    else pool empty
        P->>B: upstream_tls.connect (fresh conn + PQ handshake)
    end
    B-->>P: response piped to client
    P->>POOL: put(conn) (single-use cycle: no pipelining)
    Note over P,B: idle timeout evicts, respawned backend → stale → retry-once covers
```

## 3. Data Model

The proxy owns no tables; its working state is caches:

| Cache | Source | Contents |
|---|---|---|
| `DomainResolver` (apps/known_services/subdomain_map, `RwLock`) | `sys.vertical_services` (declared SELECT); platform-plane handled statically | reload on `sentin8:sys:domain:changed` + 30s poll. Tenant hostnames are **deduced** - the former `sentin8_domains` table is retired. |
| `ServiceBackendRegistry` | `captain:svc:*` hashes | addr per `{ip}:{port}` for Active + fresh instances; suspect marks with TTL 30s. |
| `MappingCache` | resolver | always empty (stats surface for the mgmt API only). |
| Rate limiter | in-memory | per-IP token bucket (`rate_limit_rps`, default 100). |

**Platform-plane SNIs resolve statically - no domain-model read (
parity, story D7-PXY).** A `{label}.ops.sys.{domain}` hostname resolves
in-process from well-known constants: `SYSTEM_ORG_ID` / `SYSTEM_ENV_ID`
(sentin8-config) + the `SENTIN8_TLS_PLATFORM_LABELS` label→service map
(captain-propagated from the runtime registry). No orgs/envs caches, no
sys network call, no SQL: the single-machine dev boot has no sys-domain
runtime dependency for ROUTING the platform plane, and an RLS-blind
cross-schema SELECT (the retired `organizations`/`environments`/`
app_instances` reads) is deleted rather than worked around. Tenant SNIs
(`{service}.{env}.{org}.{domain}`) still walk the Sys owner API
(`GET /v1/resolve/hostname`, M2M `sentin8:sys:instances:read` via the
existing `sentin8-proxy-tls` workload) on cache miss - the sanctioned
D7 owner-API path, same as every service's embedded sentin8-tls resolver.

The static path covers only labels the map or the CLOSED core-platform
table answers (`sentin8_config::core_platform_service_for_label`, the
shared leaf table - one source of truth with `sentin8-tls`, no local
copy). A label outside both is not fabricated into an identity: the SNI
falls through to the owner-API deduction below, which is how a vertical
enrolled after the proxy started is routable with no proxy restart. The
map is a cache; the owner API is the truth.

```mermaid
stateDiagram-v2
    direction LR
    state BACKEND_INSTANCE {
        [*] --> Candidate: Active + fresh health
        PICKED --> SUSPECT: connect failure (TTL 30s)
        SUSPECT --> PICKABLE: TTL expiry
        SUSPECT --> PICKED: all instances suspect (fallback)
    }
```

Cert lifecycle: bootstrap (self-signed 24h, SAN = local IP) → hot-swapped
Acme cert once Acme is healthy.

**Sanctioned cross-schema read.** The ONE remaining `sys.*` read is
DECLARED in `registration.rs` `cross_schema_grants`:
`vertical_services` (SELECT) - it feeds the subdomain map read by
`sentin8_config::load_subdomain_map` on domain-event reload + the 30s
poll, and by the tls crate's `resolve_service_name_in_tx` on the
first-label lookup. The retired `organizations`/`environments`/
`app_instances` SELECTs are DELETED (D7-PXY): tenant hostnames resolve
via Sys's owner API (`GET /v1/resolve/hostname`), never a direct SQL
grant.

## 4. API Surface

Management plane only (plain HTTP on `mgmt_port`, Shield-gated);
the data plane is a raw TCP accept loop with no routes.

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/health` | GET | none (status, version, build, mapping stats, service counts, `active_connections` L7 gauge - drain signal). |
| `/v1/prox/backends` | GET | Shield `sentin8:proxy:backends:read`. |
| `/v1/prox/mappings` | GET | Shield `sentin8:proxy:mappings:read`. |
| `/v1/admin/policy-sets|relations|attributes…` | mixed | shared Shield admin surface. |
| `/openapi.json` | GET | shell (`openapi_url` declared; spec closure → null - the proxy carries no utoipa spec). |

Event/metric flow (transport-level only - the proxy produces no domain
events):

```mermaid
flowchart LR
    CONN["conn counter flush 10s"] -->|"PUBLISH stat:metrics:tls<br/>proxy.traffic.external→sentin8-proxy.count"| STAT[("Valkey")]
    L7F["L7 metrics flush 10s<br/>status_{code} · latency_ms · handshake_errors · policy_blocks"] --> STAT
    MEM["MemBus subscribe sys-domain<br/>sentin8:sys:domain:changed"] --> RES["DomainResolver full reload"]
```

## 5. Cross-Cutting Concerns

- **Authentication**: only the mgmt API is authenticated (bearer +
  Shield); the data plane is transport. TLS identity of backends is
  machine identity; tenant identity rides the injected headers, which
  the backend re-verifies (bearer verification is each service's job).
- **Tenant resolution**: SNI/Host → `DomainResolver` (deduction rules
  over the sys caches; `web`/`bff` fallbacks; subdomain map from
  `sys.vertical_services`). Unresolvable → L4 close / L7 421.
- **Anti-spoofing**: every `X-Sentin8-*` header name stripped from the
  client before injection (test-pinned); correlation id propagated or
  minted (`proxy-{uuid}`).
- **Rate limiting / bot protection**: token bucket per source IP
  (default off), WAF detections (SQLi/XSS/path traversal, default off),
  hard header-count cap (431 at >100 headers).
- **Idempotency**: N/A (transport); backend failover is suspect-marked
  and retried within the request.
- **TLS posture**: PQ-exclusive (X25519MLKEM768 / ML-DSA-65, Graviola
  provider installed before any outbound call); the L4 path never
  decrypts; bridge mode presents mTLS to bridge-mode backends when
  configured.
- **Graceful drain**: `shutdown_signal("proxy")` on the accept loop;
  mgmt API shuts down with its own signal; in-flight pipes complete
  naturally. The L7 bridge counts in-flight connections
  (`L7ConnectionGauge` - RAII guard per accepted connection, decremented
  on every exit path) and exposes the count as `active_connections` in
  the mgmt `/v1/health` payload - captain's rolling-upgrade
  drain polls this gauge (captain README §7): the drain ends when the gauge hits 0
  or the 30s cap hits. L4 passthrough connections are opaque TLS pipes
  and carry no gauge.
- **Listener bind privilege**: the process runs as the
  unprivileged `sentin8` user yet holds `:443` and the optional `:80`
  challenge listener. The capability is granted to the fleet unit, not
  to this binary: `sentin8-captain.service` carries
  `CapabilityBoundingSet`/`AmbientCapabilities=CAP_NET_BIND_SERVICE`, and
  the ambient set is preserved across the whole spawn chain
  (`sentin8-cli` → captain → this process), because the ambient set
  survives `execve` of unprivileged binaries. A `setcap` xattr on the
  binary is deliberately NOT the mechanism - it is inert under the
  unit's `NoNewPrivileges=yes` and does not survive `dpkg` upgrades or
  cargo rebuilds. A dev/source host instead lowers
  `net.ipv4.ip_unprivileged_port_start` to the lowest ingress port it
  will bind (`80` when the challenge listener is enabled, otherwise
  `443`); a host still at the kernel default (`1024`) fails
  `TcpListener::bind` with `EACCES`.
  Packaging side: `sentin8-packaging/DESIGN.md` §4.1.
  The port value itself stays fixed (invariant 1): consumers derive
  scheme-default URLs, so a moved listener port breaks issuer/discovery
  agreement rather than extending reach.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    L4A[L4: SNI missing / parse fail] --> CLOSE[close + warn]
    L4B[cache miss + resolver miss] --> CLOSE[close]
    L4C[no Active instances / all fail] --> CLOSE2[close + warn]
    L7A[TLS handshake fail] --> MET[handshake error metric] --> CLOSE
    L7B[bad HTTP / missing Host] --> B400[400]
    L7C[no mapping] --> M421[421 MISDIRECTED_REQUEST]
    L7D[policy block] --> PBLOCK[429 rate · 403 WAF · 431 headers]
    L7E[no Active instances] --> E502[502]
    L7F[upstream connect fail] --> SUS[mark_suspect → try alternate] -->|still failing| E502
    REG[backend pubsub down] --> POLL[safety-poll-only 30s]
    DRES[MemBus down] --> POLL30[30s safety poll; seed retry 10×3s]
    SUSX[suspect entries expire 30s] --> BACK[instance rejoins rotation]
```

- **Failover**: `connect_with_failover` marks suspects on failure and
  tries remaining instances; when every instance is suspect it falls
  back to plain round-robin rather than failing.
- **Resolver degradation**: MemBus loss degrades to the 30s poll -
  routing continues (stale mappings) instead of failing closed.
- **Bootstrap certificates**: Acme outage at first boot is bridged by the
  self-signed 24h leaf (management-plane reachability for enrollment);
  swapped to the real cert when available.
- **ACME challenges bypass everything** (no policy, no header injection)
  so the CA can complete validation even when other surfaces are
  degraded.

## 7. Concurrency & Performance Model

```mermaid
graph LR
    ACC["accept loop (tokio::select! + shutdown)"] --> L4S["per-connection spawn<br/>L4: peek → resolve → pipe"]
    ACC --> L7S["per-connection spawn<br/>L7: TLS + HTTP + policy"]
    T1["backend_registry::spawn<br/>(captain:changed pubsub + debounce 1s + 30s poll)"]
    T2["domain_resolver::spawn_sync<br/>(MemBus reader + 30s poll)"]
    T3["conn flush 10s"]
    T4["L7 metrics flush 10s"]
    T5["mgmt axum serve (graceful)"]
    R[("Valkey")]
    M[("MemBus")]
    T1 --> R
    T3["sys-domain subscription"] --> M
    L4S["pipe (raw bidirectional, no timeout)"] --> BACKEND
    L7S --> UP["upstream_tls connect"]
```

- Per-connection tasks; the hot path is `peek` + cache hit + `pick` +
  byte copy (L4) or terminate-parse-inject-forward (L7) - no queuing
  infrastructure, backpressure is inherent to TCP.
- **Upstream connection pooling **: L7 upstreams are served
  from a per-`(backend_addr, sni_hostname)` idle pool before a fresh
  `upstream_tls::connect` - a warm pooled session removes the ~40 ms
  PQ-handshake (X25519MLKEM768 + ML-DSA-65) from every proxied request
  (the L4 path never pays it - it never terminates). One pooled
  connection serves ONE request per take (the L7 pipe closes the
  upstream after the response, connection-per-request HTTP/1.0-style);
  the pool refills as fresh connects complete. A stale pooled send
  (backend respawned) fails once and the request retries on a fresh
  connection - identical stale-conn semantics to the captain probe
  retry, so respawns cannot surface as repeated 502s.
- L4 pipe is timeout-free by design (SSE/WebSocket safe).
- Metrics are drained (snapshot) every 10s to `stat:metrics:tls`;
  connection counters flush on the same cadence.
- Boot: resolver seed retries (10×3s) before routing starts; backend
  registry refreshes on `captain:changed` (debounced 1s, min 100ms).

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

1. **Single ingress**: backends never bind public ports; port 443 is the
   only data-plane entry; SNI is the routing key. The port is a protocol
   constant, not an operator knob - every consumer derives scheme-default
   URLs from the hostname alone, so moving the listener breaks
   issuer/discovery agreement instead of extending reach (§5,
   `sentin8-packaging/DESIGN.md` §4.1).
2. **Client-supplied `X-Sentin8-*` headers are always stripped** before
   any injection (anti-spoofing boundary - test-pinned for the 3 core
   cases).
3. Only `Active` + health-fresh (<30s) instances receive traffic; the L4
   path never decrypts (backend terminates in-process).
4. **PQ-exclusive TLS**; the bootstrap cert is a deliberate, time-boxed
   (24h) bridge for management-plane reachability only.
5. ACME challenge passthrough bypasses policy and header injection by
   contract (CA requirement).
6. Metrics carry counts/statuses/latency only - never payload bytes.
7. The data plane performs no authorization (transport, not policy);
   Shield gates the management API only.
8. Fail-closed tenant resolution - an unresolvable hostname is rejected,
   never defaulted to a system mapping. **And one domain per fleet
   (invariant 8): the tenant-shape path rejects a hostname outside the
   configured `SENTIN8_DOMAIN` root (or a built-in local form) before any
   suffix split.** `is_fleet_hostname` runs immediately after the static
   platform branch, so the `{service}.{env}.{org_domain}` fallback can no
   longer absorb an arbitrary suffix and a stale SNI from an earlier
   campaign is refused. The rule matches acme (which signs only the
   configured root) and `sentin8-tls` (whose resolver is suffix-exact). A
   custom org domain stays routable through the Sys owner API, whose
   answer carries the service and is used directly rather than re-split.
9. **Only a fleet hostname mints at the edge.** The L7 handler
   peeks the SNI before terminating TLS and refuses a name that does not
   resolve to a mapping - no handshake, no cert resolution, no Acme round
   trip - logging the peer address at `info`. The session's mapping is
   fixed by that SNI: a `Host` header that does not match it is refused
   with 421, so policy evaluation and header injection never see a host
   the gate did not approve. `sentin8-tls` enforces the same ownership on
   the on-demand mint at every backend (tls README §5). Owner-API misses
   are negatively cached (30s, bounded map) so a client-controlled SNI
   stream cannot amplify into Sys.
10. `internal_port` is config-only today (no second listener bound);
   internal traffic is detected by source IP on the single listener.
11. No `unsafe` code; SNI peek is non-destructive (`TcpStream::peek`).
12. **An installed app instance owns its address ahead of a service
    label.** Resolution order on the live SNI path is: platform plane
    (static) → a cached app-instance row → the Sys owner API → the
    `{label}.{env}.{org_domain}` tenant shape. A hostname the owner API
    reports with an `app_id` is served by its instance (`sentin8:web`, or
    `sentin8:bff` for the `bff.` form); only a hostname that carries no
    instance falls through to label→service deduction. Without this
    ordering an app whose slug collides with a platform service label
    (`app`, `auth`, `bff`, `web`, `sys` ...) was routed to THAT SERVICE:
    `app.demo.<org>` resolved to `sentin8:app` and the app's own page
    404'd, while the same app under a non-colliding slug worked. The
    collision is invisible to the local rules - the first label of a tenant
    hostname is *either* a service label *or* an app slug, and only the
    owner API can tell them apart - which is why the owner API, not the
    label table, decides the claim. The resolved row is cached per
    INSTANCE, keyed by the app's own (SPA) hostname and carrying the
    `bff.` hostname; neither form is ever cached under the `bff.` key,
    because the exact-key branch labels every hit `sentin8:web` and this
    map has no TTL - a `bff.`-keyed entry would route every API call of
    that app to the SPA permanently.

## 9. Testing Strategy

```mermaid
graph TD
    U["Unit (34 inline)<br/>HTTP parse/build/status · ACME match ·<br/>WAF+rate decisions · traffic split · header strip/inject · bootstrap cert"]
    L["Live / e2e<br/>routing through the real fleet (lifecycle + UI suites)"]
    U --> L
```

- Inline tests pin HTTP parsing, WAF detections, source-IP
  classification, header stripping/injection, and bootstrap-cert
  generation.
- **Gaps (no tests today)**: `sni.rs` parsing, `backend_registry`,
  `domain_resolver` deduction rules, the accept loop, and L7 end-to-end
  bridging - all exercised only via the live fleet.
- **Deliberately NOT tested here**: TLS crypto (platform suite), backend
  service behavior (owner suites).

## 10. Open Questions

- WAF and rate limiting defaulting off is the deliberate v1 posture (design §9
  table); cluster-wide defaults close it.
- The internal second listener is designed as a future enhancement (design
  §4.0: `:8443` guaranteed-L4; source-IP detection is the stated acceptable
  alternative); keep config-only.
- The pure in-process components (SNI record parsing, registry pick/failover
  with an injected Valkey double, resolver deduction) gain `#[cfg(test)]`
  suites; the accept loop's end-to-end behavior belongs to lifecycle e2e.
- The SNI ownership gate (invariant 9) resolves every external SNI before
  the handshake, and a custom org domain can only be confirmed by the Sys
  owner API, so a scanner spraying UNIQUE foreign names costs one owner-API
  call per name (the same shape the L4 path already had). A miss is now
  negatively cached for 30s (bounded map), which absorbs repeats; a
  per-source rate limit in front of the resolver is deferred.

---

**Architecture & Design:** sentin8:proxy and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

