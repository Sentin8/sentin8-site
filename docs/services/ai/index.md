---
sidebar_position: 1
title: "Sentin8:AI - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-ai/edit/main/PRODUCT.md
---
# Sentin8:AI - Platform AI Capability Layer

AI with the same authorization discipline as everything else:
embeddings, chat, completions, and document ingestion behind Shield
scopes and tenant isolation. Per-env configuration, tenant-authored
knowledge bases, and audit on every call.

## Use cases

- **Semantic search** - embed documents per tenant; queries retrieve
  only that env's vectors.
- **Assistants** - chat surfaces in vertical apps (teller support,
  front-desk guest help) call the platform's AI through the BFF with
  user tokens.
- **Document intelligence** - ingestion pipelines chunk, embed, and
  index uploads from Sentin8:Storage.
- **Identity reading** - a chat message carries a photographed document (ID
  card, form) to a vision-capable model the tenant enrolled, and the model
  returns the fields as structured JSON; the image is never stored or logged.

## API surface

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/health` | GET | none |
| `/v1/embed` | POST | Shield `sentin8:ai:embed` |
| `/v1/chat` | POST | Shield `sentin8:ai:chat:write`; an image-bearing request also evaluates `sentin8:ai:vision:write` |
| `/v1/documents` | POST/GET | Shield `sentin8:ai:documents:write` |
| `/v1/documents/{id}` | DELETE | Shield `sentin8:ai:documents:write` |

