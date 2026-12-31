---
title: "Sentin8:Infer - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-infer/edit/main/DESIGN.md
---
# Sentin8:Infer - Detailed Design Document

## 1. Scope & Context

Sentin8:Infer owns the platform's model runtime: loading and serving
operator-enrolled model weights in-process, AI inference (text
generation, buffered and streamed), embeddings, token accounting, and the
model registry that governs which pair (generation + embedding) is active
on the fleet.

- **Owns** (schema `infer`, database `sentin8`): `models` (the
  registry), `outbox` (DBX), `audit_journal` (DBX); the stream family
  `infer`.
- **Does NOT own**: AI policy (budgets, moderation, PII filters,
  prompt assets, provider routing, traces, costs - Sentin8:AI), model
  weight storage (Sentin8:Storage), secret material (Sentin8:Secrets),
  identity issuance (Sentin8:Auth), tenant model choice (the AI
  plane's provider rows), long-running scheduling (Sentin8:Cron).
- **Boundary with Sentin8:AI**: AI is the policy plane and the only
  authorized caller of the inference endpoints in production; the
  runtime never reads AI's tables and AI never reads `infer` tables -
  the edge is the OpenAI-compatible HTTP surface over the fleet's
  mTLS plane, exactly the shape every external provider already has.

### System Context (C4 L1)

```mermaid
graph TD
    subgraph platform["Sentin8 platform"]
        AI["Sentin8:AI<br/>policy plane"]
        INFER["Sentin8:Infer<br/>model runtime"]
        ST["Sentin8:Storage"]
        AUTH["Sentin8:Auth"]
        BUS["Sentin8:Bus"]
        SYS["Sentin8:Sys"]
    end
    OP["Operator<br/>(model enrollment)"]
    VERT["Vertical apps<br/>(user tokens via BFF)"]

    VERT -- "generation / embeddings / agent turns<br/>(AI applies policy first)" --> AI
    AI -- "M2M cert-bound<br/>POST /v1/chat/completions, /v1/embeddings" --> INFER
    OP -- "Dash admin SDUI<br/>model registry pages" --> INFER
    INFER -- "fetch weight artifact (sha256-verified)" --> ST
    INFER -- "verify bearer / Shield" --> AUTH
    INFER -- "model registry events (outbox)" --> BUS
    INFER -- "audit journal push" --> SYS
```

### Container View (C4 L2)

```mermaid
graph TD
    subgraph INFER["sentin8:infer (one binary)"]
        subgraph api["API layer"]
            R["routes()<br/>Shell-mounted router"]
            WIRE["wire DTOs + validation<br/>wire.rs / embeddings DTOs"]
        end
        subgraph domain["Domain"]
            REG["registry.rs<br/>ModelRegistry snapshot"]
            PIPE["pipeline.rs<br/>prompt template render, tool-call parse"]
            EPIPE["embed_pipeline.rs<br/>batch, normalize"]
        end
        subgraph engine["Engine"]
            ENG["engine.rs<br/>Engine + SlotQueue"]
            WORK["model worker<br/>per loaded model"]
            TOK["tokenizer.rs"]
            SAMP["sampler.rs<br/>seeded, reproducible"]
        end
        subgraph store["Storage"]
            POOL["capped PG pool"]
            OUT["infer.outbox relay"]
        end
    end
    R --> WIRE --> PIPE & EPIPE
    PIPE & EPIPE --> ENG
    ENG --> WORK --> TOK & SAMP
    REG --> POOL
    WIRE -- "audit rows" --> POOL
    POOL --> OUT
```

## 2. Runtime Architecture

The shared workload and exposure registries use the `sdk-v1.0.13` client
lifecycle: one certificate-presenting Valkey client is retained across the
30-second TTL refreshes. A failed read drops the client and preserves the last
snapshot; the next tick reconnects. Infer therefore performs no TLS client
construction on successful idle refreshes.

Boot order: connect pool (capped, `sentin8_config::pg_pool`) -> apply
`sql/init.sql` -> boot-load the registry snapshot -> load the active
generation + embedding models (weights resident for the process lifetime)
-> select the device -> serve.

- **Device selection is boot-time and honest.** The engine asks the
  device layer what the build supports (CPU always; an accelerator
  path only when compiled in) and what the host exposes. No handler,
  pipeline, or table names a device. `/v1/health` reports the
  selected device, whether the host has an accelerator selected, and
  whether the BINARY carries an accelerator backend at all
  (`build_supports_accel`) - an operator can see the runtime's exact
  posture. A build with no accelerator support runs the same wire
  contract on the CPU path: the fleet never depends on specific
  hardware.
- **The GPU is picked up automatically when present.** Selection tried
  by CREATING the device: `Device::new_cuda(0)` (then Metal) is the true
  presence probe (candle's `cuda_is_available` only mirrors the compiled
  feature, not a live GPU), and any failure falls through to the CPU
  baseline without a boot failure. A CUDA-compiled binary therefore still
  boots on a GPU-less host - cudarc loads the driver with `dlopen` at
  runtime, so the create attempt returns `Err` and the service serves on
  CPU. Move the same binary to a host with a GPU and it selects CUDA and
  reports `accelerated: true` with no rebuild.
- **Acceleration is a build choice; the default build is CPU-portable.**
  The `cuda` / `metal` backends are opt-in cargo features (the default
  build compiles none). Building the CUDA backend needs ONLY the NVIDIA
  toolkit on the BUILD host - `nvcc` plus the CUDA headers/libraries
  (`cudarc`'s build script runs `nvcc --version`; `candle-kernels`
  compiles the `.cu` kernels). The build is a plain feature flag:

  ```sh
  # inside the service repo (or via the group target below)
  make build CUDA=1            # == cargo build --features cuda
  # from the group root - builds ONLY infer with the CUDA backend
  make build-infer-cuda        # plain `make build`/`build-one` stays
                               # feature-free and portable
  ```

  No Python, no separate inference server, no runtime service: the
  backend is native code compiled into this binary. The build host needs
  the toolkit; the RUN host needs only the driver (already required by
  any GPU node). The toolkit root is discovered, never hardcoded:
  `CUDA_HOME`, else `nvcc` on `PATH`, else the `/usr/local/cuda` symlink.
- **A backend feature enables the WHOLE candle stack, not only
  `candle-core`.** candle's nn ops (rms-norm, layer-norm, softmax,
  silu, rope) live in `candle-nn` behind THAT crate's own `cuda` feature
  and the quantized transformers in `candle-transformers` behind its
  `cuda` feature. Enabling only `candle-core/cuda` produces a binary that
  boots on CUDA and then fails at the first forward with "no cuda
  implementation for rms-norm" (candle's custom-op default) - the device
  probes fine, so the fault only appears on the first generation. The
  service's `cuda` feature therefore fans out to all three
  (`candle-core/cuda`, `candle-nn/cuda`, `candle-transformers/cuda`) and
  `metal` likewise; a feature-wiring regression is caught by the CUDA
  smoke test in §9.
- **The toolkit version is pinned for cudarc's gate.** cudarc's build
  script maps `nvcc --version` to a small supported-version table and
  refuses an unknown one (observed: toolkit 13.5 rejected while cudarc
  0.19 knows up to 13.4, though the runtime libraries are ABI-compatible
  across the 13.x line). The build targets therefore set
  `CUDARC_CUDA_VERSION` to the newest version cudarc lists (13.4 -> env
  value `13040`), which cudarc reads BEFORE its toolkit auto-detection;
  a host on an explicitly-listed toolkit can override the variable. The
  device the kernel compiles for is detected from the GPU (the 4090's
  SM 8.9 -> `compute_89`), so the pinned version affects only cudarc's
  link-search naming, not the generated code.
- **Model families are metadata-driven.** A registry row carries the
  family; the loader maps family to a tensor-layout loader plus the
  artifact's own tokenizer and prompt template files. A new supported
  family is a loader registration plus a registry row - never a
  per-model branch in a handler, and an unknown family fails the load
  with a reason.
- **Weights are resident.** The active pair loads at boot; a registry
  activation swap (operator action) emits the model event, the
  service reloads the newly active model in a worker task and drains
  in-flight generations before swapping the pointer - a swap never
  kills a live request.

### Request lifecycle: generation (the 8-step pipeline)

```mermaid
sequenceDiagram
    autonumber
    participant AI as Sentin8:AI (M2M)
    participant W as wire layer
    participant SH as Shield
    participant P as generation pipeline
    participant E as engine queue
    participant WK as model worker
    W->>W: extract bearer, verify (issuer/sig/exp/aud/token_tp)
    W->>W: resolve tenant from claims (reject unresolvable)
    W->>SH: authorize sentin8:infer:chat:write (live roles)
    W->>W: set RLS context on this connection
    W->>P: render prompt template + tokenize (input cap check)
    P->>E: admit (slot free?) else 429 + Retry-After
    E->>WK: generate loop: sample -> detokenize -> delta
    loop stream mode
        WK-->>AI: SSE delta frame
    end
    WK-->>AI: terminal frame (exact usage, finish_reason)
    W->>W: audit journal row (same connection batch)
    alt cap/deadline trip
        WK-->>AI: terminal frame with finish_reason=length + reason
    end
```

### Request lifecycle: embeddings

Same pipeline to the scope gate
(`sentin8:infer:embeddings:write`); the embed pipeline batches
inputs, caps total input tokens, runs the pooling model, L2-normalizes
vectors, and returns them in input order (the order invariant the AI
plane's adapter already asserts).

## 3. Data Model

```mermaid
erDiagram
    MODELS {
        uuid id PK
        text name UK "served name"
        text family "loader key"
        text quantization "q4_0|q4_1|q4_k|q5_0|q5_1|q5_k|q6_k|q8_0|f16|f32"
        int context_length
        int embedding_dims "null for generation models"
        text storage_ref "Sentin8:Storage object (weights)"
        text tokenizer_ref "Sentin8:Storage object (tokenizer.json)"
        text config_ref "Sentin8:Storage object (tokenizer_config.json); chat models only"
        text sha256 "weights artifact digest"
        text status "active_chat|active_embedding|available|retired"
        timestamptz created_at
        timestamptz updated_at
    }
    OUTBOX {
        uuid id PK
        text event_type
        jsonb payload
        timestamptz created_at
    }
    AUDIT_JOURNAL {
        uuid id PK
        text actor_id
        text action
        jsonb details
        timestamptz created_at
    }
```

- **`infer.models` is platform-scoped, not tenant-scoped.** Model
  weights are fleet-global (a GB-scale artifact cannot be per-env);
  there are no tenant rows in the schema, so RLS applies with the
  platform tier: the service sets the platform context, and the
  admin write endpoints require `sentin8:infer:model:write` plus the
  platform-admin flag (`AuthContext::is_platform_admin()`, the
  `sentin8:sys:admin` marker) - a tenant operator cannot enroll,
  activate, or delete models. This is the explicit RLS justification:
  one platform table, zero tenant tables.
- **Three artifact references, one digest.** A row names the weights
  (`storage_ref`, digest `sha256`), the tokenizer (`tokenizer_ref`),
  and for chat families the tokenizer config (`config_ref`) that
  carries the chat template. All three are `Sentin8:Storage` object
  references in the platform env; the runtime fetches them at load and
  verifies the weights digest before any tensor enters memory.
- **`status` carries the active pair** (`active_chat` /
  `active_embedding` enforceable via partial unique indexes: at most
  one of each). `available` rows are loadable; `retired` rows are
  history. The active-pair transition is the operator's swap
  surface.
- **Secrets**: none. The service holds no model credentials (weights
  are storage objects, callers are verified M2M) - no
  secret-reference columns exist because there is nothing to
  reference.

## 4. API Surface

| Endpoint | Method | Audience | Gate |
|---|---|---|---|
| `/v1/chat/completions` | POST | Sentin8:AI (M2M cert-bound) | `sentin8:infer:chat:write` |
| `/v1/embeddings` | POST | Sentin8:AI (M2M cert-bound) | `sentin8:infer:embeddings:write` |
| `/v1/models` | GET | internal callers | `sentin8:infer:model:read` |
| `/v1/health` | GET | captain probe | none |
| `/v1/admin/ui/{page}` | GET | Dash SDUI | env-admin + page scope |
| `/v1/admin/models` | POST | operator model registry (enroll) | `sentin8:infer:model:write` + platform admin |
| `/v1/admin/models/{name}` | PUT/DELETE | operator model registry (update / retire) | `sentin8:infer:model:write` + platform admin |
| `/v1/admin/models/{name}/delete` | POST | SDUI alias of `DELETE /v1/admin/models/{name}` | `sentin8:infer:model:write` + platform admin |
| `/v1/admin/models/{name}/activate` | POST | operator activation swap | `sentin8:infer:model:write` + platform admin |

### Model enrollment and retirement

```mermaid
sequenceDiagram
    participant OP as Operator (Dash SDUI / CLI)
    participant INF as sentin8:infer
    participant DB as infer.models
    participant ST as Sentin8:Storage
    participant BUS as Sentin8:Bus
    participant SYS as Sentin8:Sys (audit)
    OP->>INF: POST /v1/admin/models {name, family, quantization, context_length, storage_ref, tokenizer_ref, config_ref, sha256}
    INF->>INF: verify + Shield sentin8:infer:model:write
    INF->>INF: is_platform_admin() gate
    INF->>ST: head(storage_ref) existence check
    alt artifact missing or invalid metadata
        INF-->>OP: 422 naming the field / missing object
    else valid
        INF->>DB: INSERT status='available' (one tx)
        INF->>BUS: outbox sentin8:infer:model:updated
        INF->>SYS: audit_journal row (Create)
        INF->>INF: refresh in-memory registry snapshot
        INF-->>OP: 200 model record
    end
    OP->>INF: POST /v1/admin/models/{name}/activate
    INF->>INF: load + verify sha256, then DB pair transition + swap
    OP->>INF: DELETE /v1/admin/models/{name}
    INF->>DB: DELETE or status='retired' (active seat refused)
    INF->>BUS: outbox sentin8:infer:model:deleted
    INF->>SYS: audit_journal row (Delete)
    INF-->>OP: 204
```

- **Enroll validates before it writes.** `family` must be a supported
  loader key (`llama` | `qwen2` | `bert`), `quantization` one of the
  schema set, `context_length > 0`, `sha256` 64 lowercase hex digits,
  and the names non-empty. A chat family (`llama` | `qwen2`) requires
  `config_ref` (the chat template); a `bert` row requires
  `embedding_dims`. The weights object must exist in the platform
  env's Storage namespace - an enroll never records a dangling row.
- **Retire refuses the active seat.** Deleting a row that currently
  holds `active_chat` / `active_embedding` is a 409: the operator must
  activate a replacement (or another model) first, so the runtime
  never serves a deleted definition. A non-active row is deleted
  outright and the registry snapshot is refreshed in the same
  request.
- **One transaction, one event.** The row change, its outbox event
  (`sentin8:infer:model:updated` for enroll/update/activate,
  `sentin8:infer:model:deleted` for delete) and the `infer.audit_journal`
  row commit together or not at all; a failed event write rolls the
  registry change back.
- **Admin UI**: the `models` page lists the registry with row actions
  `Activate` and `Retire`, and a page action links `models/new` whose
  form submits to `/v1/admin/models`. Row identifiers are the model
  name (the served name is the registry's natural key).

Wire contract: the OpenAI chat-completions surface (`messages`,
`tools`, `tool_choice`, `temperature`, `max_tokens`, `seed`,
`stream`, `stream_options.include_usage`, response
`choices[].message.tool_calls[]`, `finish_reason`, `usage`) and the
embeddings surface (`input[]`, response `data[].embedding` in input
order). The AI plane's `InferAdapter` is the client - zero new client
code in the AI plane beyond the provider row.

**This surface is stateless by contract, and stays that way.** A
multi-turn conversation, a `previous_response_id`, or any other
stateful chat contract is served by Sentin8:AI (`/v1/responses`, ai
DESIGN.md §4.14), which resolves history against its own tables and
hands this runtime a complete, flattened message list per call. The
runtime holds no tenant rows and never learns that a request is part of
a conversation.

**Events emitted** (outbox -> Bus, family `infer`):
`sentin8:infer:model:updated`, `sentin8:infer:model:deleted` - consumed
by Sentin8:AI's MemBus refresh so the route cache's model metadata
stays current. **Events consumed**: none (the runtime is a leaf).

### The provider edge from Sentin8:AI

```mermaid
sequenceDiagram
    autonumber
    participant U as Vertical app (user token)
    participant B as BFF
    participant A as Sentin8:AI
    participant RC as route cache (env, provider)
    participant I as Sentin8:Infer

    U->>B: POST /proxy/ai/v1/conversations/{id}/turns
    B->>A: delegated token
    A->>A: budget gate, moderation, context assembly
    A->>RC: resolve "infer" route (env row, else platform row)
    alt no route
        A-->>U: 422 naming the env
    end
    A->>I: POST /v1/chat/completions (M2M cert-bound)
    I-->>A: content + tool_calls + exact usage
    A->>A: output moderation, trace, budget charge
    A-->>U: answer
    A-->>U: SSE sentin8:ai:turn:delta frames (stream mode)
```

- The `infer` provider row's `base_url` derives from
  `SENTIN8_DOMAIN` at runtime like every platform URL
  (`https://infer.ops.sys.{domain}`) - never a literal.
- The `infer` row needs no credential material: the call is
  cert-bound M2M and the wire layer accepts the workload certificate
  identity. The `credential_ref` column stays populated with an inert
  platform reference (the row is an AI-plane routing fact, not a
  secret holder).

## 5. Cross-Cutting Concerns

- **Authentication**: the standard 8-step pipeline; the production
  caller is the AI workload certificate; Dash admin calls carry user
  delegated tokens.
- **Idempotency**: generation is stateless; the request envelope may
  carry an `idempotency_key` that dedupes within a short window
  (Valkey) - the AI plane already mints one per turn.
- **Rate limiting / backpressure**: the slot queue IS the limit -
  bounded in-flight per device (default 4, operator-tunable), 429 +
  `Retry-After` beyond. No Valkey window needed: the queue is local
  truth.
- **Tenant resolution**: inference requests are env-attributed for
  metrics only - the runtime holds no tenant data, so RLS is the
  platform tier.
- **The provider edge identity**: Sentin8:AI's outbound provider calls
  present the `ai-proxy` workload certificate - a cert-presenting
  HTTP client built once at AI boot from the same certificate the
  Storage and Flow clients ride, and threaded into the `infer`
  provider adapter (`ai-proxy` holds `sentin8:infer:chat:write` +
  `sentin8:infer:embeddings:write` in its enrollment grants). The
  adapter is the OpenAI wire shape against this service's URL.
- **Audit**: journal rows for admin mutations (model enroll,
  activation swap, delete) written through the shared
  `sentin8::audit::journal_insert` contract in the mutation
  transaction and pushed through Sys's ingest API; inference calls
  are accounted by the AI plane's traces (the runtime reports exact
  usage, the policy plane charges budgets).
- **TLS posture**: in-process termination via `sentin8-tls`
  (post-quantum exclusive), like every platform service.
- **Graceful drain**: `upgrade-instance` drain closes the slot queue
  to admissions, finishes in-flight generations, flushes the outbox
  relay, exits.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A["weight fetch at boot"] -->|missing / digest mismatch| F["fail boot: name model + expected sha256"]
    A -->|ok| L["load + pin"]
    SW["activation swap"] -->|new model load fails| SWR["keep current active model, surface error on admin surface, emit no event"]
    SW -->|ok| SWP["drain slots, swap pointer, emit model:updated"]
    Q["slot queue full"] --> R429["429 + Retry-After (caller-side backoff)"]
    GEN["in-flight generation"] -->|client disconnect| ABRT["abort channel cancels work, slot freed"]
    GEN -->|deadline / max_tokens| CAP["terminal frame finish_reason=length, slot freed"]
    CRASH["process crash mid-generation"] --> CALLER["AI plane retry/fallback chain (existing ProviderRouter semantics)"]
    EVFAIL["outbox relay down"] --> RETRY["retry with backoff (existing DBX relay), event lands when Bus returns"]
```

- **A failed model load fails the boot** (no active generation model means
  the service must not serve): the process exits with the model name
  and expected digest - captain restarts with backoff, the fleet
  stays honest rather than serving 500s.
- **Crash mid-generation loses only that call**: the AI plane's
  retry/fallback semantics (transient classification on connection
  loss) already cover the recovery path - the runtime is a leaf, no
  durable state exists beyond the registry.
- **Storage outage at boot** = fail boot. Storage outage at swap =
  keep current model, admin error, no event.

## 7. Concurrency & Performance Model

```mermaid
graph LR
    subgraph tasks["tokio task layout"]
        HTTP["axum workers (Shell)"]
        Q["SlotQueue<br/>bounded semaphore, admits or 429s"]
        W1["model worker (generation)"]
        W2["model worker (embeddings)"]
        RELAY["outbox relay loop"]
        MBUS["MemBus listener<br/>(registry snapshot refresh)"]
    end
    HTTP --> Q --> W1 & W2
    POOL["capped PG pool (3 conns)"] --> RELAY
    MBUS -- "invalidate -> snapshot reload" --> POOL
```

- One worker task per loaded model; generation runs on blocking
  threads (the engine is compute-bound) bridged through a channel -
  the async runtime never stalls on a forward pass.
- Streaming deltas are pushed from the worker channel to the SSE
  response as produced; the abort channel propagates client
  disconnects to the worker.
- Hot path carries zero DB I/O: a completion request touches no
  tables (registry snapshot is in-memory; usage is reported, not
  stored).
- Backpressure is admission-based: the queue bounds concurrent
  generations; queue depth and slot occupancy are health metrics.

## 8. Invariants, Insecure-Defaults Rejected

1. Exactly one `active_chat` and one `active_embedding` row may
   exist; partial unique indexes enforce it.
2. A served model is always fully loaded before it accepts requests
   (the pointer swap happens after load + drain).
3. Artifact sha256 is verified before load, every load - a mismatched
   artifact never enters memory.
4. Token accounting is exact (the runtime tokenizes), never estimated.
5. No request path performs DB I/O for generation; DB is registry and
   audit only.
6. A model swap never aborts an in-flight generation.
7. The CPU device path is always present; no build, table, or handler
   requires an accelerator. A default build compiles no accelerator
   backend; a CUDA/Metal build still boots and serves on CPU where no
   device is present (`build_supports_accel` reports the binary's
   capability honestly, independent of the host).
8. No tenant operator can enroll, activate, or delete a model
   (platform-scoped admin gate: `sentin8:infer:model:write` plus the
   `sentin8:sys:admin` platform-admin marker).
9. Rejected defaults: no "estimate when tokenizer missing" fallback
   (the artifact must carry its tokenizer), no unbounded queue (429 is
   honest), no plaintext weight caching outside the process (weights
   stream from Storage, verified on each load).
10. A registry row never references a missing artifact (enroll checks
    the Storage object before insert) and the active seat is never
    deleted (retire refuses an active row).
11. **Every thread that touches a CUDA tensor binds the CUDA context to
    itself first.** A CUDA context is thread-bound and cudarc's
    `CudaSlice::drop` frees device memory WITHOUT binding the context,
    recording a sticky `CUDA_ERROR_INVALID_CONTEXT` on the context that
    the next `check_err` surfaces. Because generation runs on a thread
    spawned per request (`infer-gen`) and embeddings on a
    `spawn_blocking` pool thread, an unbound tensor drop poisons the
    NEXT request: observed live as an alternating ok/fail pattern (every
    other completion answered 0 tokens with the error in the log).
    `device::bind_thread(&device)` calls `CudaContext::bind_to_thread()`
    and every generation/embed task calls it before touching any tensor
    (and again after releasing a lock so a drop from a stale owner still
    has a context bound). Skipped on CPU - the call is a no-op there.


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
    U["Unit - pure seams<br/>template render, sampler seeding,<br/>tool-call parse, wire validation,<br/>digest verify"]
    I["Integration - runtime-skip<br/>wire round-trips on a tiny test model,<br/>slot-queue 429s, drain completes,<br/>registry swap keep-old-on-failure,<br/>RLS: tenant token cannot admin"]
    E["E2E - UI-only through BFF<br/>admin model pages,<br/>a turn answered by the native provider"]
    U --> I --> E
```

- A tiny deterministic test model (synthetic weights, fixed vocab,
   written by candle's GGUF writer) rides the test fixtures so
   integration tests exercise the real engine path without a multi-GB
   download. The live operator artifact is a real instruct model,
   provisioned through the same enroll endpoint (never committed to
   git).
- **Operator reference model and accelerator posture.** The reference
   deployment enrolls `Qwen2.5-14B-Instruct` (`qwen2` family,
   `Q4_K_M` quantization, 16K declared context) - it fits a 24 GB GPU
   with headroom for candle's F32 token-embedding dequantization and
   KV cache. The runtime is accelerator-agnostic (invariant 7): a
   `make build-infer-cuda` binary selects CUDA when a present,
   device-verified GPU is found and otherwise serves the same model on
   the CPU baseline; the same model row stays valid across both. An
   artifact larger than the default Storage object cap requires the
   storage service's `SENTIN8_STORAGE_MAX_OBJECT_BYTES` to be raised (a
   deployment knob, not a runtime change).
- E2E stays UI-only: provisioning through Dash, inference observed
   through an AI conversation - no direct SQL, no auth bypass.

## 10. Open Questions

- Continuous batching across admitted slots (wire contract is ready;
   the admission seam is where it would land).
- Multi-host serving of one family (registry + event design already
   separates placement from activation, so a placement column could
   land without a schema break - deferred until the single-host
   target state is exercised).
- LoRA adapters per vertical (the artifact loader shape admits it;
   no registry surface until a vertical demands it).

