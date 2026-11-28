---
sidebar_position: 1
title: "Sentin8:Auth-UI - Product guide"
sidebar_label: "Product guide"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-auth-ui/edit/main/PRODUCT.md
---
# Sentin8:Auth-UI - The Identity App

The user-facing identity surface: sign-in, sign-up, consent,
wallet binding, branding-aware flows. One Flutter app serves every
vertical's login experience - the hostname resolves the instance,
the runtime context resolves the branding, and the auth domain is
derived from the platform's uniform hierarchy.

## Use cases

- **Unified login across verticals** - the same app signs in a bank
  customer, a hotel staff member, and an exchange trader; branding
  switches per org/env.
- **OAuth consent screens** - third-party client authorization (DCR'd
  clients, FDX recipients) renders here with the exact scopes
  requested.
- **Device flows** - `POST /oauth/device` + verify flows for
  input-constrained clients.
- **Wallet binding** - SD-JWT credential issuance and presentation.

## Full documentation

The complete detail lives in this product's sub-pages:

