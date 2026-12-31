---
title: "Sentin8:Command - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-command/edit/main/DESIGN.md
---
# Sentin8:Command - Tenant Environment Command Center - Detailed Design Document

> Target state. Commands, registrations, and APIs described here are the shipped
> contracts. [Business requirements](business) define the operator outcomes.

## 1. Scope & Context

```mermaid
graph TD
    Operator["Tenant operator or reviewer"] -->|"Device sign-in and user session"| CLI["Sentin8:CLI"]
    Operator -->|"Browser session"| Dash["Sentin8:Dash"]
    Dash -->|"Session cookie and BFF client"| BFF["Sentin8:BFF"]
    BFF -->|"Proxy authenticated command-center APIs"| Command["Sentin8:Command"]
    CLI -->|"User session and typed command-center APIs"| Command
    Command -->|"Tenant lifecycle and registry reads"| Sys["Sentin8:Sys"]
    Command -->|"Permission and role configuration"| Auth["Sentin8:Auth"]
    Command -->|"Owner preflight, mutation and evidence"| Owner["Registered owner API"]
    Command -->|"Optional sanitized structured draft inference"| AI["Sentin8:AI"]
    Owner -->|"Owner-managed workflows and enforced decisions"| Flow["Sentin8:Flow"]
    Owner -->|"Local outbox and Bus producer contract"| Bus["Sentin8:Bus"]
    Bus -->|"Authenticated event consumption and ACK outside request path"| Sys
```

Sentin8:Command configures tenant environments, not fleets. The CLI is its first client, and Dash can use the same versioned APIs through Sentin8:BFF. Command owns conversations, accepted drafts, blueprint validation, plans, approval records, apply runs, and recovery state. Sys owns tenant lifecycle, service state, and runtime registry records. Auth and vertical services remain the authorities for access and domain resources. AI is an optional inference dependency: Command sends sanitized, redacted context and validates structured output, but AI stores no command-center state and grants no authority. Command does not become an owner API proxy or hold a user's bearer outside the request that needs it. BFF transports browser requests with server-held credentials and owns no command-center state.

### Existing evidence and gaps

| Area | Existing contract | Missing for the command center |
|---|---|---|
| CLI routing | [`commands.rs`](https://github.com/Sentin8/sentin8-cli/blob/main/src/commands.rs) reads command metadata from the platform database and resolves service aliases by suffix. [`main.rs`](https://github.com/Sentin8/sentin8-cli/blob/main/src/main.rs) exposes `do` and `call`. | Authenticated discovery and fully qualified operation routing for all writes. |
| Runtime registry | [Enrollment metadata](https://github.com/Sentin8/sentin8-cli/blob/main/src/vertical_registry.rs) describes CLI commands and service actions. [Sys routes](https://github.com/Sentin8/sentin8-sys/blob/main/src/server.rs) expose service discovery and a scope catalog. | Versioned capability metadata, tenant-aware operation visibility, and owner planning contracts. |
| Tenant lifecycle | [Sys handlers](https://github.com/Sentin8/sentin8-sys/blob/main/src/handlers.rs) create orgs and environments synchronously, enable services, and configure branding. Create operations return conflicts on duplicate slugs. | Owner-issued proof of creation for a particular request; conflict alone is not replay evidence. |
| Access | [Auth administration](https://github.com/Sentin8/sentin8-auth/blob/main/src/admin.rs) manages roles, groups, and memberships. [Policy APIs](https://github.com/Sentin8/sentin8-auth/blob/main/src/policy_docs.rs) support policy-set tests. | Effective-access and live owner verification contracts; a policy test alone does not verify an operation's feature gates or resource checks. |
| Automation and approvals | [Flow manual decisions](https://github.com/Sentin8/sentin8-flow/blob/main/src/steps_generic.rs) wait for an external decision. [AI tool approvals](https://github.com/Sentin8/sentin8-ai/blob/main/src/conversation.rs) dispatch the approved call under approver authority. | Owner-enforced business separation of duties and separate plan-level change approval. Neither an AI approval nor a Flow wait substitutes for either. |

## 2. Runtime Architecture

```mermaid
graph TD
    subgraph Clients["Client surfaces"]
        Command["CLI or browser interaction"]
        Runner["Client transport for typed owner requests"]
        Command -->|"Approved plan ID and a live user session"| Runner
    end
    subgraph Platform["Platform authority"]
        Catalog["Sys registry read API"]
        Compiler["Command schema validator, diff and dependency planner"]
        Journal["Command plans, decisions and apply journal"]
        Draft["Command conversation and accepted draft"]
        Identity["Auth and Shield"]
        Inference["Optional AI structured inference"]
    end
    subgraph Services["Owner authority"]
        Owner["Owner preflight, mutation, evidence and verification"]
    end
    Command -->|"Authenticated target and draft revision"| Draft
    Draft -->|"Sanitized context and structured-output request"| Inference
    Command -->|"Explicit blueprint and owner preflight evidence"| Compiler
    Compiler -->|"Catalog revisions and target capability snapshot"| Catalog
    Runner -->|"Authenticated owner reads and preflight"| Owner
    Compiler -->|"Canonical plan and bound preconditions"| Journal
    Runner -->|"Claim steps and read immutable approval"| Journal
    Runner -->|"Bound attempt, expected revision and idempotency key"| Owner
    Owner -->|"Verify the user and evaluate the live owner policy"| Identity
```

The compiler resolves explicit deployment, organization, environment, and `vertical:service` before forming the plan. A new environment uses a reserved target identity bound to its parent and normalized slug; dependent steps only accept the ID proven by that plan's create operation. A production target is marked by trusted deployment policy, not by a slug convention or blueprint flag. Clients transport typed steps from a frozen plan; they cannot change the plan or attest to its outcome. Apply never calls a model. The normal owner mutation endpoints retain their gates. Browser calls in the diagrams follow the same contracts through BFF, without direct backend calls from Dash.

## 3. Data Model

```mermaid
erDiagram
    TARGET_SCOPE ||--o{ CHANGE_PLAN : scopes
    CHANGE_PLAN ||--o{ PLAN_DECISION : records
    CHANGE_PLAN ||--o{ APPLY_RUN : authorizes
    APPLY_RUN ||--|{ APPLY_STEP : orders
    APPLY_STEP ||--o{ OWNER_EVIDENCE : proves
```

| Record | Contents and ownership |
|---|---|
| Blueprint | Versioned desired configuration: target binding, managed resource keys, typed settings, role/group bindings, operation conditions and workflow rules. Only secret references. Portable export uses symbolic references rather than permission assignments to implicitly copied users. |
| Registry declaration | Canonical owner and operation ID, service/API revision, OpenAPI `operationId`, target scope, request schema, and owner-declared lifecycle and exposure rules. Stored through existing registration ownership. |
| Plan and decisions | Command stores the canonical digest, explicit target, actor, owner and policy revisions, dependencies, affected access, expiry, and append-only approval decisions. No bearer tokens, model transcripts, or secret values. |
| Run, steps and evidence | Command stores the step state, bounded claim and attempt identity, idempotency key, owner receipt, verification outcome, and audit correlation. Owners store their own idempotency and evidence records with the owner mutation. |
| Command tables | Command owns `command.conversations`, `command.messages`, `command.drafts`, `command.plans`, `command.plan_decisions`, `command.runs`, `command.run_steps`, and `command.evidence`. Every environment-scoped table has `env_id`, explicit filters, RLS, and FORCE RLS. Conversations and drafts are holder-scoped. Messages inherit their parent conversation visibility. Plans are visible to their owner, environment administrators, or a principal with `sentin8:command:plan:approve`; plan inserts remain owner-bound. Runs and steps are visible to the run actor or environment administrators, and decisions require the approving actor plus the approval scope. Evidence inherits run visibility. Audit and outbox rows are environment-scoped service journals. |
| Audit and outbox journals | `command.audit_journal` and `command.outbox` mirror the canonical SDK DDL (`sentin8_audit::audit_journal_sql("command")`, `sentin8_outbox::outbox_table_sql("command")`). Handlers write the journal through `sentin8::audit::journal_insert` on the request transaction, so the local row commits atomically with the change; the shell's boot-step-8c pusher drains `audit_journal` to Sys `POST /v1/audit` (`command-audit` M2M workload, `sentin8:sys:audit:write`) and boot-step-8b relay drains `outbox` to Bus `POST /v1/produce` (`sentin8:command` workload, `sentin8:bus:produce`, NOTIFY channel `command_outbox_changed`). Neither table carries the generic `command_<table>_env` policy: the journal uses `audit_journal_dml` and the outbox uses `outbox_select`/`outbox_insert`/`outbox_update`, all gated on `sentin8_context_initialized() AND env_id = sentin8_current_env_id()`. |

Keep environment records keyed by the exact `env_id` with explicit filters, transaction-local tenant context, and forced RLS. Every handler starts a transaction and awaits `sentin8_set_tenant_context(env_id, holding_subject, token_type, scopes, is_platform_admin, false, is_env_admin, acting_user_id)` before its first Command query. The service role does not bypass RLS. Pre-creation org or deployment records are distinct, explicitly scoped records with their own Shield checks and isolation policies, never system-environment fallbacks. Binding a new environment ID to a plan does not expand read access to the journal or expose unrelated targets. Use the platform persistence interfaces and capped pools; no shared owner-table reads.

The CLI validates the typed envelope before resolving or calling any owner. The schema version and kind are exact; target components and symbolic role or constraint keys use lowercase slugs, service keys use `vertical:service`, and operation keys use `vertical:service:resource:action`. Reject unknown envelope fields and duplicate entries in named maps and role operation lists. Owner-defined settings remain structured data: an owner must validate their contents and reject unsupported values before planning. Structural acceptance is not an authority or readiness decision.

The JSON blueprint preserves omission on reserialization. An omitted service
`enabled` value remains absent, while `false` remains an explicit request and
`null` is invalid. Empty collections carry no changes and are omitted on
serialization. Values inside owner-defined settings remain opaque to the CLI.

An illustrative blueprint uses a fictional enrolled owner. The operation keys and the separation rule below must resolve to that owner's declared contracts; they are not built into the CLI.

```json
{
    "apiVersion": "sentin8.io/environment/v1",
    "kind": "EnvironmentBlueprint",
    "target": {"deployment": "main", "organization": "acme", "environment": "production"},
    "services": {"example:payments": {"enabled": true}},
    "roles": {
        "payment-operator": {"allow": ["example:payments:instruction:initiate"]},
        "payment-approver": {"allow": ["example:payments:instruction:release"]},
        "payment-auditor": {"allow": ["example:payments:instruction:read"]}
    },
    "rules": [{
        "operation": "example:payments:instruction:release",
        "constraint": "distinct-initiator-and-approver"
    }]
}
```

## 4. Command & API Surface

| CLI surface | Contract and owner |
|---|---|
| `context`, `discover`, `operation explain` | Resolve one explicit target and qualified operation; show registered, enabled, exposed, and authorized states separately. A missing owner decision is `unknown`, not a permission claim. |
| `blueprint export`, `plan`, `ai plan` | Export redacted managed configuration, calculate an exact diff, or author a draft in one AI request before the same deterministic compiler. Planning is read-only with respect to tenant resources; plan records are administrative state. |
| `ai chat`, `ai chat --resume <conversation-id>` | Primary interactive AI entry point. Carry the selected target, validated draft revision, and open questions across turns. Preview hands a specific revision to the same compiler; chat cannot approve or apply. |
| `approve`, `apply`, `status`, `resume`, `verify` | Use the target-scoped Sentin8:Command API for immutable plans, approval decisions, claims, and evidence. Execute via owner APIs, not a general Command proxy. Approval identity, apply identity, and owner actor are recorded separately. |
| `operation run` | Direct invocation of a registered, explicitly operator-exposed action using its normal owner authorization, confirmation, and business approval rules. It is not a configuration step. |
| `GET /v1/admin/ui/command-center` | Command-owned SDUI definition portable to any host using the shared renderer. The adapter endpoints `/v1/admin/command/chats`, `/turns`, and `/plans` reuse the typed Command APIs and their Shield gates. |

The Sentin8:Command API, separate from Sys resource endpoints and the
owner's live resource endpoints:

| Resource | Actions and boundary |
|---|---|
| `/v1/environment-operations` | `GET` requires the resolved `env_id` and returns `{org_id, env_id, operations}`. Clients verify the response target even when the catalog is empty. It grants no operation authority; unknown enablement or owner authorization is not interpreted as permission. |
| `/v1/environment-change-plans` | `POST` accepts a canonical plan and owner preflight evidence; `GET /{plan_id}` returns a target-scoped view. Malformed or inconsistent evidence is rejected. |
| `/v1/environment-change-plans/{plan_id}/decisions` | `POST` records an approve/reject decision against the exact digest under live review policy. Plan reads and approvals have separate policy actions. |
| `/v1/environment-change-runs` | `POST` binds an apply run to one approved plan; `GET /{run_id}` returns progress and evidence. Claims, receipt submissions, and cancellation are explicit run actions. Resuming reuses the run; it does not copy the approval to a new plan. |
| `/v1/environment-chats` | Command-owned create, resume, revisioned turns, authoritative transcript, and target-bound draft APIs shared by CLI and BFF clients. Optional AI proposals are validated before persistence. |
| `/v1/environment-builds` | Create an immutable reviewed plan for organization creation followed by environment creation. The environment request binds its `org_id` from the completed organization receipt at apply time. |
| `/v1/environment-chats/{id}/export` and `/v1/environment-promotions` | Safe export uses redacted settings plus a digest and exact binding paths. Promotion requires every destination binding and creates a fresh conversation requiring new review. |

### 4.1 Discovery and operation eligibility

Extend the authenticated Sys discovery surface backed by enrolled metadata. Return a target-filtered catalog so discovery never leaks a hidden service, sensitive inputs, or operation internals. Route only through verified platform-derived service identities; ignore OpenAPI server URLs, callbacks, examples, and external schema references as execution instructions. Cache discovery by deployment, target, actor visibility, and registry revision; cached data is not authority to apply.

Every operation is classified by its owner as discovery-only, human-invocable, or configuration-plannable; explicit AI draft visibility is independent. The metadata for a plannable mutation declares supported target scopes, request and result schema, resource identity, authorization action, dependencies, risk and approval requirements, preflight/read-back operations, concurrency token, replay contract, and verification profile. Enrollment rejects ambiguous identifiers and registrations that claim plannability without these fields. Existing callable operations without this metadata do not become plannable by inference. Actions that cannot satisfy their declared guarantees are rejected during preflight.

The owner attaches `x-sentin8-environment-operation` to an operation in its
enrolled OpenAPI document. Version `1` declares `id`, `exposure`,
`target_scopes`, `scope`, and `ai_draft_visible`. Configuration-plannable
operations additionally declare a `planning` object with request and result
schemas, resource identity, dependencies, risk and approval requirements,
preflight and read-back operation IDs, concurrency, replay, and verification
contracts. The operation ID is namespaced to the enrolled service. Enrollment
requires an explicit operation-level scope, unique declared IDs, and a
documented read-back `GET` and preflight operation for plannable writes. This
validation makes no network calls to the owner and is not proof of enforcement.
Enrollment replaces each owner's declaration set atomically in
`sys.environment_operation_contracts`. The stored method and path come from
the declaring OpenAPI operation. BFF action aliases remain a separate registry
and appear in catalog results as discovery-only aliases, not qualified operation
IDs. The catalog reports exposure without returning routes or granting dispatch.

### 4.2 Plan, review, apply

```mermaid
sequenceDiagram
    participant C as CLI
    participant S as Sentin8:Sys
    participant O as Owner API
    C->>S: User session / target and capability discovery
    C->>O: User session / read-back and side-effect-free preflight
    alt Unsupported or forbidden effect
        O-->>C: Reject with reason; no tenant writes
    else Plan can be formed
        O-->>C: Revision, effects, and verification contract
        C->>S: Store canonical plan / exact target and digest
        C->>S: Authorized review and approval / digest and expiry
        C->>S: Claim approved step / live actor and attempt
        C->>O: User session / claim, preconditions and replay key
        alt Authority, approval or revision changed
            O-->>C: Reject; plan blocked or stale
        else Mutation accepted
            O-->>C: Owner receipt bound to attempt and effect
            C->>S: Submit receipt / verify before advancing
        end
    end
```

The planner normalizes input, reads live state, and emits an ordered graph of create, update, and explicit disable/revoke/delete actions. The CLI applies every returned step in order and invokes owner read-back verification after the run reaches configured state. Lifecycle plans bind `$output:<position>:<field>` from completed owner receipts before dispatching a dependent step. Unmanaged resources and omitted fields are untouched. Export and promotion remap symbolic bindings on the destination, then replan and obtain a new approval; raw IDs, credentials, customer data, and approval state are not portable. The canonical digest binds deployment, target, inputs, dependency ordering, expected revisions, eligibility metadata, risk policy, and outcome checks. Reject stale assumptions instead of merging silently. Preconditions for steps depending on resources created during apply are validated using the earlier owner's receipt and revision.

The service-enable diff compares explicit `enabled` values with known current
values in a snapshot for the same deployment, organization, and environment.
Missing state blocks the diff for a requested service; it is never treated as
disabled. The output contains only differing service flags, ordered by qualified
service key, with prior and desired values. The diff is not an executable plan,
does not cover settings or roles, and does not replace owner preflight or revision
checks. The planner must include those other checks before offering plan review.

The Sentin8:Command journal records approval under live policy, applies distinct-proposer/approver rules where required, and issues a short-lived signed step claim bound to the plan digest, step, owner, target, attempt and executor subject. The owner verifies that claim locally and separately authorizes the user's request via Shield. A claim is not a credential and cannot replace the user session. Revoking a plan stops new claims; an issued claim is bounded by expiry and may already be in flight. Owners enforce high-risk operations atomically or keep access closed until policy and feature prerequisites are active. If no safe ordering or owner atomic operation exists, block the plan.

### 4.3 Access review and verification

For each operation, distinguish what is registered, offered in the target environment, and authorized for the principal and resource. Include inherited grants and the owner conditions that affect the result. Compare effective access before and after for relevant personas and resource contexts, not merely scope strings. Evaluate representative negative checks as well as positive checks, using owner read-only evaluators tied to the same live gates or isolated test fixtures, never a real production business mutation. Evaluation cannot mint a user's authority or impersonate them. If an owner cannot prove a requested access rule, block it; if readiness or verification evidence has not arrived, report the environment as not verified. UI visibility is never the enforcement mechanism.

```mermaid
sequenceDiagram
    participant O as Owner
    participant B as Sentin8:Bus
    participant J as Command change journal
    O->>O: Owner transaction / change, evidence, local outbox
    O->>B: Owner M2M / publish lifecycle evidence
    B->>J: Environment-scoped event / correlation and owner receipt
    alt Evidence fresh and bound to step
        J->>B: ACK after idempotent journal update
    else Retryable consumer failure
        J-->>B: Leave unacked / bounded retry then DLQ
    end
```

Owner-signed receipts or authenticated owner responses, not a caller-supplied success flag, advance the journal. A lost response remains unknown until the declared read-back returns `present` or `absent`; an expired claimed step may be reconciled, while an active lease cannot be retried. Evidence binds owner, target, plan, step, request digest, revision and result. Check configured state and readiness separately. Repeated evidence is idempotent; replay from a DLQ uses the same validation. Existing domain events remain owner-owned; only an explicit owner evidence contract can attest a change step. Registry and readiness feeds use the Bus plane outside the request path.

### 4.4 Multi-turn chat

```mermaid
sequenceDiagram
    participant U as Operator
    participant C as CLI or Dash through BFF
    participant A as Sentin8:Command
    participant I as Sentin8:AI
    U->>C: Open or resume chat with an explicit target
    C->>A: User session / conversation and target binding
    A->>A: Load holder-scoped accepted draft and revision
    loop Each turn
        U->>C: Refine intent or answer an outstanding question
        C->>A: Conversation ID, expected draft revision, sanitized input
        A->>I: Optional structured inference request with sanitized context
        I-->>A: Structured proposal or clarification
        alt Ambiguous intent or unavailable context
            A-->>C: Clarification or blocked response; retain accepted draft
        else Validated draft revision
            A-->>C: New revision and visible summary of edits
        end
    end
    U->>C: Explicit preview of the selected revision
    C-->>U: Deterministic diff and immutable plan ID, or validation errors
```

Sentin8:Command stores the conversation profile, accepted blueprint, server-bound deployment, immutable target, actor, accepted revision, and outstanding questions in its own schema. The generic AI conversation store is not reused for command-center state. The service may invoke Sentin8:AI for a structured proposal, but a hand-authored turn follows the same validation without requiring an AI hosting environment. Resume verifies the same tenant-scoped actor and current visibility for the bound target before returning history or draft state, regardless of the client that started the conversation. Conversation and revision IDs are API identifiers, not credentials. A target switch opens a new conversation rather than retargeting the old one. A turn from Dash and one from the CLI contend on the same Command-owned revision; a stale writer reloads rather than overwriting the other client.

Each turn returns an explanation, a clarification, or a typed change to the current draft. Validate changes against the blueprint schema before recording a revision; compare the expected revision to prevent concurrent turns from overwriting each other. A failed or conflicting turn leaves the last accepted draft intact. Recheck current capabilities before preview. Accept only a sanitized projection of authorized read-only context before calling the model. This profile does not expose general agent tools or mutation, approval, or operation-run tools. An explicit preview freezes a plan independently of the conversation; later edits require a new preview and approval. Conversational assent cannot create a change decision or start an apply.

- **A proposal without a `blueprint` is a clarification.** The structured
  model reply carries `explanation` and `open_questions`; when it omits
  `blueprint` the turn records the transcript and returns the explanation
  without advancing the draft revision. A model that answers conversationally
  never forces a schema failure and cannot corrupt the accepted draft. A
  present-but-invalid blueprint is still a 422.
- The structured-proposal instruction names the exact JSON object
  (`explanation`, `open_questions`, `blueprint` = the EnvironmentBlueprint
  copied from `draft_projection`), and the parser tolerates a markdown
  ```json fence around the object - a small local instruct model otherwise
  wraps JSON in a fence or echoes the request envelope.

Sentin8:Command persists the draft transition in its own table after applying an expected revision and a proposed full blueprint
envelope. The envelope repeats the bound target and includes previously accepted
configuration. Before acceptance, validate the envelope, reject target changes
and implicit removal of accepted declarations, and advance the revision only
after all checks pass. Existing service settings can be replaced explicitly;
missing keys are not removal instructions. This local check complements, but
does not replace, server-side compare-and-set and authorization.

### 4.5 Agent tool dispatch (the model-driven command path)

The Command Center pipeline (chat -> validated blueprint draft -> immutable
plan -> human decision -> run -> step execution -> verification) is also
reachable by a **model** through the Sentin8:AI agent loop: the model chooses
which step to call next, the gateway dispatches the registered action with the
caller's own bearer, and Command re-authorizes every call exactly as it does
for a human caller. This is the same surface the Dash panel's chat drives - one
contract, two callers.

```mermaid
sequenceDiagram
    participant M as Model (agent turn)
    participant G as Sentin8:AI gateway
    participant C as Sentin8:Command
    participant S as Sentin8:Sys (owner)
    M->>G: tool_call command_chat_turn
    G->>C: POST /v1/environment-chats/{id}/turns (caller bearer)
    C-->>G: explanation + blueprint draft revision
    M->>G: tool_call command_plan
    G->>C: POST /v1/environment-change-plans
    C-->>G: plan id + digest + diff steps
    M->>G: tool_call command_approve (operator-gated)
    G->>C: POST /v1/environment-change-plans/{id}/decisions
    C-->>G: plan state
    M->>G: tool_call command_run_step
    G->>C: POST /v1/environment-change-runs/{id}/steps/{position}/execute
    C->>S: PUT /v1/env/{env}/services (owner write, idempotency-keyed)
    C-->>G: step state + owner receipt
    M->>G: tool_call command_verify
    G->>C: POST /v1/environment-change-runs/{id}/verify
    C-->>G: verified run state
```

Command registers the pipeline as `service_actions` (the registry the BFF
action proxy and the AI `http_action` tool dispatch both resolve), with
`platform_domain_key = "command"`:

| action | method + endpoint | scope |
|---|---|---|
| `command.chat.create` | `POST /v1/environment-chats` | `sentin8:command:chat:write` |
| `command.chat.turn` | `POST /v1/environment-chats/{id}/turns` | `sentin8:command:chat:write` |
| `command.plan.create` | `POST /v1/environment-change-plans` | `sentin8:command:plan:write` |
| `command.plan.decide` | `POST /v1/environment-change-plans/{id}/decisions` | `sentin8:command:plan:approve` |
| `command.run.create` | `POST /v1/environment-change-runs` | `sentin8:command:run:write` |
| `command.run.step` | `POST /v1/environment-change-runs/{id}/steps/{position}/execute` | `sentin8:command:run:write` |
| `command.run.verify` | `POST /v1/environment-change-runs/{id}/verify` | `sentin8:command:run:read` |

Rules and boundaries, not negotiable:

- **The agent never escalates authority.** The gateway forwards the *caller's*
  bearer verbatim and Command runs its normal `authorize()` (live Shield role
  check) plus `holding_env()` on every call. A tool row's `required_scope` is a
  pre-filter that hides a tool from a caller who lacks the scope; the owner
  still decides.
- **Irreversible steps stay human.** `command.plan.decide` is the one action
  whose tool row sets `requires_confirmation = true` and `side_effect =
  "irreversible"`, so a model's attempt to approve pauses for a human decision
  (`ai.approvals`) instead of applying. Additionally Command itself refuses a
  self-approval: the plan's `owner_sub` cannot post the approving decision
  ("proposer cannot approve the plan"), which is why an assisted change is
  approved by a second authorized operator.
- **Path parameters travel as tool arguments.** `sys.service_actions` rows
  carry `{id}`/`{position}` templates; the gateway runs `expand_endpoint` and
  requires the model to supply them, surfacing a missing parameter as a
  correctable error rather than a malformed URL.
- **The pipeline is resumable.** Every action is idempotent under its own key
  (`turn_id`, plan `digest`, `replay_key`, `X-Idempotency-Key`), so a retried
  agent step cannot double-apply a change. `command_plan` on a digest that
  already has a plan in the env reuses that plan instead of failing the unique
  constraint (DESIGN.md §8 invariant 8).

## 5. Security & Tenant Isolation

- Device sign-in authenticates the operator. The owner authorizes the exact target and resource with live Shield rules. Use supported environment-bound credentials and tenant context; reject missing or mismatched bindings. A scope is a pre-filter, not the authorization decision.
- Administrative orchestration cannot run under a broadly privileged shared workload or persist a bearer for unattended use. Resume requires a fresh, authorized operator session, and journal views remain target-scoped. Redact credentials, subject details outside the reviewer's authority, and sensitive resource fields in artifacts and audit output.
- AI drafts may receive only an explicit sanitized intent and allowlisted schema/context. Model outputs and registry descriptions are untrusted. The planner rejects unknown operations, unsupported constraints, URLs, shell, SQL, and secret values; it never sends the model a write credential or an apply tool. A manual blueprint follows the same validation.
- Change approval and a domain approval are independent. An owner implements separation of duties, including same-user denial across roles or sessions; a generic workflow decision or CLI confirmation cannot satisfy that rule on its own.
- The `/v1/health` liveness response carries the canonical `service`, `status`, `version`, and `build` fields. `version` is the stamped binary identity, `build` is the raw build hash, and `active_connections` is emitted from the shared traffic gauge when available. Captain uses these fields for fleet version reporting and rolling-upgrade drain checks.
- The database-free `sentin8-tls` HostContextResolver resolves hostnames through Sys `GET /v1/resolve/hostname` with the service's cert-bound `sentin8-command-tls` workload (`sentin8:sys:instances:read`). Every service declares this workload in its `m2m_grants` at enrollment; without it auth refuses the resolver's identity (401), the identity lookup fails closed with empty scopes, and every authorized request answers 403.

## 6. Failure Modes & Recovery

```mermaid
stateDiagram-v2
    [*] --> Planned
    Planned --> Approved: required live decisions recorded
    Planned --> Rejected: reviewer denies
    Approved --> Applying: first authorized claim
    Applying --> Blocked: conflict or unknown owner outcome
    Blocked --> Applying: verified reconciliation and live approval
    Blocked --> Stale: target or preconditions changed
    Approved --> Stale: expired or invalidated
    Applying --> Configured: all writes have owner evidence
    Configured --> Verified: required readiness and access checks pass
    Configured --> Blocked: evidence or checks fail
```

```mermaid
flowchart TD
    Lost["Lost response or expired runner claim"] --> Read["Read owner evidence for stable step key"]
    Read --> Match{"Same target and request digest?"}
    Match -->|"Matching receipt"| Accept["Record evidence; do not replay mutation"]
    Match -->|"Proven absent with live gates"| Retry["Retry same key only under owner replay contract"]
    Match -->|"Conflict or unknown"| Hold["Block for operator reconciliation"]
```

Creation recovery requires owner-side idempotency or equivalent durable proof; a matching slug or a duplicate conflict is insufficient. A stale preflight or registry revision invalidates remaining actions and requires a new plan against actual state. Cancellation stops new work, not in-flight effects. Never auto-delete or silently compensate for successful business changes; a supported reversal is a new reviewed change. If journal access fails, the runner issues no new mutation. If the owner cannot recover a lost response, mark the outcome unknown rather than guessing.

Audit and outbox push failures never block a request: the journal row commits with the domain change, and the shell's background pushers retry from the local tables. A Sys outage parks `audit_journal` rows until the next push pass; a Bus outage parks `outbox` rows until the relay's retry budget (`RELAY_MAX_ATTEMPTS`) is exhausted, after which they stay unrelayed for manual replay. Neither outage drops a row.

## 7. Concurrency & Performance

```mermaid
graph LR
    Reads["Bounded concurrent catalog and owner reads"] -->|"Revisioned snapshots"| Plan["Canonical planner"]
    Plan -->|"Ordered steps and expected revisions"| Journal["Target-scoped durable journal"]
    Journal -->|"One active mutation claim per run and resource"| Runner["CLI runner"]
    Runner -->|"Compare-and-set and stable replay key"| Owner["Owner mutation API"]
    Owner -->|"Receipts and asynchronous readiness"| Journal
```

Replay keys are stable across attempts and bound to owner, target, and request digest. Bounded leases prevent competing runners from claiming the same resource in one plan; owner revisions prevent overwrites by other plans or tools. Different owner transactions are not globally atomic. Discovery can be cached; subject authority, approvals, and mutation preconditions must be fresh. Poll readiness with bounded backoff and keep journal and owner transactions short.

## 8. Invariants

1. The registry identifies an owner; it does not grant permission, advertise unenforceable policy, or execute arbitrary endpoints.
2. No silent system environment, short-name routing, cross-environment replay, or tenant database access from the workstation.
3. A blueprint cannot execute a domain transaction, persist a secret value, or transfer a capability to an unverified target.
4. A journal decision or model output is never authority to bypass live owner checks. No unsupported operation appears verified.
5. Every completed mutation has owner evidence. Every incomplete or unknown effect is visible and cannot be blindly retried.
6. Every state-changing Command write lands an `audit_journal` row in the same transaction, written through `sentin8::audit::journal_insert`. The journal and outbox tables match the canonical SDK DDL, and the service declares the `command-audit` and `sentin8:command` M2M workloads so both background pushers are enrollable.
7. The service declares the `sentin8-command-tls` M2M workload (`sentin8:sys:instances:read`) so the shell's database-free HostContextResolver can resolve hostnames on a cache miss; a service without that grant cannot authenticate its own resolver identity.
8. A plan is content-addressed by `(digest, env_id)`: planning an unchanged draft returns the existing plan while it is still active (`planned`, `approved`, `applying`, `blocked`, `configured`) instead of failing the unique constraint, so a retried or agent-driven call is idempotent. A plan that reached a terminal state (`rejected`, `stale`, `cancelled`, `verified`) is never reused - the caller is told to amend the draft - so a completed plan can never be silently re-served as if it were pending.

## 9. Testing Strategy

```mermaid
graph TD
    E2E["Browser and BFF / live persona allow and deny journeys"] --> Integration["CLI and owner contract integration / auth, claims, recovery and enrollment"]
    Integration --> Unit["Schema, canonical digest, diffs, eligibility and ordering"]
```

Unit tests cover canonicalization, symbolic binding, omitted-field behavior, invalid catalog metadata, and dependency/privilege ordering. Contract integration covers duplicate slugs, lost responses, expired and tampered claims, stale policies, revoked permissions, cross-tenant denial, and verification with an unknown enrolled vertical. Browser E2E exercises configured behavior through the UI and BFF with ordinary identity flows; it does not use direct SQL, direct backend setup, or auth bypass. Chat contract tests cover cumulative edits, clarification without draft loss, stale revision conflicts, denied resume after visibility changes, and inability to approve or apply from any turn. Test model drafts containing malformed output, invented operations, prompt injections, and secret-like inputs independently of apply.

## 10. Open Questions

- Which current owner APIs can supply stable revisions and proof of replay without adding a dedicated preflight contract?
- Which existing owner operations can provide live read-only authorization evidence without exposing protected resource context to reviewers?
- What owner-attested readiness signals are available for workflows that initialize asynchronously, and which capability declarations must withhold a `verified` result until that evidence exists?
