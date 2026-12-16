# Plan: Notifications for Requisition and Quote Lifecycle

## Status

**Notification hooks are implemented for the active REST and shim-backed API paths, and the API/UI Workers are deployed to production. Local checks and the production API health check passed; user-facing notification acceptance checks remain open.**

The requisition and quote creation paths persist related recipients, auto-subscribe matched users, and emit creation notifications. The production D1 schema and GM permissions were reconciled before deployment. The API health endpoint returned success after deployment; the user reports that the UI currently loads and is checking it manually. This plan remains open until notification workflows are verified in the deployed application.

## Goal

Deliver in-app notifications for the requisition and quote lifecycle. A notification should identify its related record and open that record when the UI supports a direct open action.

Lifecycle events:
- Requisition: created, edited, approved, deleted
- Quote: created, edited, approved, sent/quoted, despatched, partial receipt, final receipt, short-closed, deleted

## Current implementation reported

### Recipient and subscription behavior
- Related email addresses are stored on a requisition or quote in its `emails` column.
- Quote creation combines RFQ CC (Internal) recipients with the originating requisition's related-email recipients. Supplier To recipients are not added to quote notification recipients.
- Only system users matched to those addresses are eligible recipients.
- Supplier addresses are excluded unless they also belong to a system user.
- Unmatched addresses do not create recipients.
- `notification_subscriptions(user_id, related_type, related_id, subscribed)` stores per-record subscription state.
- Matching users are auto-subscribed when a record is created.
- Notification creation respects an explicit `subscribed = 0`.

### Backend
- `api/src/utils/notifications.js`: notification creation, preference/subscription checks, recipient resolution, auto-subscription, and socket emission.
- `api/src/routes/requisitions.js`: create, update/approval, and delete notification hooks.
- `api/src/routes/quotes.js`: create, status transitions, receipt, short-close, and delete notification hooks.
- `api/src/routes/notifications.js`: related-record filters and subscription CRUD.
- `api/schema.sql`: `emails` columns and `notification_subscriptions` table/indexes.

### Frontend
- `frontend/api.js`: subscription client methods.
- `frontend/js/NotificationsJS.js`: filtering, grouping, subscription controls, deep-link request, and unread badge.
- `frontend/modules/Notifications.html`: notification controls and subscription panel.
- `frontend/index.html`: invokes the notification deep-link handler after a module loads.
- `frontend/js/i18n.js`: notification UI strings.
- Filter/group preference is stored in `localStorage`.

## Implementation status and remaining verification

### 1. Requisition create integration — implemented locally

- The Create Req form accepts a comma-separated related-email list; both shipment payload paths pass it separately from supplier delivery recipients.
- `processMassOrders` persists the separate value and preserves the legacy `to` fallback only when the new `emails` property is absent.
- An isolated local API check verified persistence, notification delivery, and compatibility with older payloads.

The deployed UI/API behavior still needs verification. Keep the existing GAS-shim path and fallback until the replacement API path is verified; preserve the email field in that migration. See [plan_gas-shim_to_API.md](./plan_gas-shim_to_API.md).

### 2. Quote create integration — implemented locally

- The active RFQ `sendFinalRFQ` path persists the union of RFQ CC (Internal) and originating requisition related emails.
- The REST `POST /api/v1/quotes` path unions its supplied related emails with the originating requisition's related emails.
- The Quote Management legacy handler also persists requisition related emails and notifies when its save operation creates a quote row.
- Supplier To addresses are excluded from the notification list.
- Isolated local API checks verified recipient persistence, notification delivery, and subscriptions on all three create paths.

The deployed quote-creation workflows still need verification. A separate quote related-email input is not required for the active RFQ path because its CC (Internal) list and the originating requisition's related-email list supply the recipients.

### 3. Shim-backed lifecycle hooks — implemented locally; verification partial

- Requisition create, edit, approve, and delete hooks exist in the REST handlers; shim-backed requisition create/edit operations also notify.
- Quote create, edit/status updates, receive/short-close, and delete hooks exist across the REST routes and active shim-backed handlers.
- Notifications target the record's related emails, resolve only matching system users, skip the acting user, and respect notification preferences and per-record subscriptions.
- Short-close currently emits `quote_final_received`. Confirm this is the intended product meaning before treating that mapping as final.
- Isolated local checks have covered requisition edits and quote create/approve/delete paths. The endpoint smoke suite and shape checks pass, but neither proves every event transition, recipient combination, unread state, or deployed behavior.

### 4. Confirm event-to-notification mapping

Verify the event key and recipient behavior for each lifecycle operation. In particular, confirm that short-close intentionally maps to `quote_final_received` (or document a separate event if that is not intended).

| Record event | Current notification key |
|---|---|
| Requisition created / edited / approved / deleted | `req_created` / `req_edited` / `req_approved` / `req_deleted` |
| Quote created / edited / approved / sent | `quote_created` / `quote_edited` / `quote_approved` / `quote_sent` |
| Quote despatched / partially received / finally received | `quote_despatched` / `quote_received` / `quote_final_received` |
| Quote short-closed / deleted | `quote_final_received` / `quote_deleted` (confirm short-close meaning) |

### 5. Deep-link behavior

- Requisition: verify the notification opens the expected requisition when `openEditModal` is available; confirm the guarded module-load behavior when it is not.
- Quote: direct opening by ID is not yet implemented according to the previous notes. For now, document this as a known limitation: the notification loads QuoteMgmt and the user locates the quote there. Direct-open support is a follow-up, not a blocker for notification delivery.

## Acceptance checks

- [x] Local requisition and quote creation checks covered related-recipient persistence, subscription behavior, and exclusion of supplier To recipients.
- [x] Local lifecycle checks covered requisition edits, quote create/approve/delete, and integer IDs from the notifications API.
- [ ] Locally exercise every event transition in the mapping above, including legacy shim-backed calls and REST routes, and assert event key, related ID/type, recipient, and unread state.
- [ ] In the deployed application, create a requisition from the UI with one or more related system-user emails; verify `emails` is persisted, subscriptions are created, and the intended user receives the notification.
- [ ] In the deployed application, create a quote with RFQ CC (Internal) and originating requisition related emails; verify both recipient groups receive notifications and supplier To recipients do not.
- [ ] Verify unmatched addresses and supplier-only addresses do not receive notifications.
- [ ] Verify an unsubscribed user does not receive later notifications for that record, and a subscribed user does.
- [ ] Exercise each event in the mapping above and confirm the key, related record ID/type, and unread behavior.
- [ ] Verify notification filtering/grouping and subscription controls against the API.
- [ ] Verify requisition deep-link behavior; confirm the documented quote limitation until direct-open support exists.
- [ ] Perform these checks in the deployed environment without disrupting existing create flows.

## Deployment and rollout notes

- Apply/verify the additive schema before deploying code that reads or writes `emails` or `notification_subscriptions`.
- Keep the existing GAS-shim calls and legacy API compatibility path for every module; this work does not remove or bypass those fallbacks.
- Production API and UI Workers were deployed on 2026-12-03. The API health check passed; the user is manually checking the UI. Local checks do not substitute for notification event-level verification.
- Keep all GAS-shim calls and module fallbacks in place during this verification.
- Record any failed check as an open item rather than marking the feature complete.

## Out of scope

- Direct-open-by-ID for quotes, unless separately prioritized.
- Unrelated plans: `Plan.md` and `Plan-IntraSiteTransfer.md`.

## Relevant implementation files

`api/schema.sql`, `api/src/utils/notifications.js`, `api/src/routes/requisitions.js`,
`api/src/routes/quotes.js`, `api/src/routes/notifications.js`, `api/src/routes/legacy.js`,
`frontend/api.js`, `frontend/js/NotificationsJS.js`, `frontend/modules/Notifications.html`,
`frontend/modules/CreateReq.html`, `frontend/js/CreateReqJS.js`, Quote create UI/API call site,
`frontend/index.html`, and `frontend/js/i18n.js`.
