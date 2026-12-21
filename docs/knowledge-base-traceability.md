# Knowledge Base — requirement traceability

**Status key:**
- ✅ Verified: implemented and covered by an automated test that passed on the final tree.
- ◐ Partial: implemented, but with a stated limitation.
- ⏳ Pending: not verifiable in this environment.

**Suites referenced:**

| Short name | Suite |
|---|---|
| core | `scripts/test-knowledge-base-core.ts` (isolated database) |
| import | `scripts/test-knowledge-base-import.ts` |
| cli | `scripts/test-knowledge-base-import-cli.ts` (the compiled `dist/ops/kb-import.cjs`) |
| ticket | `scripts/test-knowledge-base-ticket-integration.ts` |
| browser | `scripts/browser-verify-knowledge-base.ts` (real UI; desktop, tablet, mobile) |
| real | `scripts/kb-real-archive-acceptance.ts` (the real archive in a disposable database) |

## Access and RBAC

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| §3.1 Universal published visibility | `lib/knowledge-base/authz.ts`, `api.ts` (`withKb`); no view key | core "V universal visibility" (10 user kinds, including no membership, custom Global and Department roles, other Companies, header-Department switch); real (5 user kinds browse all 71); browser A1/B/G | ✅ Identical results for every active user. Inactive users (re-checked per request) and unauthenticated users are rejected. |
| §3.2 Ownership ≠ visibility | `owningDepartmentId` used only in `kbManageableItemWhere` / `canKbItemAction` | core V, P | ✅ |
| §3.3 No Ticket access through the Knowledge Base | `ticket-integration-service.ts` (`loadViewableTicket` → `canViewTicket`, 404) | ticket "outsider → 404", "no Ticket existence oracle", published-view leak checks | ✅ |
| §20 Centralized server-side RBAC (10 keys, global and Department scope, global-only keys, linkTicket at the Ticket's Department) | `authz.ts`, migration (Administrator-only grants), `seed.ts`, `global-scope-permissions.ts`, roles page module label | core R, P (forged requests, cross-Department, custom roles, inactive); ticket mappings, links; cli authorization | ✅ No existing non-administrative role was granted anything. |

## Content and lifecycle

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| §5 Document / Article / FAQ in one model | `KnowledgeBaseItem.type`; `item-service.ts` | core baseline, L | ✅ |
| §5.2 Rich text + sanitization | TipTap editor (`kb-rich-editor.tsx`); `sanitize.ts` (sanitize-html, server-side) | core A (scripts, event handlers, `javascript:` links stripped); browser B6 | ◐ The link dialog uses the browser's `prompt()`. |
| §6 Data model, constraints | migration `20261225090000_knowledge_base` | `prisma validate`; migrate status; core / import constraint cases | ✅ Additive only. |
| §6.1 Categories (tree, unique per level, no cycles, safe delete) | `category-service.ts` + DB index / check | core C | ✅ |
| §18 Lifecycle and review / publish, version history | `item-service.ts` transitions; `kb-item-manage.tsx` | core L; browser F3–F4 | ✅ |
| §18 Atomic publication, concurrent publish | Row lock + partial unique indexes (one open / one published version) | core L "concurrent publish" | ✅ |
| §18 Previous version stays visible during revision; stable URL | `publishedVersionId` switch | core L; ticket "link stays valid after a new version" | ✅ |
| §19 PDF replacement, original preserved | `createNewVersion` with PDF → new immutable file | core L "PDF replacement", F | ✅ |
| §18 Archive / restore; archived links shown as unavailable | `archiveItem` / `restoreItem` | core L; ticket "archived link kept" | ✅ |

## Search and viewing

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| §11 Full-text search (PostgreSQL), Greek / English, accents, case, prefix, phrase, typo fallback | `search-service.ts`, `text-normalize.ts`; `pg_trgm` optional | core S; real (16 Greek words from PDF text; 9 queries on the local dataset) | ✅ No semantic or translation matching. |
| §11.1 Synonyms (D365 ↔ Dynamics 365) | `KnowledgeBaseSynonym`, Categories → Synonyms | core S (both directions); local dataset (both return 28 results) | ✅ Only `D365 = Dynamics 365` is configured locally. |
| §11.2 PDF page-level hits | `KnowledgeBaseDocumentPage` vectors | core S; real 13; browser B3/C1 | ✅ |
| §11.3 Drafts, unpublished and archived content excluded | `status='PUBLISHED' AND archivedAt IS NULL`, published version only | core U, S; ticket confidentiality | ✅ |
| §10 Embedded PDF viewer (pages, zoom, fit, full screen, in-document search, deep link, download, fallback) | `kb-pdf-viewer.tsx`; `/api/knowledge-base/pdf-worker` | browser C0–C8 (C7: forced 404 → reason, Retry, Open, Download returns original bytes, Retry recovers; C8: 6 alternating client-side document navigations, worker count ≤ 1, worker terminated when leaving mid-load and after load) | ◐ Loading state, error reason, Retry and the download/open fallback are now verified by automation. Full-screen is not exercised by automation (the browser API needs a user gesture in headless mode). The earlier single C1 failure (1 of 4 runs) could not be reproduced in 80 stress opens and 4 cold server starts; no diagnostics were captured at that time, so its root cause is not established. Two real defects found while investigating were fixed: loads were not cancelled on unmount (worker and task leaked when leaving mid-load), and errors were swallowed without a reason or Retry. |
| §10.1 Authenticated file serving, Range, unpublished protection | `/api/knowledge-base/files/[fileId]` | core F; browser C6; real 14 | ✅ |

## Import

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| §22.1 Safe ZIP processing | `zip-reader.ts` (yauzl; bounded) | import (traversal, absolute paths, symlinks, non-UTF-8, unsupported, oversize, ratio, corrupt archives) | ✅ |
| §22.2 Preview | `previewImportRun` | import; real 1–9; cli; browser F6 | ✅ |
| §22.3 Apply: draft or publish, authorization | `requestApply` (publish needs global `knowledgeBase.publish`) | import; cli (refused without publish); real 10 | ✅ |
| §22.4 Idempotency | `sourceKey` + sha256 | import; real 16; cli; local dataset re-import | ✅ |
| §22.5 Recovery after interruption, concurrency | Lease plus atomic entry claims; stale PROCESSING reset; `resume` / `retry` | import (interrupted run, concurrent processors, storage failure) | ✅ |
| §21 Durable storage | `storage.ts` → `writeAttachmentFile` (mount check, read-back verification, never overwrites) | import storage failure; core F; cli `check-storage` | ✅ Local filesystem. **Container recreation: ⏳ pending** (no Docker; see `docs/knowledge-base.md` §10). |
| Production CLI | `scripts/kb-import/cli.ts` → `dist/ops/kb-import.cjs` (`npm run ops:build`) | cli (21 checks, compiled artifact, plain `node`) | ✅ Locally. In Docker: ⏳ pending. |

## Ticket integration

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| §12 Direct and category-level mappings by Ticket Category id; subcategory inheritance; rename / deactivate | `category-service.ts`, mappings administration UI | ticket "mappings" (identical names in different Departments, cross-Department, de-duplication, bulk, removal, Include Subcategories, rename, deactivate, unauthorized) | ✅ |
| §13 Recommendations during Ticket creation (debounce, stale-response guard, never blocks submission) | `kb-ticket-suggestions.tsx`; `recommend()` | ticket ranking; browser D1–D2 | ✅ |
| §13 Unsaved form preserved | Suggestions open in a new tab | browser D3–D4 | ✅ |
| §13.3 Deterministic ranking (direct > category > title > text > popularity) | `recommend()` (BM25-IDF term weighting) | ticket ranking and determinism; "rare specific term outranks items matching only common words"; local demo scenarios | ✅ A defect found in the final round was fixed: without term rarity, common words in the ticket text could push a document matching the specific term out of the candidate list. |
| §14 Recommendations on existing Tickets | `kb-ticket-panel.tsx` | ticket panel; browser E1 | ✅ |
| §15 Links with history; merged children read-only | `linkItemToTicket` / `unlinkItemFromTicket` | ticket links; browser E2 | ✅ |
| §16 Insert into reply (no auto-send, no attachment, canonical URL) | `kb-reply-insert.tsx` | ticket reply insertion; browser E3–E4 | ✅ |
| §17 Draft from an eligible Ticket: Resolved / Closed, not Cancelled / Merged; confidentiality | `isTicketEligibleForKbDraft`, `getTicketDraftSource`, `kb-item-form.tsx` | ticket "draft eligibility by lifecycle state" (7 states), "confidential information protection"; browser H (5 states + workflow) | ◐ Masking is best effort (names are not detected). Mitigated by opt-in selection, the mandatory author confirmation, the reviewer warning and publish confirmation. |

## Analytics and maintenance

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| §24 Feedback (one per user, updatable), de-duplicated views, aggregate usage, no Ticket text stored | `analytics-service.ts`; usage and feedback routes | core "A feedback and usage"; ticket confidentiality (analytics, search stats); browser C5 | ✅ Self-service metrics count explicit confirmations only. |
| §23 Dashboard, coverage, review-due list | `manage/dashboard`, `manage/analytics` | browser F1; core | ◐ Review reminders appear on the dashboard only. |

## Repository and documentation

| Req. | Implementation | Tests | Verified behaviour / limitation |
|---|---|---|---|
| No confidential content in Git | `storage/uploads/*`, `/kb-import/` ignored; scratch output outside the repository | `git check-ignore`; `git ls-files` contains no Knowledge Base content | ✅ PDFs tracked under `uploads/` existed before this work and are unrelated. |
| §32 Documentation | `docs/knowledge-base.md`; `docs/odigos-xristi.md` §16 (Greek) | Manual review | ✅ |
| §30 Isolated test data | Run-id tags on every browser-suite fixture; tag-based cleanup in `finally`, on SIGINT/SIGTERM and at the start of each run (abandoned runs older than 90 min); disposable databases for integration suites | browser: a run killed with SIGKILL after creating fixtures was reconciled to clean by the next run, which then passed 70/70; dataset check: 71 files byte-identical, 0 orphans | ✅ `docs/knowledge-base.md` §12. |
