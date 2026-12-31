---
title: "Sentin8:Infer - Business rules (BRD)"
sidebar_label: "Business rules (BRD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-infer/edit/main/BUSINESS.md
---
# Sentin8:Infer - Business Requirements & Functionality

> Audience: product owners, business analysts, and anyone evaluating
> what Sentin8:Infer **does for the business**. For architecture read
> `README.md`; for wire-level detail read `DESIGN.md`.

## 1. Business Purpose

- **AI features that never leave the building.** Inference - text
  generation, agent reasoning, and document search - runs on model
  weights the operator owns, inside the deployment. Prompts,
  conversation context, and retrieval queries touch no outside service.
- **No dependency on an outside AI vendor.** The platform's
  assistants, agents, and retrieval keep working regardless of any
  third-party provider's pricing changes, model retirements, or
  outages.
- **Predictable, transparent cost.** Inference is compute the
  operator already owns; token spend is metered exactly, with no
  external bill in the path.
- **Data-residency promises become verifiable.** When the model runs
  in the fleet, an AI feature's residency claim is a fact about
  known hardware, not a promise about someone else's region.

## 2. Business Scope (What the Service Provides)

| Area | Capabilities |
|---|---|
| AI inference | Text generation with native tool calling, buffered or streamed token-by-token; deterministic mode (seed) for evaluation and audit |
| Embeddings | Batch text vectors, order-preserving, for semantic search, knowledge bases, and memory - served from the same operator-owned posture |
| Model registry | Operator-managed catalog of enrolled models (name, family, quantization, context window, integrity digest, status); at most one active generation model and one active embedding model at a time |
| Admin surfaces | Server-driven admin pages for browsing, enrolling, activating, and retiring models; activation swaps without dropping in-flight conversations |
| Events | Model catalog changes published to the platform event bus so policy and analytics stay current |
| Health & posture | Live view of the active model pair, device in use, and admission state for operators |

### What the service does NOT own (business boundary)

| Concern | Owning service |
|---|---|
| Budgets, moderation, PII filtering, prompt assets, provider choice per tenant | Sentin8:AI |
| Conversation history, agents, tool execution | Sentin8:AI |
| Model weight file storage | Sentin8:Storage |
| Token spend analytics and cost dashboards | Sentin8:Stat (fed by AI traces) |
| Identity and access tokens | Sentin8:Auth |
| Audit aggregation | Sentin8:Sys |

## 3. Business Capabilities

Registry freshness is maintained without rebuilding an mTLS Valkey client on
every idle refresh. This keeps the inactive model runtime's background CPU and
connection setup bounded while retaining the latest authorization snapshot.

| Capability | Business rule |
|---|---|
| Native inference | A request authorized by the AI policy plane is answered by the active generation model; the response carries exact token accounting the platform charges against tenant budgets |
| Native tool calling | The active generation model can request declared tools in the platform's normalized tool-call shape; the model never executes anything itself |
| Streaming | Tokens stream live to the user surface while being generated; the final frame carries exact usage |
| Deterministic re-runs | A request with a seed reproduces its output on the same model and settings - the backbone for evaluation scoring and compliance re-checks |
| Embeddings on demand | Batch vectorization with order guarantee, feeding retrieval and memory planes without leaving the fleet |
| Model enrollment | Only an operator enrolls a model: the admin registry form/API records the metadata and the Storage weight artifact reference, verifies the referenced artifact exists, and emits the catalog event; the digest is re-verified on every load |
| Model retirement | An operator retires a model; an active model must be replaced first so a served definition is never deleted underneath callers, and retirement emits its own event |
| Activation swap | Switching the active model drains in-flight work first; a failed swap keeps the current model serving |
| Honest overload | When every generation slot is busy, callers receive a clear retry signal instead of queueing indefinitely - no unbounded waits |
| Sovereignty guarantee | No prompt, document fragment, or query leaves the deployment for any inference call |

## 4. Business Events (Outbound)

| Event | Fires when |
|---|---|
| `sentin8:infer:model:updated` | A model is enrolled, or the active pair changes |
| `sentin8:infer:model:deleted` | A model is retired and removed from the registry |

Inbound: none - the runtime is a leaf by design.

## 5. Business Rules & Invariants

1. Exactly one active generation model and one active embedding model serve
   the fleet at any time.
2. A model serves traffic only after its weights fully load and its
   integrity digest verifies.
3. Every response reports exact token counts (never estimates).
4. Tenant operators cannot enroll, activate, or delete models -
   that authority is platform-level.
5. A model swap never interrupts a conversation already being
   answered.
6. All generation happens on the operator's own compute; no
   inference call, weight, prompt, or vector transits an external
   service.

## 6. Target-User Roles & Use Cases

| Persona | What they do |
|---|---|
| Platform operator | Enrolls model artifacts, pins the active pair, watches admission and device posture |
| Tenant product owner | Builds assistants/agents knowing the AI plane can route to the native runtime - no vendor account, no external data flow |
| Vertical app end user | Uses AI features in the app; sees streamed answers with no external dependency |
| Compliance officer | Verifies residency and determinism claims against known in-fleet hardware |

## 7. KPIs / Success Criteria

- Inference availability independent of any external AI vendor.
- Zero prompt/data egress from the deployment for AI features.
- Stable answer latency under bounded concurrent load (honest
  backpressure, no runaway queueing).
- Token accounting accuracy (exact counts the budget plane can rely
  on).

## 8. Dependencies & Reliance on Other Services

- **Sentin8:AI** as the policy front door (authorization, budgets,
  moderation happen there first - the runtime trusts verified M2M
  callers).
- **Sentin8:Storage** for weight artifacts (fetch + digest verify).
- **Sentin8:Secrets** for nothing - the runtime holds no model
  credentials.
- **Sentin8:Bus / MemBus** for registry-change propagation.
- **Sentin8:Sys** audit ingest for admin actions.

## 9. Acceptance Criteria

1. A tenant conversation answered end-to-end by the native runtime -
   through the AI plane, with moderation, budgets, and traces
   applying unchanged.
2. Enrolling and activating a model through the admin UI (no direct
   SQL), with the swap visible to other services via the event.
3. Streaming a live answer to the user surface with a terminal frame
   carrying exact usage.
4. A compliance-verifiable statement: all AI inference for the
   feature ran in-fleet.

## 10. Open Business Questions

- Whether verticals will demand per-vertical fine-tuned model
  variants (adapter surfaces) - deferred until a vertical requests
  it.
- Cost attribution granularity when one model serves every
  environment (currently the AI plane attributes per-call by env -
  sufficient while the fleet is single-host).

