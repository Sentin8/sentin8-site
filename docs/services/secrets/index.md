---
sidebar_position: 1
title: "Sentin8:Secrets - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-secrets/edit/main/PRODUCT.md
---
# Sentin8:Secrets - Secret Reference Store & Resolver

The platform's zero-plaintext-secrets discipline, enforced: provider
tokens, OAuth client secrets, webhook signing keys, and private keys
are stored **by reference only**. Application tables carry pointers;
the values live here, versioned, rotatable, auditable.

## Use cases

- **Credential indirection** - a bank connection profile stores
  `secrets://provider-token/{id}`, never the token; the owner service
  resolves at call time behind its workload identity.
- **Rotation without migrations** - `POST /rotate` bumps the version
  and history; consumers pick the new value on next resolve. No
  database migration ever rewrites secrets.
- **Expiry hygiene** - scheduled sweeps flag expiring secrets before
  they strand integrations.
- **Soft-disable** - a compromised secret is disabled and resolves
  404-equivalent instantly, without deleting history.

## API surface

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/secrets/{name}` | PUT | Shield `secret:write` - create/upsert (version++) |
| `/v1/secrets` · `/v1/secrets/{name}` · `/history` | GET | Shield `secret:read` - metadata only |
| `/v1/secrets/{name}/rotate` | POST | Shield `secret:write` |
| `/v1/secrets/{name}` | DELETE | Shield `secret:admin` - soft-disable |

