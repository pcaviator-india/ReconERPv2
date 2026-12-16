# Plan: Complete API Backing for the GAS Shim

## Status

**The local shim/API compatibility path is retained and its call inventory is covered. The API and UI Workers are deployed to production; the API health check passed and the user is manually checking the UI. Eleven handlers remain explicitly unimplemented; workflow-level verification and user acceptance are still open.**

## Agreed direction

- Keep existing module calls through `google.script.run` and keep `frontend/js/gas-shim.js`.
- Complete and verify API behavior behind the shim; do not migrate every module to direct `RECON_API` calls as part of this plan.
- Retain the shim's compatibility behavior and the `POST /api/v1/legacy/:fn` route. Do not remove or globally disable fallbacks.
- The shim routes to API handlers; it does not call Google Apps Script. An explicitly unimplemented handler returns the existing `__legacy` marker, which the shim converts to `null`.
- Do not deploy or remove handlers/fallbacks without a separate, explicit rollout decision.

## Current local implementation

`frontend/js/gas-shim.js` overrides `google.script.run`. Calls use a shim handler when one exists; otherwise they are sent to `POST /api/v1/legacy/:fn`. The legacy route dispatches implemented handlers and returns a declared-unimplemented response for known gaps, rather than silently treating an unknown function as implemented.

The inventory contains 96 GAS function names. The coverage checker reports 86 API handlers total, including the API-only `getLastFuelEntry`, and 11 declared unimplemented handlers. Of the 96 inventoried GAS calls, 85 are implemented and 11 are declared unimplemented; there are no uncovered names, stale stubs, duplicate definitions, or unlisted implementations. This is inventory coverage, not proof that each workflow is correct.

Local validation against a disposable database:

- Legacy coverage inventory: passed.
- Frontend/API smoke checks: 25 passed.
- Legacy endpoint smoke: 85 implemented responses, 11 declared-unimplemented responses, 0 failures.
- Legacy response-shape checks: 47 passed.
- Notification-specific isolated checks are tracked in [Plan-Notifications.md](./Plan-Notifications.md).

The seed script logs an existing schema/index warning for `requisition_items.geo`; API startup applies the schema migrations and the local smoke suites pass. Investigate separately if it appears outside this isolated test setup.

## Remaining declared-unimplemented handlers

These are real feature gaps, not inventory gaps. Keep their current shim behavior until the required integrations are available and the feature is verified.

| Area | Handlers | Missing capability |
|---|---|---|
| Microsoft Graph/email | `dispatchEmailWithProvider`, `sendPoReminderEmail`, `testMailReadWriteCapability`, `testSendEmailViaGraph`, `testSendThreadReply`, `testSendThreadSeed`, `getUiLastReceivedEmail` | Provider credentials and verified send/read behavior |
| Drive/export | `master_ExportToDrive` | Google Drive export integration |
| PDF/invoice import | `extractInvoicePDFText`, `saveImportedInvoice` | PDF text extraction and verified file-storage/import flow |
| Bulk PO | `processAndSaveBulkPO` | Spreadsheet/Drive compilation and export |

Notification delivery in this plan means the in-app notification API; it does not make the external email handlers above operational.

## Work remaining

### 1. Preserve shim compatibility

- [x] Keep `google.script.run` module calls and shim routing in place.
- [x] Inventory all 96 calls and account for every name as implemented or explicitly unimplemented.
- [x] Keep declared external gaps distinct from unknown-function 404s.
- [ ] Re-run the local coverage and smoke checks after any handler or shim change.
- [ ] Verify all module workflows with representative real payloads; the endpoint smoke fixtures are not full end-to-end coverage.

### 2. Resolve external integration gaps

- [ ] Decide whether each of the 11 declared gaps is required in the deployed workflow or can remain unavailable.
- [ ] For features that must work, configure and validate the corresponding provider/storage/PDF integration in a non-production environment.
- [ ] Replace the `__legacy` response only after the handler has an implemented and tested success path and explicit error behavior.
- [ ] Test provider failures, missing configuration, permissions, and file/data persistence without replaying non-idempotent writes.

### 3. Production deployment — deployed; acceptance pending

- [x] Verify production schema and API configuration before rollout.
- [x] Deploy the API Worker and confirm `/api/v1/health` returns success.
- [x] Deploy the static UI Worker; the user reports that it currently loads and is checking it manually.
- [ ] Exercise the relevant UI paths, including authentication, authorization, error handling, and notification behavior.
- [ ] Do not remove the shim, module fallbacks, or legacy route in this plan.

## Definition of done

- All 96 shim-call names have an intentional API outcome; none are silently mistaken for working features.
- Required workflows have representative local and deployment-equivalent verification.
- External integrations required by active workflows are implemented and configured, or the remaining gaps are explicitly accepted.
- Existing module calls and shim compatibility remain intact unless a future plan explicitly changes this direction.
- No deployment or fallback removal occurs without explicit approval.

## Scope note

This plan is coordinated with [Plan-Notifications.md](./Plan-Notifications.md). It does not cover unrelated plans such as `Plan.md` or `Plan-IntraSiteTransfer.md`.
