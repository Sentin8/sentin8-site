---
title: "Sentin8:SMS - Business rules (BRD)"
sidebar_label: "Business rules (BRD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-sms/edit/main/BUSINESS.md
---
# Sentin8:SMS - Business Requirements & Functionality

> Audience: product owners, business analysts, and anyone evaluating
> what Sentin8:SMS **does for the business**. For architecture read
> `README.md`; for wire-level detail read `DESIGN.md`.

## 1. Business Purpose

Sentin8:SMS is the platform's **self-hosted SMS delivery service**. It turns
"send this message to this phone number" into a durable, observable SMS
transaction over a GSM modem the operator owns:

- **SMS without a carrier account.** A USB GSM modem or a serial-over-TCP
  bridge is the transport. The operator supplies the SIM; the platform
  supplies the queue, the protocol handling, and the retry discipline.
- **One SMS adapter for every product.** Verification codes, alerts, and
  notifications from any service reach the `sms` channel through
  Sentin8:Post and this provider; no product builds its own modem script.
- **Messages are never silently lost.** Every message is durable before the
  modem is touched, is retried on a predictable curve, and has a terminal
  state the operator can inspect.
- **Inbound SMS is a platform event.** A reply sent to the modem's number is
  stored in the owning environment and emitted on the Bus, so a product can
  react (for example, an inbound confirmation or a STOP reply) without
  polling the SIM.

## 2. Business Scope (What the Service Provides)

| Area | Capabilities |
|---|---|
| Modem registry | Register, edit, enable/disable, and probe GSM modems per environment; USB serial or TCP AT bridge; host locality for USB devices |
| Outbound SMS | Enqueue a message (E.164 destination, body, optional sender), automatic GSM 7-bit / UCS-2 encoding, multipart split, idempotent submit, durable queue, retry curve, DLQ |
| Delivery confirmation | Status-report correlation per part (`sent` → `delivered` / `failed` / `unknown`), configurable report deadline |
| Inbound SMS | `+CMTI` / `+CDSI` handling, stored-message recovery scan, multipart reassembly, dedupe, per-environment storage |
| Message history | Read outbound and inbound messages for the environment; outbound detail with per-part references |
| Events | `sentin8:sms:message:sent/delivered/failed/received` - payload-complete so consumers never call back |
| Health and diagnostics | Per-modem health (signal, SIM registration, last error, last probe) surfaced through the operator surface |
| Retention | Configurable sweep pruning terminal outbound rows and inbound rows past the retention window |
| Admin | SDUI admin UI (overview, modems, inbound, outbound, settings) + Shield policy administration |
| Audit | Modem mutations and message state transitions journaled locally + spilled to the platform audit surface |
| Fleet identity | The service reports its own version and build on every health check, so the operator sees exactly which binary is running and can drain it before an upgrade |

### What the service does NOT own (business boundary)

| Out of scope | Owner |
|---|---|
| Message content, templates, preferences, channel selection | Sentin8:Post |
| Deciding that an SMS should be sent | The producing service, via Post |
| User identity and tokens | Sentin8:Auth |
| Modem PIN custody | Sentin8:Secrets (by reference, resolved at session init) |
| SIM plan, carrier account, sender registration | The operator |
| Hostname / tenant truth | Sentin8:Sys |
| Authorization decisions | Shield (Sentin8:Policy) |

## 3. Business Capabilities

| Capability | Business rule |
|---|---|
| Enqueue an SMS | A message is accepted only for an enabled modem in the caller's environment; a message with no enabled modem is refused (503), never silently dropped |
| Idempotent submit | A repeated submission with the same idempotency key returns the existing message and never sends twice |
| Encoding | GSM 7-bit when the body is in the GSM alphabet; UCS-2 when it is not; messages over one part are split with a UDH reference and reassembled by the recipient handset |
| Retry | Transient failures keep the message queued on the platform retry curve; permanent failures settle at once; the retry budget ends in DLQ with the error recorded |
| Delivery confirmation | A message accepted by the modem is `sent`; a status report moves it to `delivered` or `failed`; no report by the deadline moves it to `unknown` |
| Inbound receipt | A message from the modem is stored once per environment (dedupe by sender, timestamp, and part coordinates), reassembled when concatenated, and emitted as a received event |
| Modem ownership | A modem belongs to exactly one environment; a message is sent only through a modem in its own environment |
| Exclusivity | Exactly one instance drives a modem at a time, enforced by a lease; a crashed instance's modem is reclaimed automatically |
| Secrets | The SIM PIN is a secret reference, resolved at session init and never stored, logged, or returned |
| Retention | Terminal outbound rows and inbound rows older than the configured window are pruned by a scheduled sweep; active rows are never pruned |
| Operator surface | An environment admin sees the modem fleet, message history, inbound messages, and settings, and can create, edit, enable, disable, or probe modems |

## 4. Business Events (Outbound)

| Event | Fires when |
|---|---|
| `sentin8:sms:message:sent` | every part of an outbound message was accepted by the modem |
| `sentin8:sms:message:delivered` | every part was reported delivered by the SMSC |
| `sentin8:sms:message:failed` | a part failed permanently or the retry budget was exhausted |
| `sentin8:sms:message:received` | an inbound message was stored (single part or reassembled) |

Inbound (consumed): none. The service is triggered through its HTTP API and
the modem link.

## 5. Business Rules & Invariants

1. Every modem belongs to one environment; no environment can use another
   environment's modem.
2. A message is never sent through a modem in a different environment from
   the message.
3. A repeated submission with the same idempotency key is a no-op.
4. A message that reached `sent` is never sent again.
5. The SIM PIN is never stored, logged, or returned.
6. One instance drives a modem at a time; a lease loss stops the worker.
7. An inbound message is stored at most once per sender, timestamp, and part
   coordinates.
8. Every state transition that emits an event writes the event with the
   state change.
9. Retention never deletes a message in an active state.
10. A corrupt or undecodable message never blocks the modem queue: the slot
    is released and the error is recorded on the modem.

## 6. Target-User Roles & Use Cases

| Persona | What they do with the service |
|---|---|
| Platform service author (M2M) | Sends an SMS through Sentin8:Post's `sms` channel and consumes the `message:sent` / `message:delivered` / `message:failed` events |
| Environment admin | Registers a USB or TCP modem, sets its priority and PIN reference, enables it, and probes its health from the admin surface |
| Operations engineer | Reads the outbound and inbound history, inspects `dlq` rows and `last_error`, and requeues a failed message after fixing the cause |
| Product owner | Relies on SMS verification codes and alerts reaching handsets over the operator's own SIM, with a complete audit trail |

## 7. KPIs / Success Criteria

- **Delivery reliability.** Every queued message reaches a terminal state
  (`delivered`, `failed`, `dlq`, or `unknown`); no message stays `queued`
  without an enabled modem.
- **Latency.** A message is submitted within one pacing interval of being
  claimed; inbound messages are stored within one scan interval of arrival.
- **Idempotency.** A repeated enqueue produces one message; a repeated SIM
  scan produces one inbound row.
- **Tenant isolation.** No environment can read, send through, or receive
  from another environment's modem.
- **Recoverability.** A process crash never loses a queued message and never
  leaves a modem permanently claimed.
- **Secret hygiene.** No plaintext PIN appears in a table, a log line, or an
  API response.

## 8. Dependencies & Reliance on Other Services

| Dependency | Business reliance |
|---|---|
| Sentin8:Post | The only caller for notification fan-out; delivers the rendered message to `POST /v1/send` |
| Sentin8:Secrets | Resolves the SIM PIN reference at session initialization |
| Sentin8:Bus | Carries the message events to consumers |
| Sentin8:Sys | Audit ingest for the local audit journal |
| Sentin8:Auth | Identity plane for every caller, M2M and user |
| Sentin8:Captain | Supervises the service and performs rolling upgrades |

## 9. Acceptance Criteria

1. An environment admin can register a modem (USB path or TCP address), enable
   it, and see its health after a probe.
2. `POST /v1/send` accepts a message for an enabled modem and returns 202
   with an id; a repeat with the same idempotency key returns the same id.
3. A message with a GSM-alphabet body is sent as one PDU; a message with a
   non-GSM body is sent as UCS-2; a long message is split into parts and
   tracked per part.
4. A status report moves the message to `delivered` or `failed`; no report by
   the deadline moves it to `unknown`.
5. An inbound single-part message is stored and emitted; a concatenated
   message is reassembled before it is stored and emitted.
6. A modem lease is exclusive: two instances on one host never drive the same
   modem, and a crashed instance's lease is reclaimed after its TTL.
7. Two environments cannot see or use each other's modems.
8. The retention sweep deletes only terminal rows older than the configured
   window.
9. `make build` is warning-free, `make test` passes, and the OpenAPI drift
   guard is green.

## 10. Open Business Questions

- **Multi-modem load distribution.** A modem priority selects a modem today;
  whether several modems in one environment should share load proportionally
  is an open question.
- **Inbound keyword handling.** Whether the service should expose a
  configurable keyword table (for example STOP/OPT-OUT) or leave all
  interpretation to consumers of `message:received`.

