---
title: "Sentin8:Keys - Business rules (BRD)"
sidebar_label: "Business rules (BRD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-keys/edit/main/BUSINESS.md
---
<!--
SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
SPDX-FileCopyrightText: Copyright Contributors to the Sentin8:Keys
SPDX-License-Identifier: Apache-2.0
-->

# Sentin8:Keys - Business Requirements & Functionality

> Audience: product owners and business analysts. See [architecture](/docs/reference/keys/overview)
> and [detailed design](design).

## 1. Business Purpose

Sentin8:Keys is the controlled place where a product's protocol key signs.
It delivers:

- **Authority signatures for product protocols** - a product service asks
  the boundary to sign the canonical bytes of an operation and its own
  verifier accepts only a valid ML-DSA-65 signature from the registered key.
- **No key in the product** - the private key is created inside the boundary,
  sealed with AES-256-GCM under the deployment master key, and never stored,
  logged or returned by a product service.
- **Immediate revocation** - a rotated or compromised key refuses the next
  signature request and stays revoked after a restart.
- **An auditable signing record** - every key creation, revocation and
  signature request lands an audit row with the acting identity and the key.

## 2. Business Scope

| # | Capability | What the business gets |
|---|---|---|
| 1 | Key registration | A protocol key registered by role and label; only the public verifying key is published |
| 2 | Signature production | One ML-DSA-65 signature over the exact canonical bytes supplied |
| 3 | Signature verification | A caller can verify a signature against the registered public key |
| 4 | Role separation | Each key carries one product-chosen role label, recorded and audited |
| 5 | Revocation | A revoked key refuses signatures immediately and survives restart |
| 6 | Key inspection | Operators see key identity, role, label, public key and status, never the secret |
| 7 | Tenant isolation | A tenant cannot list, sign with or revoke another tenant's key |
| 8 | Sealed custody | Key material is unreadable from a database dump alone |

**What the service does NOT own**

| Out of scope | Owner |
|---|---|
| What a signature means in a product protocol | The product's own validator |
| Building canonical operation bytes | The product and its SDK |
| Approval policy for key creation or rotation | The product's operator roles |
| Document e-signature ceremonies | Sentin8:Sign |
| Secret value storage for other credentials | Sentin8:Secrets by reference |
| Post-quantum TLS certificates | Sentin8:ACME and Sentin8:TLS |

## 3. Business Capabilities

| Capability | Business rule |
|---|---|
| Register a key | Record role, label and public verifying key; the private key stays inside the boundary and is never returned |
| Sign bytes | Return one ML-DSA-65 signature over the exact bytes supplied after validating message bounds |
| Verify a signature | Compare a supplied signature with the registered public key for the supplied bytes |
| Refuse a revoked key | A revoked key returns a conflict and never signs again |
| Keep tenants apart | Keys belong to one tenant and are invisible to another |
| Fail closed | Missing or invalid master key or unreadable key material is an error, never a silent signature |
| Record who acted | Every key creation, revocation and signature request is audited with the acting identity |

## 4. Business Events

| Event | Fires when |
|---|---|
| `sentin8:keys:key:created` | A protocol key is registered |
| `sentin8:keys:key:revoked` | A protocol key is revoked |

**Inbound (consumed):**

| Event | Purpose |
|---|---|
| `sentin8:sys:service:updated` | Environment initialization at enrollment |

A signature request is recorded in the audit journal; it is not broadcast as
an event. Outbox rows commit in the same transaction as the domain change and
the shell relay publishes them to Sentin8:Bus with the row id as the produce
key.

## 5. Business Rules & Invariants

1. No private key appears in a product's table, configuration file, log or
   artifact; it is held only as sealed material inside this boundary.
2. Every signature is post-quantum (ML-DSA-65) with no classical fallback.
3. A caller receives a signature, never key material.
4. A revoked key refuses every signature, including after a restart.
5. Each key belongs to one role label and one tenant.
6. Missing or unreadable key material, or a missing master key, fails closed.
7. The message a key signs is exactly the bytes supplied; the boundary never
   rewrites, prefixes or canonicalizes it.
8. Every key creation, revocation and signature request is audited with the
   acting identity.

## 6. Target-User Roles & Use Cases

| Persona | What they do |
|---|---|
| Product service operator | Register a protocol key by role and label; revoke a rotated key |
| Product workload | Ask the boundary to sign an operation or vote's canonical bytes |
| Security operations | Review registered keys and revocations and confirm no secret left the boundary |
| Compliance officer | Confirm signing authority was separated by role and retained in the audit trail |
| Product end user | Cause an action that is signed on their behalf without holding a key in a browser |

## 7. KPIs & Success Criteria

| KPI | Measure |
|---|---|
| No leaked material | Zero private keys in any table column, log, event or response |
| Fail-closed signing | Every signing refusal is an explicit error with no partial signature |
| Revocation latency | A revoked key is refused on its very next signing request |
| Role separation | Every registered key carries a product-chosen role label that is audited |
| Audit completeness | Every key creation, revocation and signature request has an audit row |

The service does not claim a signing throughput figure before measurement.

## 8. Dependencies

| Dependency | What the business relies on |
|---|---|
| Sentin8:Auth and Shield | Operator and workload authorization and tenant resolution |
| Sentin8:Bus | Durable notification of key creation and revocation |
| Sentin8:Sys | Audit ingest |
| Sentin8:BFF | Operator access with the browser session |
| Deployment master key | Sealing and opening key material |
| Product services | They verify signatures against the registered public key |

## 9. Acceptance Criteria

1. Registering a key returns its ML-DSA-65 public key and never its private
   key; the private key appears in no table column, log or event.
2. A signature produced by the boundary verifies under the registered public
   key for the exact bytes supplied and fails for any altered byte.
3. A revoked key is refused on the next signing request and stays refused
   after a restart.
4. A caller presenting another tenant's key identity is refused.
5. An empty, oversized or malformed message is refused before any key use.
6. A missing or invalid master key refuses key creation and signing rather
   than writing or opening unsealed material.
7. Every key creation, revocation and signature request has an audit row with
   the acting identity.

## 10. Open Business Questions

Which external key-management or HSM provider does an enterprise deployment
require, and what attestation does it return per signature? Who approves key
creation and rotation for a product protocol, and is dual approval required?
How long should a superseded public key remain published for verifiers that
check older signatures?

