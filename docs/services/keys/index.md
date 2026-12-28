---
sidebar_position: 1
title: "Sentin8:Keys - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-keys/edit/main/PRODUCT.md
---
<!--
SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
SPDX-FileCopyrightText: Copyright Contributors to the Sentin8:Keys
SPDX-License-Identifier: Apache-2.0
-->

# Sentin8:Keys - Protocol Signing-Key Boundary

The platform's signing boundary for product protocol keys. A product registers a key by role and label, gets only the post-quantum public key back, and asks the boundary to sign exact canonical bytes. The private key stays inside the boundary, sealed at rest, and a caller never receives it.

## Use cases

- **Protocol operation authority** - a product's service asks the boundary to sign the canonical bytes of an operation or a vote; the product's own verifier checks the returned ML-DSA-65 signature against the registered public key.
- **Key registration by role** - each key carries one role label chosen by the product (for example a validator, an issuing authority, a reserve authority or a holder); the label is recorded and audited, and the boundary does not interpret it.
- **Custody without a key in a service** - no application table, configuration file, log or artifact holds the private key; the database holds the public key and the sealed material, opened only with the deployment master key.
- **Immediate revocation** - a revoked key refuses every signature from the next request, and a restart does not restore it.
- **Operator review** - an administrator lists registered keys, their role, label and public key, and revokes a key through the platform admin surface.

## How it sits in the platform

Sentin8:Secrets stores and resolves secret values by reference; it is the reference plane and deliberately not a signing oracle. Sentin8:Sign runs document e-signature ceremonies over a trust-service provider; it does not sign arbitrary protocol bytes. Sentin8:Keys is the third piece: a narrow, tenant-scoped boundary that owns protocol signing keys and answers one question - sign these exact bytes under this key reference.

The boundary is reached by a platform workload over its enrolled certificate or by an operator over a bearer token through Sentin8:BFF. It calls no product service and no service calls it on a product request path unless that product chooses to; the boundary itself serves from its own database and master key.

## API surface

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/health` | GET | none |
| `/v1/keys` | GET | Shield `sentin8:keys:key:read` |
| `/v1/keys` | POST | Shield `sentin8:keys:key:write` |
| `/v1/keys/{id}` | GET | Shield `sentin8:keys:key:read` |
| `/v1/keys/{id}/revoke` | POST | Shield `sentin8:keys:key:write` |
| `/v1/signatures` | POST | Shield `sentin8:keys:signature:write` |
| `/v1/keys/verify` | POST | Shield `sentin8:keys:key:read` |

## Guarantees

- A signature is ML-DSA-65 exclusively, over exactly the bytes the caller supplied, with no classical fallback and no rewriting of the message.
- The private key never leaves the boundary: no response, table column, log line or event carries it.
- A revoked key signs nothing again, including after a restart.
- Key material is sealed with AES-256-GCM under the deployment master key; a missing or wrong master key fails closed rather than opening the material.
- One tenant's keys are never visible or usable from another tenant's context, enforced by database row-level security.
- Every key creation, revocation and signature request lands an audit row in the same transaction as the effect.

