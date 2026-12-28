---
sidebar_position: 1
---

# Sentin8 - the platform

Sentin8 is a **post-quantum, zero-static-secret platform for regulated
multi-vertical software**. Verticals are independent compositions on
top of the same platform - each composes the platform services,
one identity plane, and one security model for its own domain
(guarded money movement, hospitality, trading, communication, and
more). The platform itself is vertical-agnostic: new verticals are
added by independent teams without platform changes.

## What the platform provides

- **The platform services** - identity, certificates, ingress, events,
  data, storage, messaging (including self-hosted SMS over operator-owned
  modems), secrets, signing keys, signature ceremonies, metrics, execution
  (WASM + workflows + scheduling), AI (capabilities and the in-fleet model
  runtime), control plane (including the tenant environment command
  center), app store, BFF, web hosting.
- **Starters** - `sentin8-cli` (bootstrap, enrollment) and
  `Sentin8:Captain` (process supervision, rolling upgrades).
- **SDKs** - the workspace facade (`sentin8::*`, pinned git
  tags) and the Flutter package (bootstrap, BFF client, shell, theme).
- **Verticals** - open-ended; several live today (a few named below),
  each with its own services, apps, SDK, and website at `{vertical}.dev`.

## The architecture in one picture

```mermaid
graph TD
    CLIENT[Client / Browser] --> PROXY[Sentin8:Proxy - single ingress]
    PROXY --> BFF[Sentin8:BFF - token guardian]
    BFF -->|user tokens /proxy/*| SVC[Platform + vertical services]
    SVC -->|verify + Shield authorize| AUTH[Sentin8:Auth]
    SVC -->|local outbox → relay| BUS[Sentin8:Bus]
    BUS -->|SSE consumer groups| TRIGGERS[Func / Flow / Cron / consumers]
    SVC -->|RLS-scoped queries| PG[(PostgreSQL 18 - cert identity, FORCE RLS)]
    SVC -->|secret references| SECRETS[Sentin8:Secrets]
    SVC -->|protocol signing requests| KEYS[Sentin8:Keys]
    SVC -->|signature ceremonies| SIGN[Sentin8:Sign]
    SVC -->|delivery| POST[Sentin8:Post - SMS via Sentin8:SMS]
    BFF -->|operator chat, plan, approval| CMD[Sentin8:Command]
    CMD -->|owner preflight and evidence| SVC
    SVC -->|AI turns| AI[Sentin8:AI - policy plane]
    AI -->|in-fleet inference| INFER[Sentin8:Infer - model runtime]
```

Every request runs the **8-step authorization pipeline** (extract
bearer → verify → resolve tenant → feature gate → Shield authorize →
set RLS context → execute → audit). There is no per-service token
check: authorization is decided live by Shield against roles resolved
from the identity plane - a demoted administrator loses access on the
*next request*.

## Verticals

Verticals are open-ended: any team can compose one from the platform
without touching platform code (zero compile-time knowledge, runtime
enrollment). A few that exist today:

| Vertical | Domain | Website |
|---|---|---|
| Bank8 | Banking, payments, open banking (FDX) | [bank8.dev](https://bank8.dev) |
| OpenFin8 | Open finance - consent-first open banking adapters | [openfin8.dev](https://openfin8.dev) |
| Hotel8 | Hospitality - PMS, POS, distribution, loyalty | [hotel8.dev](https://hotel8.dev) |
| Exchange8 | Capital markets - ME, OMS, SOR, clearing | [exchange8.dev](https://exchange8.dev) |
| Trade8 | Trading - desk, router, risk, feeds | [trade8.dev](https://trade8.dev) |
| Serv8 | Service management - the governance core for agents and operators | [serv.sentin8.dev](https://serv.sentin8.dev) |
| Simul8 | External platform simulators - the outside world as enrolled services | [simul.sentin8.dev](https://simul.sentin8.dev) |
| Bill8 | Billing & payments for platforms | [bill8.dev](https://bill8.dev) |
| Email8 | Email - MTA, store, access, webmail | [email8.dev](https://email8.dev) |
| Wallet8 | Digital wallet - OID4VCI issuance, OID4VP presentation | [wallet8.dev](https://wallet8.dev) |
| Health8 | Health (in design) | - |
| Chain8 | Stablecoin settlement chain - asset-generic, per-asset reserves | [chain8.dev](https://chain8.dev) |

## Where to go next

- **[Security](/docs/security)** - the five pillars, in depth.
- **[Services](/docs/services/auth)** - every platform service, its use
  cases, and its API surface.
- **[Developers](/docs/developers)** - the single-repo dev story:
  clone one repo, `cargo build`, done.
- **[Server-Driven UI](/docs/developers/sdui)** - how admin UIs are
  rendered with zero compile-time coupling.
- **[Samples](/docs/samples)** - code against the platform from cURL,
  a command line, and the Flutter SDK.