# Knowledge Base — technical documentation

Covers the Knowledge Base module: published browsing and search, PDF Documents, native Articles and FAQs, versioning and publication, Ticket integration, import, analytics. Code lives in `lib/knowledge-base/`, `app/api/knowledge-base/`, `app/api/tickets/[id]/knowledge-base/`, `app/(main)/knowledge-base/`, `components/knowledge-base/`.

No AI, embeddings, vector database or external service is used. Every PDF is parsed and rendered on our own server and in the user's browser.

## 1. Access model

**Reading published content:** any active, authenticated user.
- No permission key, Department, Company, role or header-workspace condition applies (owner rule).
- `withKb` (`lib/knowledge-base/api.ts`) rejects unauthenticated requests (401) and re-checks `User.isActive` on every request.
- Drafts, unpublished versions and archived items return 404 to readers.

**Management** uses the existing RBAC; there is no separate role system. Rules are in `lib/knowledge-base/authz.ts`:

| Key | Purpose | Scope |
|---|---|---|
| `knowledgeBase.create` | create items / drafts | global or owning Department |
| `knowledgeBase.edit` | edit drafts, start new versions, metadata, related items | global or owning Department |
| `knowledgeBase.review` | submit-for-review decisions, return for changes | global or owning Department |
| `knowledgeBase.publish` | approve and publish | global or owning Department |
| `knowledgeBase.archive` | archive / restore | global or owning Department |
| `knowledgeBase.manageMappings` | Ticket Category mappings | global; a Department grant only for that Department's Ticket Categories and items |
| `knowledgeBase.manageCategories` | category tree, synonyms | global only |
| `knowledgeBase.import` | ZIP import | global only |
| `knowledgeBase.viewAnalytics` | analytics | global only |
| `knowledgeBase.linkTicket` | link / unlink items on a Ticket | evaluated at the Ticket's Department, on top of normal Ticket view access |

**Scope rules**
- A global grant (Administrator, or a global custom role) covers every item.
- A Department grant covers items whose `owningDepartmentId` is that Department.
- Items with no owning Department, including all imported Documents, can be managed by global grants only.
- `knowledgeBase.scope.all` was not added: global grants already provide cross-Department scope.
- The migration grants all ten keys to Administrator only. No other existing role receives them.
- A single user may create, review and publish; separation of duties is not enforced.

**Ticket boundary**
- Ticket-specific endpoints call the existing `canViewTicket` first and return 404 otherwise.
- Knowledge Base access never grants Ticket access.
- Merged child Tickets are read-only (link → 409).
- Published item responses never include linked Ticket ids, titles or counts.

## 2. Data model (migration `20261225090000_knowledge_base`, additive only)

**Content**
- `KnowledgeBaseCategory`: tree via `parentId`, `onDelete: Restrict`.
  - Unique `(COALESCE(parentId,''), nameKey)` index, so names are unique per level (case/accent-insensitive via `nameKey`).
  - A CHECK constraint blocks self-parenting; deeper cycles are rejected in `category-service.ts` inside a locked transaction.
  - Deleting a category that still has content or children is refused.
- `KnowledgeBaseItem`: the stable identity, giving a canonical URL `/knowledge-base/items/<id>`.
  - Fields: `type` (DOCUMENT / ARTICLE / FAQ), category, owning Department, responsible user, review dates, `status`, `publishedVersionId`, `sourceKey` (import identity, unique), `sourceTicketId`.
- `KnowledgeBaseItemVersion`: immutable once published.
  - Content: title, summary, tags, keywords, sanitized `bodyHtml` / `bodyText`, `fileId`, `pageCount`.
  - Workflow and extraction: extraction status, `changeSummary`, review fields.
  - Search: weighted `searchVector`, plus `searchTitleNorm` for trigram matching.
  - At most one open (draft / in-review) and one PUBLISHED version per item; both enforced by partial unique indexes. Older published versions become SUPERSEDED.
- `KnowledgeBaseFile`: an immutable stored file.
  - Holds `storedPath` (unique), `sha256`, size, `originalFilename`, MIME type.
- `KnowledgeBaseDocumentPage`: page-level text and `searchVector`, one row per PDF page.
- `KnowledgeBaseVersionAttachment`: images and PDFs referenced by an Article or FAQ version.
- `KnowledgeBaseRelatedItem`: related items.

**Ticket Category associations**
- `KnowledgeBaseItemTicketCategory`: direct item mappings.
- `KnowledgeBaseCategoryTicketCategory`: category-level mappings, with `includeSubcategories`.
- Both are keyed by the real Ticket Category id, so a renamed Ticket Category keeps its mappings.
- Mappings to a deactivated Ticket Category are kept, but new mappings to inactive Ticket Categories are refused.

**Ticket links and analytics**
- `KnowledgeBaseTicketLink`: unique `(ticketId, itemId)`, records the linking user and the published version at link time.
- `KnowledgeBaseFeedback`: one row per user and item; it can be updated.
- `KnowledgeBaseUsageDaily`: views, downloads, impressions, clicks, reply inserts and self-resolved confirmations per item per day. No user ids and no Ticket text.
- `KnowledgeBaseUsageMark`: de-duplicates repeat views and downloads per user per day.
- `KnowledgeBaseSearchStat`: aggregated standalone searches. No user id; never fed from Ticket forms; kept 180 days.
- `KnowledgeBaseSynonym`: synonym groups.

**Audit and import**
- `KnowledgeBaseAuditLog`: audit trail of every management operation.
- `KnowledgeBaseImportRun` / `KnowledgeBaseImportEntry`: durable import jobs.

**Ticket History** gains the types `KNOWLEDGE_BASE_LINKED` and `KNOWLEDGE_BASE_UNLINKED`.

**Extensions:** only `pg_trgm`, created with `IF NOT EXISTS` inside an exception guard.
- It ships with the official postgres:16 image.
- If it cannot be created, the migration still succeeds and search falls back to full-text plus prefix matching (no typo tolerance).
- `unaccent` is not used: Greek normalization is done in application code.

## 3. Lifecycle and versioning

**States:** Draft → In Review → Published, plus Archived. Transitions go through `POST /api/knowledge-base/manage/versions/[versionId]/transition` with action `submit` | `return` | `publish` | `discard`.
- **Publishing** requires `confirmReviewed: true`, the reviewer's confirmation that the content was checked for confidential or identifying information.
- **Atomic publication:** publishing locks the item row and switches `publishedVersionId` in one transaction. The previous version becomes Superseded. Concurrent publishes are serialized; the second one fails cleanly.
- **Earlier version stays live:** while version 2 is a draft, readers and search still see version 1.
- **New versions:** `POST …/items/[id]/versions` copies the published content, optionally with a replacement PDF.
  - A replacement PDF is written to a new file; the old one is never overwritten or deleted.
  - Item id, URL, category, mappings, Ticket links and related items are unchanged.
- **Archive and restore:** archiving removes the item from browsing, search and recommendations. Ticket links remain, shown as "no longer available" without a URL. Restoring re-publishes the last published version.
- **Re-extraction:** `POST …/versions/[versionId]/reextract` re-parses the stored PDF and rebuilds its pages and search vectors.

## 4. PDF extraction and viewing

**Extraction** (`lib/knowledge-base/pdf-extract.ts`) uses `pdfjs-dist` (legacy Node build), run on the server at upload or import time.
- Text is stored per page; it is never re-extracted during searches.
- Status values: `SUCCEEDED`, `EMPTY` (no extractable text), `FAILED` (with error), `PENDING`, `NOT_APPLICABLE`.
- Publishing a Document is blocked while extraction is FAILED or PENDING.
- An EMPTY result is reported as such, never as success.
- There is no OCR. Text that exists only inside screenshots is not indexed.

**Viewer** (`components/knowledge-base/kb-pdf-viewer.tsx`): pdf.js runs in the browser.
- The worker is served by `/api/knowledge-base/pdf-worker` (authenticated, same origin).
- Features: lazy page rendering, page navigation, `?page=N` deep link, zoom, fit width, full screen, in-document search via `/api/knowledge-base/items/[id]/search`, download.
- Each document load owns one module worker. The worker, the pdf.js loading task and the document are destroyed when the user leaves the page or opens another document, including while a load is still in progress, so navigating between documents never leaves workers behind.
- The viewer exposes `data-state="loading" | "ready" | "error"`. While loading it shows "Loading document…".
- On failure it shows the reason (file not found, not a valid PDF, session expired, or the raw error), a **Retry** button that starts a fresh worker and load, **Open in browser viewer**, and **Download PDF**. Failures are also logged to the browser console as `[kb-pdf-viewer] …`.

**Files** are served only by `GET /api/knowledge-base/files/[fileId]`.
- Readers can fetch files of published versions; unpublished files require management sight.
- Supports HTTP Range, `?download=1`, `nosniff` and a private cache.
- Nothing is stored under `public/`.

## 5. Search (PostgreSQL)

**Normalization** (`lib/knowledge-base/text-normalize.ts`), applied to both indexed text and queries:
- NFKC, lower-case.
- Greek accents and diaeresis removed; final sigma folded.

**Index weights:**

| Weight | Content |
|---|---|
| A | title, keywords |
| B | tags, summary, category names |
| C | body / FAQ answer |
| D | PDF text |

Each page also has its own vector.

**Matching:**
- Each version is indexed twice, with the `greek` and `simple` dictionaries; the query matches either.
- Every query token gets prefix matching (`token:*`).
- Quoted text is matched as an exact phrase.
- Typo tolerance: when nothing matches, a trigram `word_similarity` fallback runs on titles.
- **Synonyms:** each term of a group expands to the whole group, multi-word terms included. Groups are managed in Manage → Categories → Synonyms. None are seeded; the owner configures business terms such as `D365 = Dynamics 365`.

**Results:**
- Only current published, non-archived versions are searched.
- Each result carries a snippet plus up to 3 page hits with page number and snippet.
- Pagination is server-side (≤ 50 per page).
- Search text is passed as parameters; ≤ 200 characters, otherwise 422.
- The Department filter is optional, and the header Department is never applied.

## 6. Ticket integration

### Recommendations

`POST /api/knowledge-base/recommendations` with `{ departmentId?, ticketCategoryId?, title?, description? }`. Ranking is deterministic, implemented in `recommend()` in `search-service.ts`:

| Signal | Score |
|---|---|
| Direct mapping to the Ticket Category | 100 |
| Category-level mapping | 80 |
| Title / keyword (A-weight) text rank | ≤ 50 |
| Whole-document text relevance | ≤ 25 |
| Popularity (90-day views, log-scaled) | ≤ 5 |
| Helpfulness | ±3 |

- Whole-document relevance is 80% rarity-weighted term coverage and 20% `ts_rank` density. Each query term (or synonym group) is weighted by its BM25 IDF over published items, so common words in a long ticket text ("need", "help") cannot outrank or crowd out the item that matches the specific term the user typed. The candidate pool is ordered the same way before it is capped.
- Text-only results must reach at least 25% of the best text relevance. Popularity cannot outrank relevance.
- Each item appears once (deduplicated).
- With only a Department selected, results are limited to items mapped to that Department's active Ticket Categories.
- With nothing selected and no text, there are no results.
- **Subcategories:** a category-level mapping applies to that category's items. With Include Subcategories, it also applies to all descendants. Direct item mappings are independent.

### Create Ticket form

The "Suggested Knowledge Base Articles" card (`kb-ticket-suggestions.tsx`):
- 450 ms debounce; AbortController plus a sequence number so that stale responses are dropped.
- Items open in a new tab, so the unsaved form is kept.
- "This solved my issue" only records a counter; nothing is submitted.
- On any error the card hides, and Ticket creation is never blocked.
- Ticket text is never stored.

### Ticket detail

The "Related Knowledge Base Articles" card shows linked items, recommendations based on the Ticket's category and text, and a search box.
- Link and unlink require `knowledgeBase.linkTicket`; each adds a Ticket History entry and a realtime `TICKET_UPDATED` event.
- Recommendations create no history.

### Reply box

"Insert Knowledge Base Article" searches published items only.
- It inserts the title and the canonical URL (`buildAbsoluteAppUrl`, i.e. `APP_URL`), optionally with the summary, into the reply text.
- It never sends the reply and never attaches the PDF.
- The button appears only where the existing reply form is shown (`canReply`).

### Draft from a Ticket

**Eligibility** (`isTicketEligibleForKbDraft`, `lib/knowledge-base/ticket-integration-service.ts`), based on the existing Ticket conventions. In this application Resolved and Closed are different states:
- **Resolved:** the status named "Resolved" (`isResolutionStatus`, `lib/resolution-time.ts`, the same rule the Resolve action, the dashboard and Ticket Merge use). It is **not** an `isClosed` status.
- **Closed:** any `isClosed` status.
- **Never eligible:**
  - Cancelled: `cancelReasonId` set by the Cancel action, or a closed status named like "Cancelled" (the same heuristic as `classifyParentLifecycle`).
  - Merged: a merged child, or the system Merged status.
  - Open, In Progress, Pending and every other status.
- The user must also be able to view the Ticket (`canViewTicket`; otherwise 404) and hold `knowledgeBase.create` in some scope (otherwise 403).
- The panel's "Create Knowledge Base Article" button, `GET …/draft-source` (422 if not eligible) and `POST /api/knowledge-base/manage/items` with `sourceTicketId` (422) all apply the same rule.

**Confidentiality.** Published content is visible to every employee, so:
- Nothing is copied automatically. The title is **not** pre-filled. The Ticket title, problem description and each public message are separate checkboxes, all unticked by default; only what the author ticks is inserted, and it remains editable.
- Internal notes, attachments, author identities and the full thread are never offered.
- Obvious emails, phone-like numbers and `password: …`-style secrets are masked. This is **best effort only**: names, customer data and business details are not detected. The form says so.
- The author must tick "I reviewed and edited … removed any personal, customer or confidential information" before the draft can be created.
- The result is always a Draft. Any publish or status fields in the request are ignored.
- The reviewer sees a "started from a support ticket" warning (`derivedFromTicket`) and must confirm the confidentiality review to publish.
- **Source Ticket reference:** shown in management only to users who can view that Ticket. The published view never contains it, even for the author.
- **Leak checks covered by tests:** drafts and unpublished revisions never appear in search results or snippets, recommendations, related items, the Ticket panel or analytics. Feedback and usage on drafts are refused.
- Creating the draft does not change the Ticket.

## 7. Storage

The `lib/knowledge-base/storage.ts` layer reuses `writeAttachmentFile`, which provides:
- mount verification;
- read-back hash verification;
- an exclusive hard-link publish that never overwrites.

**Layout:**
```
<UPLOAD_DIR>/knowledge-base/files/<yyyy-mm>/<uuid>.<ext>   immutable files (PDFs, images)
<UPLOAD_DIR>/knowledge-base/imports/<runId>.zip             import archives (removed when a run finishes)
```

- In Docker, `UPLOAD_DIR=/app/storage/uploads` is the persistent `./uploads` bind mount (`docker-compose.yml`), so Knowledge Base files share the existing persistent volume.
- **Consistency:** the file is written first and the database row second.
  - A failed write never leaves a visible record.
  - A database failure after a write leaves at most an orphan file, which Manage → Imports → Maintenance reports (together with rows whose file is missing).
- The upload limits for Ticket attachments are unchanged. Knowledge Base limits:

| Item | Limit |
|---|---|
| PDF | 50 MB |
| Image | 10 MB |
| Import archive | 300 MB |
| Single entry in an archive | 50 MB |
| Total expanded size | 1 GB |
| Entries per archive | 5,000 |

## 8. Import

The shared service is `lib/knowledge-base/import-service.ts`, used by both the UI (Manage → Imports) and the CLI `scripts/kb-import.ts`.

**Steps:**
1. **Upload:** the archive is streamed into `imports/<runId>.zip` and its sha256 recorded.
   - Because `middleware.ts` runs on `/api/*`, the request body first passes through Next.js middleware. Its default limit is 10 MB, and larger bodies are **silently truncated**. `next.config.ts` therefore sets `experimental.middlewareClientMaxBodySize: "100mb"` (104,857,600 bytes).
   - **Browser upload limit: 95 MB** (`MAX_BROWSER_IMPORT_ARCHIVE_BYTES` in `lib/knowledge-base/import-limits.ts`). That is the middleware limit minus a 5 MB safety margin. The Imports page states this limit. A larger file selected there shows the message straight away, Upload is disabled, and nothing is sent.
   - **Server checks on `POST /api/knowledge-base/manage/imports`:**
     1. A `Content-Length` above 95 MB is rejected with **413** before the body is read. The header carries the client's original size even when middleware has truncated the body.
     2. The received body is counted while it is streamed to disk and rejected with **413** above 95 MB. Truncation only happens above 100 MB, so a truncated body always exceeds 95 MB. It is therefore always reported as too large, never as a corrupt ZIP, even without a `Content-Length`.
     3. If the number of bytes received differs from `Content-Length`, the upload is rejected with **400** `upload_incomplete`.

     A rejected upload leaves no import run and no archive file. The 413 message gives the archive size, the 95 MB limit and the CLI alternative.
   - **Larger archives (up to 300 MB, `MAX_CLI_IMPORT_ARCHIVE_BYTES`, unchanged):** use the CLI (`kb-import.cjs preview <file>`). It reads the file from disk, does not go through HTTP or middleware, and keeps the same preview, authorization and publication checks.
   - If `middlewareClientMaxBodySize` is ever changed, update `MIDDLEWARE_CLIENT_MAX_BODY_BYTES` in `import-limits.ts` to the same value. The browser limit follows automatically, and the import test suite (check L1–L2) fails if the two disagree.
   - Ticket attachment limits are separate and unchanged (10 MB per file, enforced by the attachment routes). `serverActions.bodySizeLimit` stays at 10 MB.
2. **Preview** (no content writes). Writes one `KnowledgeBaseImportEntry` per archive entry with:
   - normalized NFC path, raw name bytes, title, category path, size, SHA-256, page count, extraction status;
   - proposed action: `CREATE`, `SKIP_DUPLICATE`, `POTENTIAL_NEW_VERSION`, `CONFLICT`, `INVALID` or `IGNORED_METADATA`;
   - notes and validation errors.
3. **Archive rules applied during preview:**
   - `__MACOSX`, `.DS_Store` and `._*` entries are ignored.
   - Traversal paths, absolute paths, symlinks, non-PDF files, invalid PDFs, entries over the limits and suspicious compression ratios (> 200:1) are rejected.
   - Names are decoded as UTF-8 (flagged names or the Info-ZIP Unicode path field). Names that are not valid UTF-8 are rejected as INVALID; legacy code pages are never guessed.
   - Top folder → category; nested folders → subcategories; a single wrapping root folder is stripped.
   - Files whose base titles match within a folder are listed as possible version families. Both files are kept; nothing is merged.
4. **Apply:** draft or publish (publish requires `knowledgeBase.publish`). `POTENTIAL_NEW_VERSION` entries need explicit confirmation.
   - Processing runs in bounded slices: an `after()` task in the UI, or a loop in the CLI.
   - A run lease is used, and each entry is claimed atomically, so concurrent processors never duplicate work.
   - Stale `PROCESSING` entries are reset, so a run can be resumed or retried after a crash.
   - A failed entry never publishes a partial item.

**Idempotency:**
- `sourceKey = zip:<normalized path>` (unique on the item) plus the content sha256.
- Re-importing the same archive yields only `SKIP_DUPLICATE` and creates no new items or versions.
- A changed file at the same path becomes `POTENTIAL_NEW_VERSION`; it is never silently overwritten.

**Production CLI** (`scripts/kb-import/cli.ts`):
- Built by `npm run ops:build` into `dist/ops/kb-import.cjs`, following the existing ops convention: an esbuild bundle run with plain `node`, with no tsx and no test stubs.
- `server-only` is aliased to the package's own server build (`server-only/empty.js`); `pdfjs-dist` and `@prisma/client` load from `node_modules`.
- It uses the same import service and the same authorization as the UI.
- Every command needs `--as <email>` for an **active** user with **global** `knowledgeBase.import`; `--publish` additionally needs global `knowledgeBase.publish`.
- Before doing anything, it checks that `UPLOAD_DIR` is a verified mount (the shared attachment-storage verifier, which reads `/proc/self/mountinfo` on Linux) and refuses to run otherwise. Files therefore can never land in a container's ephemeral layer.
- On macOS and other non-Linux systems the mount check is skipped, as for the app itself.

```
node dist/ops/kb-import.cjs check-storage
node dist/ops/kb-import.cjs preview <archive.zip> --as <email> [--json <file>]
node dist/ops/kb-import.cjs apply   <runId> --as <email> [--publish] [--confirm-new-version <entryId,...>]
node dist/ops/kb-import.cjs status|resume|retry|cancel <runId> --as <email>
```

**Docker** (`kinsen-helpdesk-ops` service, `ops` profile):
- The service mounts the same `./uploads:/app/storage/uploads` volume as the app, plus a read-only inbox `./kb-import:/import:ro`.
- `kb-import/` is excluded by `.gitignore` and `.dockerignore`, so archives are never committed or baked into an image.

```
mkdir -p kb-import && cp "knowledge base.zip" kb-import/
docker compose --profile ops build kinsen-helpdesk-ops
docker compose --profile ops run --rm kinsen-helpdesk-ops node dist/ops/kb-import.cjs check-storage
docker compose --profile ops run --rm kinsen-helpdesk-ops node dist/ops/kb-import.cjs preview "/import/knowledge base.zip" --as <admin-email> --json /out/kb-preview.json
#   review ./ops-output/kb-preview.json (expected: 71 CREATE, 83 IGNORED_METADATA, 10 categories, 292 pages, 1 version family)
docker compose --profile ops run --rm kinsen-helpdesk-ops node dist/ops/kb-import.cjs apply <runId> --as <admin-email> --publish
docker compose --profile ops run --rm kinsen-helpdesk-ops node dist/ops/kb-import.cjs status <runId> --as <admin-email>
rm kb-import/"knowledge base.zip"
```

The import can also be done entirely in the UI (Manage → Imports), using the same service.

## 9. API routes

| Route | Methods |
|---|---|
| `/api/knowledge-base/search` | GET |
| `/api/knowledge-base/categories` | GET |
| `/api/knowledge-base/items/[id]` | GET |
| `/api/knowledge-base/items/[id]/search` | GET |
| `/api/knowledge-base/items/[id]/feedback` | POST |
| `/api/knowledge-base/files/[fileId]` | GET |
| `/api/knowledge-base/recommendations` | POST |
| `/api/knowledge-base/usage` | POST |
| `/api/knowledge-base/pdf-worker` | GET |
| `/api/knowledge-base/manage/dashboard` | GET |
| `/api/knowledge-base/manage/analytics` | GET |
| `/api/knowledge-base/manage/items` | GET, POST |
| `/api/knowledge-base/manage/items/[id]` | GET, PATCH |
| `/api/knowledge-base/manage/items/[id]/versions` | POST |
| `/api/knowledge-base/manage/items/[id]/archive` | POST |
| `/api/knowledge-base/manage/items/[id]/assets` | POST |
| `/api/knowledge-base/manage/items/[id]/related` | PUT |
| `/api/knowledge-base/manage/versions/[versionId]` | PATCH |
| `/api/knowledge-base/manage/versions/[versionId]/transition` | POST |
| `/api/knowledge-base/manage/versions/[versionId]/reextract` | POST |
| `/api/knowledge-base/manage/categories` | GET, POST |
| `/api/knowledge-base/manage/categories/[id]` | PATCH, DELETE |
| `/api/knowledge-base/manage/synonyms` | GET, POST |
| `/api/knowledge-base/manage/synonyms/[id]` | PATCH, DELETE |
| `/api/knowledge-base/manage/mappings` | GET, POST (add/remove, item or category level) |
| `/api/knowledge-base/manage/ticket-categories` | GET |
| `/api/knowledge-base/manage/users` | GET |
| `/api/knowledge-base/manage/imports` | GET, POST (raw zip body) |
| `/api/knowledge-base/manage/imports/[id]` | GET, POST (preview / apply / retry / cancel / process) |
| `/api/knowledge-base/manage/maintenance` | GET, POST (orphan files / re-extraction overview) |
| `/api/tickets/[id]/knowledge-base` | GET (panel), POST (link) |
| `/api/tickets/[id]/knowledge-base/[itemId]` | DELETE (unlink) |
| `/api/tickets/[id]/knowledge-base/draft-source` | GET |

## 10. Deployment, backup and recovery

**Deployment**
1. Deploy the code.
2. Run `npx prisma migrate deploy`. The migration is additive: 10 permissions, Administrator grants, new tables and the optional `pg_trgm` extension.
3. Restart.

**New npm dependencies:** `pdfjs-dist`, `yauzl`, `sanitize-html`, `@tiptap/*`. There are no new environment variables and no system packages.

**Request size for ZIP uploads:** `next.config.ts` must contain `experimental.middlewareClientMaxBodySize: "100mb"` (see §8). Without it, any upload over 10 MB is truncated and the server logs `Request body exceeded 10MB for /api/knowledge-base/manage/imports`. The setting is read at build time, so the image must be rebuilt after changing it.

**Production server with a manually edited `next.config.ts`:** this exact change was first applied by hand on the production server. The committed file has the same settings, but git still refuses to pull over a locally modified file. Before the next `git pull` on that server:
1. `git diff next.config.ts`. This should show only the `middlewareClientMaxBodySize: "100mb"` line (comments aside).
2. If so, run `git checkout -- next.config.ts` to discard the local edit, then `git pull`. The pulled version contains the same setting. If the diff shows anything else, stop and review it before discarding.
3. After the pull, `grep middlewareClientMaxBodySize next.config.ts` must show `"100mb"`. Then rebuild the image and restart.

**Backup:**
- The database dump now includes the `KnowledgeBase*` tables.
- The `./uploads` volume now includes `knowledge-base/`.
- Back up both together. A restore needs both; a database restore without the files leaves Documents unopenable (the Maintenance page reports missing files).

**Rollback:**
- The application can be rolled back to the previous version safely; the new tables are simply ignored.
- Dropping the tables is not part of rollback and is not needed.

**Import recovery:**
- `kb-import.cjs status <runId>` shows progress.
- `resume` continues a stalled run (expired lease).
- `retry` re-queues failed entries.
- `cancel` (CLI or UI) stops a run; finished entries remain valid.

**Container durability: pending verification (Docker was not available during development).**

The static review confirms:
- `UPLOAD_DIR=./storage/uploads` resolves to `/app/storage/uploads`. The app and the ops service both bind-mount host `./uploads` there.
- `uploads`, `storage/uploads` and `kb-import` are excluded from the image.
- Writes go through the mount-verified attachment writer.

It still has to be proven on a disposable Docker host (never production) with these steps:
1. `docker compose -p kbaccept build`
2. `docker compose -p kbaccept up -d kinsen-helpdesk-db kinsen-helpdesk`, using a disposable database and an empty `./uploads`.
3. `docker compose -p kbaccept --profile ops run --rm kinsen-helpdesk-ops npx prisma migrate deploy`
4. Import a synthetic collection with `dist/ops/kb-import.cjs preview/apply --publish`, as in §8.
5. Record `sha256sum uploads/knowledge-base/files/*/*` on the host and `GET /api/knowledge-base/files/<id>?download=1` hashes from the app.
6. `docker compose -p kbaccept up -d --force-recreate kinsen-helpdesk` (no `down -v`).
7. Repeat step 5 and compare: identical hashes. Open a PDF in the viewer and run a page-level search.
8. Check that `KnowledgeBaseFile` row counts and paths are unchanged.
9. Run `preview` and `apply` again on the same archive: the run must report every entry as `SKIP_DUPLICATE`, and item, version and file counts must not change.
10. After the recreation in step 6, search for a phrase that occurs only on a later page of one imported PDF and check the result links to that page.
11. Refusal without the durable mount: `docker run --rm --env-file <disposable env file> kbaccept-kinsen-helpdesk-ops node dist/ops/kb-import.cjs check-storage` (the image without the compose volumes) must print `Storage: … NOT VERIFIED` and exit with `Refusing to run: UPLOAD_DIR is not a verified persistent mount`. Run `preview` the same way and check that it also refuses and writes nothing.
12. Check both container contexts: `docker compose -p kbaccept exec kinsen-helpdesk sh -c 'stat -c %d /app/storage/uploads /app'` and the same for a `--profile ops run` of the ops service. The device numbers of `/app/storage/uploads` and `/app` must differ, which shows a separate mount.
13. `docker compose -p kbaccept down -v` removes the disposable stack only. It must never be run against the production project.

## 11. Troubleshooting and limitations

**Troubleshooting**
- **PDF does not render:** the page falls back to the browser viewer or download. Check that `/api/knowledge-base/pdf-worker` returns 200 for a signed-in user.
- **Search misses a business term:** add a synonym group.
- **Extraction EMPTY or FAILED:** the PDF has no text layer. Re-extract after replacing the file.
- **Upload rejected with "Archives uploaded through the browser can be at most 95 MB":** expected for larger archives. Import them with the CLI.
- **The log shows `Request body exceeded …` for an archive under 95 MB:** the middleware setting is missing from the running build. Check `middlewareClientMaxBodySize` in `next.config.ts` and rebuild the image.

**Limitations**
- No OCR.
- No semantic or cross-language matching beyond configured synonyms.
- Imported Documents have no owning Department, so only global managers can manage them until one is set.
- Review reminders appear on the dashboard only; no notifications are sent.
- Link insertion in the Article editor uses the browser's prompt dialog.

## 12. Automated tests and test data isolation

- **Integration suites** (`scripts/test-knowledge-base-*.ts`, registered in the integration gate manifest) run in disposable databases with a per-gate temporary `UPLOAD_DIR`; the gate reports any file left behind there.
- **Browser suite** (`scripts/browser-verify-knowledge-base.ts`) runs against the local app. Everything it creates carries its run id: `BVKB <runId>` names, `bvkb-*-<runId>@kinsen.gr` users and the `zqkb<runId>` search token. Cleanup re-derives every record (including stored PDF files) from these tags, never from in-memory ids, and runs:
  - in `finally`, at the end of every run;
  - on `SIGINT`/`SIGTERM`, before the process exits;
  - at the start of every run, for runs abandoned without cleanup (for example a killed process or machine sleep). Only runs that started more than 90 minutes earlier are treated as abandoned, so a run still in progress is never touched;
  - on demand: `BVKB_CLEANUP_RUN_ID=<runId>` with the same command cleans one run.
- Only these tags are matched. The imported acceptance collection and real users' content are never candidates for test cleanup.
