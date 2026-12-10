---
sidebar_position: 1
title: "Sentin8:Infer - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-infer/edit/main/PRODUCT.md
---
# Sentin8:Infer - Product Definition

## What it is

The platform's model runtime: a service that performs AI inference -
text generation and embeddings - against operator-enrolled model
weights, in-process, entirely inside the deployment.

## What it replaces

The dependency on outside AI providers for platform AI features. The
AI policy plane (Sentin8:AI) keeps its provider abstraction - the
native runtime is simply the provider that lives in the fleet.

## Product pillars

- **Sovereignty by default.** Prompts, conversations, and retrieval
  never leave the deployment.
- **No vendor dependency.** AI features cannot be priced out or
  turned off by a third party.
- **Exact accounting.** The runtime tokenizes; token counts are
  facts, and budgets charge against facts.
- **Operator control.** Model choice, activation, and capacity are
  platform-admin actions, behind the platform's standard
  authorization and audit.

## Where it sits

- Consumers reach it only through the AI plane (which applies
  budgets, moderation, and tracing first) or the Dash admin
  surfaces.
- Weights arrive as storage artifacts; the runtime verifies
  integrity and loads them. No public model marketplaces, no
  outbound fetch of weights at runtime.

## Non-goals

- A public-facing model API (the platform's internal surface only).
- Tenant-selectable models per environment (fleet-global active
  pair; tenant routing stays in the AI plane).
- Training or fine-tuning (inference only; adapter loading is a
  deferred surface).

## API surface

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/health` | GET | none (captain probe) |
| `/v1/chat/completions` | POST | Shield `sentin8:infer:chat:write` |
| `/v1/embeddings` | POST | Shield `sentin8:infer:embeddings:write` |
| `/v1/models` | GET | Shield `sentin8:infer:model:read` |
| `/v1/admin/ui/{page}` | GET | env-admin + page scope |
| `/v1/admin/models` | POST/PUT/DELETE | Shield `sentin8:infer:model:write` |

The generation endpoint rides the OpenAI chat-completions wire (buffered
or streamed, with native tool calls and a terminal exact-usage frame);
the embeddings endpoint returns vectors in input order.

