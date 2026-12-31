---
title: "Sentin8:Flow - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-flow/edit/main/DESIGN.md
---
# Sentin8:Flow - Detailed Design Document

## 1. Scope & Context

Sentin8:Flow is the platform's workflow/step engine: it executes
declarative step sequences (generic executors + domain proxy-back steps +
WASM hooks), persists every transition, parks on async decisions, resumes
scheduled workflows when Sentin8:Cron calls the internal run endpoint,
and publishes lifecycle events through the DBX outbox path.

- **Owns** (schema `flow`): `workflows` (definition + state + step
  results + correlation), `sequences` (per-env monotonic counters taken by
  `SequenceStep`), `outbox` (DBX producer table - the runtime
  event write goes here; the shell-spawned relay drains it to Bus),
  and `audit_journal`.
- **Does NOT own**: the domain logic inside steps (proxy-back to owning
  services), schedule due-ness (driven externally by Sentin8:Cron), the
  WASM modules (Sentin8:Func executes them), event-triggered starts
  (`event_triggers` is declared empty - starts are API-triggered), and
  **model reasoning** - the agent loop lives in Sentin8:AI (§8 invariant
  10). Flow executes the side effects an agent asks for, including the
  human-approval wait a `ManualDecisionStep` provides.

```mermaid
graph TD
    subgraph CALLERS["Callers"]
        CRON["sentin8:cron (scheduled resumes)"]
        SVC["services (initiate, retry, repair)"]
        ADM["Admins (SDUI)"]
    end
    subgraph FLOW["sentin8:flow"]
        API["/v1/workflows · /v1/handlers · /v1/internal/*"]
        ENG["Engine (sequential step loop)"]
        GEN["generic executors<br/>basic · http · http_async · manual ·<br/>schedule · wait · initiate · sequence"]
        PB["proxy-back to owning service<br/>(M2M workload identity)"]
        WASM["Func WASM hooks"]
        W[("flow.workflows<br/>RLS FORCE")]
        OB[("flow.outbox<br/>family flow")]
    end
    BUS["sentin8:bus"]
    OWNER["Owning service<br/>/v1/internal/steps/execute"]
    FUNC["sentin8:func"]
    SVC & ADM -- "Shield flow:read|write" --> API
    CRON -- "POST /v1/internal/schedules/run" --> API
    API --> ENG["Engine (spawned task)"]
    ENG --> GEN & PB & WASM
    ENG -- "tx: context + persist transition" --> W
    ENG -- "insert_outbox (same tx)" --> OB
    OB -- "relay" --> BUS
    PB -- "ProxyBackRequest (env from record)" --> OWNER
    WASM -- "POST /v1/modules/{id}/execute" --> FUNC
```

Trust boundary: proxy-back requests carry the workflow's `env_id` (the
tenant carrier - the M2M bearer identifies the service); the owning
service re-verifies the caller and enforces its own Shield gate.

## 2. Runtime Architecture

| Module | Role |
|---|---|
| `engine.rs` | Sequential step loop: set `processing` → execute current step → honor `on_error`/`next_step`/branch → persist final state; emits lifecycle events on the way. |
| `types.rs` | Wire types (`StepDef`, `LogicVersion`, `StepResult`, `CallbackConfig`, `ProxyBackRequest/Response`, `WorkflowRecord`) with string-tolerant deserializers (SDUI forms). |
| `steps_generic.rs` | The 8 built-in executors and `StepOutcome::{Proceed, Waiting}`; `state_waiting()` parks with optional `scheduled_at`. |
| `proxy_back.rs` | Domain-step proxy-back + in-memory `HandlerRegistry` (env profiles at boot + `POST /v1/handlers/register`). |
| `func_integration.rs` | WASM hook execution via the Func client. |
| `store.rs` | Persistence: insert/get/list/update with context-on-same-tx; outbox inserts; logic reload. |
| `handlers.rs` | Lifecycle verbs (create/list/get/retry/repair/cancel/resume/register), internal schedule-run + async-callback, health. |
| `admin_ui.rs` | SDUI overview/workflows/new/steps pages + shared policy pages; data endpoints require `target_env_id`. |

```mermaid
graph TD
    subgraph EDGE["Edge (shell middleware)"]
        MW["counter · TLS context · logging · correlation · CORS"]
    end
    subgraph API["API layer"]
        H["handlers.rs"]
        ADM["admin_ui.rs + Shield admin"]
    end
    subgraph DOMAIN["Engine + steps"]
        ENG["engine::execute"]
        GEN["steps_generic (8 executors)"]
        PBR["proxy_back.rs + registry"]
        FC["func_integration"]
    end
    subgraph STORAGE["Storage / transport"]
        W[("flow.workflows")]
        OB[("flow.outbox → shell relay")]
        POOL[("PgPool ≤ 3")]
        HC["Sentin8HttpClient (pooled)"]
        FC["FuncClient"]
    end
    MW --> H & ADM
    H -- "spawn" --> ENG
    ENG --> GEN & PBR & FC
    ENG --> W & OB
    PBR --> HC
    GEN --> HC
```

**Workflow execution lifecycle:**

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller (M2M/user)
    participant H as POST /v1/workflows
    participant E as engine (spawned)
    participant W as flow.workflows
    participant S as Step target
    participant OB as outbox (family flow)

    C->>H: create (LogicVersion + input + correlation)
    H->>W: insert (state pending, context on same tx)
    H->>OB: sentin8:flow:workflow:created
    H-->>C: 200 {workflow_id}
    E->>W: state → processing + current_step
    E->>OB: sentin8:flow:workflow:started
    loop steps
        E->>S: execute step (http / proxy-back / wasm / …)
        alt success + next_step
            E->>E: advance (unknown target → failed)
        else failure + on_error=fail
            E->>W: failed (+error) → completed_at
            E->>OB: workflow:failed
        else failure + on_error=continue
            E->>E: next step
        else failure + on_error=branch:<step>
            E->>E: jump (unknown → failed)
        else waiting
            E->>W: state waiting (+ scheduled_at?)
            E->>OB: workflow:waiting
        end
    end
    E->>W: completed (+output) → completed_at
    E->>OB: workflow:completed
```

## 3. Data Model

```mermaid
erDiagram
    WORKFLOWS {
        uuid id PK
        uuid env_id
        text domain "owning service identity"
        text logic_id
        jsonb logic "LogicVersion inline (crash-resumable)"
        text state "pending|processing|waiting|completed|failed|cancelled"
        text correlation_id
        jsonb input
        jsonb output
        text current_step
        jsonb step_results
        text error_message
        timestamptz scheduled_at
        jsonb callback_config
        text caller_sub "workflow caller (DESIGN §4.1)"
        text caller_credential "secrets:// reference, never a token"
        timestamptz completed_at
    }
    OUTBOX {
        uuid id PK
        uuid env_id
        text event_type
        text stream_family "flow"
        boolean relayed
    }
    AUDIT_JOURNAL {
        uuid id PK
        uuid env_id
        text action
        boolean pushed
    }
```

- `flow.workflows` - RLS FORCE
  (`sentin8_context_initialized() AND (sentin8_bypass_rls() OR env_id =
  sentin8_current_env_id())`); indexes by env/domain/state/correlation and
  `(env_id, caller_sub)`; the due index covers `scheduled_at WHERE
  state='waiting' AND scheduled_at IS NOT NULL` (Cron resumes ≤50 per
  call). `logic` is stored inline so retry/resume/schedule/callback can
  re-load the remaining steps without a second source of truth. No
  `org_id` column (pinned by test). The agent-composition columns
  (`caller_sub`, `caller_credential` - a `secrets://` reference, never a
  token) are part of the table definition, not an additive migration.
- `flow.outbox` - generated DBX table (`sentin8-outbox::
  outbox_table_sql("flow")`) with NOTIFY trigger (`flow_outbox_changed`)
  and FORCE-RLS; the shell-spawned relay (shell boot step 8b) drains it
  env-by-env via `sentin8_outbox_unrelayed_envs()` and pushes rows to Bus
  `POST /v1/produce` (M2M, scope `sentin8:bus:produce`).
- `flow.audit_journal` - shared journal shape (unpushed index).

```mermaid
stateDiagram-v2
    direction LR
    [*] --> pending: create
    pending --> processing: engine entry (workflow:started)
    processing --> completed: final step success
    processing --> failed: step failed (on_error=fail / bad branch)
    processing --> waiting: async / manual / schedule step
    processing --> cancelled: /cancel
    waiting --> processing: /resume (decision) or Cron due or async callback
    failed --> pending: /retry (resumes from current_step)
    pending --> pending: /repair (truncate results; engine NOT spawned)
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
```

Step-result statuses: `success | failed | waiting`; a failed step is a
*data* outcome governed by `on_error` - engine transport errors become
failed results, not exceptions.

## 4. API Surface

| Endpoint | Method | Gate | Notes |
|---|---|---|---|
| `/v1/health` | GET | none | liveness. |
| `/v1/workflows` | POST | Shield `sentin8:flow:write` (+ optional `?target_env_id`) | inserts + spawns the engine. |
| `/v1/workflows` | GET | Shield `sentin8:flow:read` | filters domain/state/correlation, LIMIT 100. |
| `/v1/workflows/{id}` | GET | Shield `sentin8:flow:read` | full record. |
| `/v1/workflows/{id}/retry` | POST | Shield `sentin8:flow:write` | only `failed`; resumes from `current_step`. |
| `/v1/workflows/{id}/repair` | POST | Shield `sentin8:flow:write` | truncates `step_results` to `rewind_to` (+ new input); does NOT spawn the engine. |
| `/v1/workflows/{id}/cancel` | POST | Shield `sentin8:flow:write` | terminal cancel. |
| `/v1/workflows/{id}/resume` | POST | Shield `sentin8:flow:write` | only `waiting`; decision becomes the last step's output. |
| `/v1/handlers/register` | POST | Shield `sentin8:flow:write` | in-memory registry (domain-keyed). |
| `/v1/internal/schedules/run` | POST | token (Cron's M2M) | resumes ≤50 due waiting workflows. |
| `/v1/internal/callbacks/async` | POST | token | completes a waiting async step. |
| `/v1/admin/ui/{page}`, `/v1/admin/{resource}` | GET | `has_any_scope(flow:read|flow:write|sys:admin|sys:org:admin|sys:env:admin)` | `target_env_id` required. |
| Shield admin API | mixed | policy-admin surface | shared bridge. |

Env addressing (uniform across the workflow surface): every handler accepts
`?target_env_id` and resolves the tenant as query param -> token env claim ->
system default (user tokens carry no env claim - without the param they
address the system env, the platform plane). Transitions are
optimistic-concurrency guarded: the UPDATE only lands on pending/processing/
waiting rows matching what the caller read; a raced transition (the engine
completing a run between a caller's read and its cancel) is a 409 Conflict -
terminal states (completed/failed/cancelled) reject cancel/retry/resume with
409, never a surfaced RowNotFound 500.

Event flow (producer; family `flow`):

```mermaid
flowchart LR
    ENG[engine transition] -- same tx --> OB[("flow.outbox")]
    OB -- "shell relay → Bus POST /v1/produce" --> BUS["bus: bus:{env}:flow"]
    TRG["declarative event_triggers<br/>(registration declares none today)"] -. future: trigger starts .-> API
```

Event types: `sentin8:flow:workflow:created|started|completed|failed|waiting|updated|retried|repaired|cancelled|schedule:resumed`
(payloads: `{workflow_id, logic_id, domain}` / `{workflow_id, state}` /
`{workflow_id, current_step}` / `{workflow_id, rewind_to}`).

### 4.1 Agent composition - the `agent_turn` step

Multi-agent work inside the platform is a workflow, not a second execution
engine. A sub-agent invocation is one step kind:

```json
{ "kind": "agent_turn",
  "agent_name": "researcher",
  "input": "$.task",
  "output": "$.research",
  "max_iterations": 6 }
```

The step opens (or reuses) a conversation owned by the workflow's caller,
posts one turn to `POST /v1/conversations/{id}/turns` on Sentin8:AI, and
records the returned assistant message as its output.

```mermaid
sequenceDiagram
    autonumber
    participant E as flow engine
    participant AI as sentin8:ai
    participant DB as ai.conversations

    E->>E: step kind = agent_turn
    E->>AI: POST /v1/conversations (owner = workflow caller)
    AI-->>E: conversation_id
    E->>AI: POST /v1/conversations/{id}/turns
    alt completed
        AI-->>E: {run_id, stop_reason=completed, message}
        E->>E: record output, advance
    else awaiting_approval
        AI-->>E: {run_id, stop_reason=awaiting_approval, approval_id}
        E->>E: workflow state = waiting (resumable)
    else error or budget
        AI-->>E: {run_id, stop_reason}
        E->>E: step failed (retry per policy)
    end
```

**Decisions and their reasons.**

- **One transcript owner per conversation.** The step never holds transcript
  state; it passes ids. This preserves AI's invariant that conversation
  history lives only in AI, and it means a retried step cannot fork history.
- **The workflow's caller is the authority.** The turn executes under that
  principal's token, so the sub-agent cannot exceed the workflow's own
  authority. There is no workflow-scoped escalation.

  Concretely: the workflow records `caller_sub` and `caller_credential`
  (a `secrets://` reference, never a token) at create time. At step time flow
  exchanges that credential at auth's RFC 8693 token-exchange grant for a
  short-lived delegated token naming the caller as the acting user, then calls
  `POST /v1/conversations/{id}/turns` with it. AI resolves the HOLDER from
  `act.sub`, so any record the sub-agent creates belongs to the user.

  **Flow does not broker credentials.** A service-side endpoint able to mint a
  token naming ANY user would be impersonation-by-machine: no human approves
  it, no reason is recorded, and it scales to every user in the tenant. This
  platform already gates impersonation behind a human (actor tokens require a
  free-text reason, are capped at one hour, and are audited per issue and per
  use), and a broker would be a second, ungated door to the same authority.
  Exchanging the caller's OWN credential keeps "a sub-agent cannot exceed the
  workflow's authority" true by construction rather than by a scope check.

- **A workflow with no caller credential cannot run `agent_turn`.** The step
  fails with a reason naming the missing credential. Falling back to flow's
  own identity would be privilege elevation, and it would be invisible in the
  audit trail - the failure mode this design exists to prevent.
- **`awaiting_approval` maps to workflow `waiting`.** This is the whole
  reason to compose rather than nest loops: a sub-agent that needs a human
  decision pauses the durable workflow, which already owns waiting/resume
  state and Cron-driven re-checking. A nested agent loop would have to
  reinvent that.
- **Budget is shared.** The turn charges the env and `agent:{name}` budgets,
  so a workflow's total agent spend is bounded by the same caps as a direct
  call. There is no separate workflow budget tree to keep in sync.
- **`max_iterations` is a step-level ceiling that lowers, never raises, the
  agent policy's `max_turns`.** A step cannot grant an agent more rope than
  its own policy allows.
- **Rejected alternative: a `sub_agent` tool kind in AI.** That would put
  workflow state inside the agent loop, giving the platform two owners of
  the same retry semantics. The step kind keeps durable state where it
  already lives.

## 5. Cross-Cutting Concerns

- **Authentication**: certificate-first `verify_cert_or_token` for
  lifecycle verbs - an enrolled platform workload presents its Acme
  client certificate in the TLS handshake (the TLS layer CA-verifies
  and injects `X-Sentin8-Client-Cert-Subject/-Thumbprint`; the
  boot-loaded registry map is the authorization record - scopes,
  vertical, `enabled`). Bearer tokens remain the fallback for
  user/delegated callers. Shield gates on the API surface; platform
  admins bypass scope checks on internal verbs; proxy-back
  authenticates with the owning service's own certificate identity
  (`sentin8-flow-proxy-back`-style per-service workloads; the owning service
  declares the gate scope).
- **Tenant resolution + RLS**: every persistence call opens a
  transaction, awaits `sentin8_set_tenant_context($1)` on the same
  connection, then queries; the proxy-back tenant context comes from the
  workflow record (`ProxyBackRequest.env_id`), never from the caller.
- **Idempotency**: create/retry/resume re-run the engine unconditionally
  (no idempotency keys plumbed today); the owner-side step endpoints are
  the dedupe point (e.g. sys's steps use `ON CONFLICT` semantics).
- **Audit journaling**: `flow.audit_journal` for the shared pusher;
  workflow lifecycle events carry the audit trail (step_results are kept
  on failure/cancel).
- **Graceful drain**: shell TLS serve; engine tasks are fire-and-forget -
  a crash resumes from `current_step` + inline `logic` on the next
  retry/resume.
- **TLS posture**: PQ provider at shell boot; proxy-back + HTTP steps ride
  the shared pooled client with the platform CA.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A[engine spawn] --> B[set processing]
    B -->|persist fails| L[log; record unchanged - no advance]
    B -->|ok| C[execute step]
    C -->|generic ok| D[advance / complete]
    C -->|http non-2xx| F1[failed StepResult → on_error policy]
    C -->|proxy-back error| F2[failed StepResult]
    F1 -->|on_error fail| FF[failed → event] --> OP[operator: /retry or /repair]
    C -->|async/manual/schedule| WAIT[waiting + scheduled_at?]
    WAIT --> CRON[Cron resumes ≤50 per call] --> A
    WAIT --> CB["/v1/internal/callbacks/async (status/output)"] --> A
    OP --> RETRY[failed → pending → processing]
    FIN[final-persist failure] --> LAG[log; in-memory record returned<br/>state may lag one transition]
```

- **No in-service DLQ**: failure is an operator path (retry from the
  failed step; repair rewinds to an earlier step with optional new
  input). Cancelled/failed records retain all step results.
- **Waiting without a deadline parks indefinitely** (no expiry path
  implemented).
- **Proxy-back auth fallback**: M2M token fetch failure → warn + static
  profile token fallback (scope-verifying owners reject it - surfaced as
  a failed step).
- **Scheduled resumes** rely on Cron's `/v1/internal/schedules/run`
  (≤50 per call); a Cron outage delays, never loses (rows stay
  `waiting`).

## 7. Concurrency & Performance Model

```mermaid
graph LR
    REQ[create/retry/resume/callback] --> SPAWN["tokio::spawn engine"]
    SPAWN --> LOOP["sequential step loop"]
    LOOP --> CTX["tx: set context + persist"]
    CTX --> W[("flow.workflows")]
    LOOP --> OB[("outbox (same tx)")]
    LOOP --> HC["pooled HTTP client"]
    CRON["Cron 60s ticker"] -->|"≤50 due per call"| RESUME[spawn engine ×due]
    REG["HandlerRegistry (RwLock, in-memory)"]
    POOL[("PgPool ≤ 3")]
    CTX --> POOL
    DUE["due index<br/>scheduled_at WHERE waiting"]
```

- One engine task per workflow run; steps run sequentially (no
  parallelism inside a logic version); persistence per transition.
- Registry (handler profiles) is process-local RwLock - not durable;
  env profiles re-seed at boot.
- Pool cap 3; engine persistence is short transactions (state +
  step-result append), so throughput is bounded by persistence latency,
  not by step execution.
- Waiting workflows are only active in the due index; no polling loops
  inside flow.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

1. Every state transition is persisted in its own transaction with the
   tenant context set transaction-local on the same connection; a crash
   resumes from `current_step` (`logic` stored inline).
2. The proxy-back tenant context comes from the workflow record's
   `env_id` - never from the caller's token (the bearer identifies the
   service only).
3. `WorkflowRecord` has no `org_id`; state wire values match the SQL
   CHECK constraint (both test-pinned).
4. `completed_at` is stamped once (`COALESCE`) for terminal states.
5. Failed/cancelled workflows keep their `step_results` (audit trail);
   repair truncates deliberately and records `workflow:repaired`.
6. Branch targets must exist (`branch target not found` → Failed) - no
   silent skips; `next_step` from the step def or the result may jump.
7. `SequenceStep` allocates numbers from `flow.sequences` rows keyed by
   `(env_id, key)` inside a tenant transaction: the key is a bind
   parameter validated against `^[a-z0-9_]{1,64}$` at workflow creation
   and at execution, and no SQL text is ever built from it.
8. Waiting is durable: `scheduled_at` + the due index mean a parked
   workflow survives restarts and is resumed by Cron's run call.
9. No `unsafe` code; proxy-back and HTTP steps ride the shared client
   (TLS + platform CA); no static auth tokens in production paths (the
   static profile token is a fallback that scope-verifying owners
   reject).
10. **Flow is not the model loop.** A workflow may call a model as a step
    (an `HTTPStep` targeting Sentin8:AI, or a `BasicStep` running a Func
    module that uses `ai_infer`), but the iteration that observes a tool
    result and decides the next move belongs to Sentin8:AI's turn runner.
    Two reasons: step config is static (no templating of a prior step's
    output into a later request), and backward `next_step`/`branch:`
    jumps have no iteration cap - an agent loop expressed here would be
    unbounded and unaccounted. Flow contributes what it is good at:
    durable execution, retries, and the `ManualDecisionStep` approval
    pause (`POST /v1/workflows/{id}/resume`).
11. **A resumed approval is a decision, not a re-plan.** `resume` appends
    the decision to the last waiting step and continues the same logic;
    it never rewrites earlier step results.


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
    U["Unit (29 + 1 inline)<br/>step executors · registry · proxy-back mapping ·<br/>state/CHECK-constraint pinning · serialization"]
    I["Integration<br/>covered by e2e (DB-gated flows ride the shared suite)"]
    E["E2E (lifecycle)<br/>org-create saga: create → steps → provision → complete"]
    U --> I --> E
```

- The pure suite pins every generic executor's waiting/failure contract,
  the registry overwrite semantics, the proxy-back URL assembly, and the
  wire-state ↔ SQL CHECK consistency.
- **Deliberately NOT tested here**: live Func execution (func suite),
  proxy-back against real owners (owner service tests + e2e), persistence
  races (single-writer per workflow via the engine task).

## 10. Open Questions

- **Backward jumps have no iteration cap.** `next_step` and `branch:`
  targets may point backwards and the engine re-executes from there with
  no counter. A bounded loop expression (a `LoopStep` with an explicit
  `max_iterations`, or a per-workflow step-execution budget) is the
  future shape if a genuine iterative workflow appears - it must arrive
  with a hard cap and a recorded iteration count, not as an unbounded
  jump.
- **Step config is static.** `HTTPStep` uses `url`/`body` verbatim; there
  is no `${step.output}` interpolation. Any workflow that needs a later
  request shaped by an earlier result is expressed through a domain step
  (proxy-back) or a Func module that reads `step_results` from its
  context. Interpolation is deliberately absent: it would put a template
  language in the engine's trust boundary. Dynamic behaviour belongs in
  the owning service or a module.
- **No logic registry.** `flow.workflows.logic` stores the whole
  definition inline per instance; a tenant cannot publish a reusable
  workflow by id and have callers reference it. A `flow.logics` table
  with versioning would be the shape, and it would let an agent tool name
  a stable `logic_id` rather than depend on the caller shipping the
  definition.
- Workflow create accepts an `idempotency_key` enforced by a unique partial
  index (`(env_id, logic_id, correlation_id) WHERE state='pending'` = create
  dedupe); the outbox produce rides the shared relay's row-id key.
- `update_workflow` gains an optimistic-concurrency guard (`WHERE state =
  $expected AND updated_at = $last_seen`).
- Undated `waiting` workflows are stamped with a default deadline from the
  step definition (the config default covers it).
- The `flow.outbox` drain surface is wired to the standard DBX path:
  `store::insert_outbox` writes `flow.outbox` via the shared crate helper,
  and the shell-spawned relay (shell boot step 8b) drains it - matching
  the producer path every shell service uses (principles §6.7).
- `SENTIN8_FLOW_STREAM_FAMILY` is removed - events are family `flow` by
  convention.
- `InitiateInstructionStep` spawns the child via the store's insert path
  (`store::insert_workflow`) - the child's `domain` comes from the step
  config (`domain`, defaulting to the parent's), and the child inherits
  the parent's `correlation_id` so the create-dedupe index covers replays
  of the parent create.

---

**Architecture & Design:** sentin8:flow and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

