---
sidebar_position: 1
title: "Sentin8:SMS - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-sms/edit/main/PRODUCT.md
---
# Sentin8:SMS - Self-Hosted SMS Delivery

SMS delivery for every Sentin8 service, over GSM modems the operator owns: a
per-environment modem registry, a durable outbound queue with retries and
status-report correlation, inbound message storage with multipart
reassembly, and a complete event stream. A message is never silently lost,
and a modem is never driven by two instances at once.

## Use cases

- **Verification codes** - a product sends a one-time code to a handset
  through Sentin8:Post's `sms` channel with `provider = sentin8:sms`; the
  operator's own SIM carries it, with no carrier API account.
- **Operational alerts** - a service emits a notification; the `sms`
  channel delivers it over the environment's modem with a durable retry
  record.
- **Inbound replies** - a reply to the modem's number is received, stored in
  the owning environment, and emitted as `sentin8:sms:message:received`.
- **Delivery reporting** - the SMSC status report is correlated per part, so
  a message ends in `delivered`, `failed`, or `unknown` - never in limbo.
- **Hardware custody** - the modem is registered in one environment, with
  its SIM PIN as a secret reference; the modem is driven by exactly one
  instance at a time.

## How it sits in the platform

Sentin8:Post fans a notification out across channels and names a gateway
adapter behind each one. For the `sms` channel with provider
`sentin8:sms`, Post forwards the rendered message over one M2M
`POST /v1/send` call. Neither service reads the other's tables, and neither
is on the other's per-request path.

## API surface

| Endpoint | Method | Gate |
|---|---|---|
| `/v1/health` | GET | none - liveness |
| `/v1/send` | POST | Shield `sentin8:sms:message:send` |
| `/v1/messages` · `/v1/messages/{id}` | GET | Shield `sentin8:sms:message:read` |
| `/v1/inbound` | GET | Shield `sentin8:sms:message:read` |
| `/v1/admin/ui/{page}` | GET | Shield `sentin8:sms:read` / `sentin8:sms:admin` |
| `/v1/admin/modems` | POST | Shield `sentin8:sms:modem:write` |

## Full documentation

- [README.md](/docs/reference/sms/overview) - architecture and high-level design.
- [DESIGN.md](design) - the Detailed Design Document.
- [BUSINESS.md](business) - the Business Requirements Document.
- [SECURITY.md](security) - the platform security model.

