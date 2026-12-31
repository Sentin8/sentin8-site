---
sidebar_position: 1
title: "Sentin8:Command - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-command/edit/main/PRODUCT.md
---
# Sentin8:Command - Tenant Environment Command Center

The operator command center for tenant environment configuration: one
client-independent surface (the CLI first, Dash and BFF clients through the
same APIs) that turns intent into a reviewed, approved, applied, and
verified environment change. A change is a target-bound conversation, an
immutable plan carrying the exact digest an operator approved, an apply
run that executes server-generated steps under the caller's live authority,
and owner evidence from the services that applied each step.

## Use cases

- **Build an environment** - a tenant administrator describes the
  organization and first environment, enables the capabilities and roles
  it needs, and gets a reviewed plan before anything is created.
- **Change a live environment with evidence** - the operator compares
  desired and actual configuration, sees who gains or loses access, and
  approves a plan whose digest cannot be transferred to another target or
  another version.
- **Invoke one registered operation** - a business operator executes an
  enrolled `human_invocable` operation under its own authorization,
  approval, and audit rules, without receiving broader administrative
  access.
- **Resume an interrupted change** - a run that stopped mid-way reconciles
  each unknown step through the owner's authenticated read-back API and
  never repeats completed work blindly.
- **Reuse configuration** - an export (secrets and owner-specific setting
  values stripped) promotes to another environment through a fresh draft
  and a new review.
- **AI-assisted drafting, never as authority** - multi-turn chat may ask
  Sentin8:AI for an untrusted structured proposal; Command validates and
  persists the accepted draft, and the command center works with AI off.

## API surface

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/health` · `/v1/readiness` | GET | none - liveness and readiness |
| `/v1/environment-operations` | GET | Shield `operation:read` - target-bound catalog |
| `/v1/environment-operations/{operation_id}/execute` | POST | Shield `operation:run` |
| `/v1/environment-chats` · `/v1/environment-chats/{id}` | POST · GET | Shield `chat:write` / `chat:read` |
| `/v1/environment-chats/{id}/draft` | PUT | Shield `chat:write` - compare-and-set revision |
| `/v1/environment-chats/{id}/turns` | POST | Shield `chat:write` - untrusted AI proposal committed under CAS |
| `/v1/environment-chats/{id}/export` | GET | Shield `chat:read` - redacted configuration plus digest |
| `/v1/environment-promotions` | POST | Shield `chat:write` - fresh draft in the target env |
| `/v1/environment-builds` | POST | Shield `plan:write` - org then env lifecycle plan |
| `/v1/environment-change-plans` · `/v1/environment-change-plans/{id}` | POST · GET | Shield `plan:write` / `plan:read` |
| `/v1/environment-change-plans/{id}/decisions` | POST | Shield `plan:approve` - append-only decision on the exact digest |
| `/v1/environment-change-runs` · `/v1/environment-change-runs/{id}` | POST · GET | Shield `run:write` / `run:read` |
| `/v1/environment-change-runs/{id}/steps/{position}/execute` | POST | Shield `run:write` - one server-generated step |
| `/v1/environment-change-runs/{id}/steps/{position}/resume` | POST | Shield `run:write` - reconcile through owner read-back |
| `/v1/environment-change-runs/{id}/verify` | POST | Shield `run:read` - verify completed steps |
| `/v1/environment-change-runs/{id}/cancel` | POST | Shield `run:write` |
| `/v1/admin/ui/{page}` | GET | SDUI command-center page and the typed form adapters |

## Guarantees

- An approval binds to the target environment and the exact plan digest;
  it is never copied to another target or another version.
- Nothing is mutated by a draft, a proposal, or an approval - only a
  claimed execute step changes an owner service, under the caller's own
  live authority.
- A plan with a check the owner cannot enforce is blocked, never shipped
  as advisory text.
- An unverified restriction is never reported as active.
- Every state-changing action leaves an attributable audit row written in
  the same transaction, forwarded to the platform audit log with retry.
- A partial change stays visible; resume reconciles through the owner's
  read-back API and never deletes live resources to undo a failure.

## Full documentation

- [README.md](/docs/reference/command/overview) - architecture and high-level design.
- [DESIGN.md](design) - the Detailed Design Document.
- [BUSINESS.md](business) - the Business Requirements Document.
- [SECURITY.md](security) - the platform security model.

