---
title: "Sentin8:Command - Business rules (BRD)"
sidebar_label: "Business rules (BRD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-command/edit/main/BUSINESS.md
---
# Sentin8:Command - Business Requirements & Functionality

> Target state, describing the shipped functionality. Audience:
> tenant product owners, administrators, security reviewers, and auditors.
> See [Detailed Design](design) for service boundaries and execution rules.

## 1. Business Purpose

- Build a usable tenant environment by defining what is available, who can use it, and under what conditions.
- Change a live environment with a reviewable record of who gains or loses access, what will change, and how to prove the result.
- Use the same operating model across enrolled verticals without requiring operators to learn each service's administrative endpoints.

## 2. Business Scope

| Capability | Business outcome |
|---|---|
| Discover | See available verticals and operations, what is enabled, and what can be configured or invoked in the target environment. |
| Build | Review and apply an organization plus first-environment plan, then define applications, enabled features, settings, roles, groups, and workflow rules. |
| Change | Compare desired and actual configuration, show impacts by role and operation, apply reviewed changes, and verify the result. |
| Reuse | Export selected configuration and promote it to another environment through a new target-specific plan. |
| Operate | Invoke a registered business operation separately under its normal authorization, approval, and audit rules. |
| Assist | Use multi-turn chat to clarify intent, explain available operations, and refine the same blueprint across messages, restarts, and authorized clients. The CLI is the first interface; Dash and other hosts can use Command's APIs or portable SDUI. |

**Outside the boundary:** Fleet operators own building and deploying binaries, infrastructure, and vertical enrollment. Owner services own business transactions and their records. Sentin8:Auth and the owner services enforce identity and access; the CLI neither grants itself authority nor bypasses the normal controls. Secret values and business data do not move with a blueprint.

## 3. Business Capabilities

| Area | Required behavior |
|---|---|
| Environment management | Name the deployment, organization, and environment explicitly. For a new target, show the proposed identity; for an existing target, show the resolved identity. Never silently adopt another tenant with a similar name. |
| Interactive design | Keep the target, accepted draft, and outstanding questions visible. A follow-up can change one part of the draft without resetting the rest. Switching targets requires an explicit new conversation and a fresh review. |
| Role and operation management | Show the operation and its resource conditions, whether the capability is enabled, and effective access for representative users, including inherited grants. Distinguish hidden UI from denied API access. Unknown access is not a deny result. |
| Workflow rules | Declare who can initiate, approve, or cancel where the owner supports it. Expose thresholds, supported triggers, and maker-checker controls only where the owner enforces them. Rules the owner cannot enforce block the plan instead of becoming advisory text. |
| Change review | Identify additions, removals, newly granted or revoked access, production impact, and any dependency on an external confirmation. Removing an item from the blueprint must not implicitly delete a live resource or revoke an unmanaged grant. |
| Change ownership | Support shared review, explicit approval, separate approvers where required, and safe resumption after interruption. A proposed or approved change confers no new operator rights. |
| Verification | Show what was applied, what is ready, and which behavioral checks passed or failed. An unverified restriction cannot be reported as active. |

## 4. Business Events

Operators and auditors can inspect submission, decisions, application progress, interruption, and verification outcomes. The change record links to authoritative owner evidence. Existing owner events retain their meaning; a command-center event does not represent a payment, booking, membership update, or other owner transaction. Registry changes and owner lifecycle events inform discovery and readiness, not authorization.

Every state-changing action is audited in the same transaction that changes Command state and is forwarded to the platform audit record asynchronously. A platform audit outage delays the record's arrival but never loses it.

## 5. Business Rules & Invariants

1. The deployment and target environment are part of what is reviewed. An approval cannot be transferred to another target or another version of a plan.
2. A production access expansion, destructive change, or other elevated-risk operation follows the owner's approval rules and the deployment's change policy. Neither AI nor an operator can waive those rules in a blueprint.
3. Role labels do not prove access. Effective access includes memberships, role inheritance, resource conditions, and owner enforcement. Review must report uncertainty rather than guess.
4. Build and change are non-destructive by default. Deleting, disabling, or revoking requires an explicit supported operation and a visible impact review.
5. A partial change is visible. Resume does not repeat completed work blindly, overwrite unrelated changes, or delete live resources to undo a failure.
6. Performing an operation is distinct from configuring who can perform it. Normal business authorization and approvals apply even when invoked from the same CLI.
7. Every state-changing action leaves an attributable audit record. The record is written with the change, so an auditable action is never half-recorded; forwarding to the platform audit log retries until it succeeds.

## 6. Target-User Roles & Use Cases

| Persona | Use case |
|---|---|
| Tenant administrator | Build a sandbox and production environment, enable selected capabilities, and define operator and reviewer roles. |
| Vertical administrator | Configure vertical-owned settings and workflows; review changes that alter actual domain behavior. |
| Security or change approver | Review privilege expansion, enforce approval separation, and reject ambiguous or unsafe changes. |
| Business operator | Find and invoke an allowed operation without receiving broader administrative access. |
| Auditor | Identify who proposed, approved, applied, and verified a change, and follow it back to owner evidence. |

## 7. KPIs & Success Criteria

- Every applied operation has a resolved target, an actor, and owner evidence, or is explicitly marked unresolved.
- Every access change in a verified plan has positive and negative checks; an unsupported check produces a blocked or unverified result, never a pass.
- An enrolled vertical that supplies the required contracts can be configured without changes to the CLI binary.
- Operators see the exact running Command build and Captain can drain it safely during rolling upgrades.
- Track time from draft to verified change, plans blocked before mutation, and interrupted applies recovered without duplicate effects.

## 8. Dependencies

Sentin8:Command provides conversations, accepted drafts, blueprint validation, planning, approvals, apply state, and recovery. Sentin8:Sys provides tenant lifecycle, service state, and registry discovery. Sentin8:Auth and Shield provide identity and permission checks. Vertical owners supply supported configuration, workflow enforcement, and behavioral verification. Sentin8:Flow can execute owner-defined workflows but does not establish an owner's approval rules. Sentin8:AI may provide optional structured draft proposals; command-center operation and hand-authored plans do not depend on AI.

## 9. Acceptance Criteria

1. Enroll an otherwise unknown vertical with an owner-declared configuration operation. Discover it, build an environment from a blueprint, and verify it without modifying the CLI.
2. Give a payment operator initiation access, require a distinct approver for release, and give an auditor read-only access. Verify that the operator cannot approve their own instruction and that the auditor cannot mutate it. Without owner support for those checks, the plan cannot claim the rule is enforced.
3. Revoke an inherited grant in a live environment. Show the effective access difference and verify the denied action with live role resolution, without losing unrelated grants.
4. Promote selected sandbox settings to production with explicit bindings. Reject an old approval, a target mismatch, an unbound secret reference, and a source-only identifier.
5. Interrupt after a successful owner write but before the CLI records it. Resume without duplicate effects; stop on an unrelated conflict, expired authority, or a permission revocation.
6. An operator can inspect and invoke a permitted registered business operation outside an apply. AI-generated text, an injected instruction, or an OpenAPI description cannot cause a mutation or disclose a secret.
7. In chat, select a target, draft an auditor role, answer a clarification, and add an approval rule in a later message. Resume after closing the CLI and preview a diff containing both changes. Confirm that "looks good, apply it" does not approve or apply the plan, and that switching targets does not transfer its draft or approval.
8. Start a conversation in any authorized client and resume it from a browser client through BFF as the same operator. The service exposes the same state through SDUI so host apps need no Command-specific backend code. Verify that the target, accepted draft, open questions, and any saved plan are unchanged; a stale edit or unauthorized viewer is rejected. This tests the shared contract without requiring a Dash chat screen to ship with the CLI.

## 10. Open Business Questions

- Which production change categories require a second approver beyond the owner's business-operation rules? An undecided category is not silently treated as low risk.
- What retention and export windows apply to approval and verification records across deployments with different compliance requirements?
