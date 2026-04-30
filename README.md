# Audiobook Tagger Server

A server-backed rebuild of [philipvox/audiobook-tagger-web](https://github.com/philipvox/audiobook-tagger-web) for AudiobookShelf metadata enrichment, with a deliberately different architecture:

- **All configuration is environment-variable driven.** No settings UI, no `localStorage`, no per-session re-entry of API keys.
- **AI enrichment results are persisted to CSV files on disk.** One row per book per run, durable across restarts and editable in any spreadsheet.
- **Push to AudiobookShelf is a separate, explicit step** that reads from those CSVs. Enrichment never touches your library by itself.
- **A validation pane** scans your library for structural metadata problems (bad authors, malformed years, missing series numbers) without calling the AI.
- **A diff preview** in the push pane shows current ABS state vs incoming CSV row, side by side, before any PATCH goes out.
- **Optional SQLite index** for instant file listing and filtered issue queries — CSVs remain the source of truth.

The pipeline:

```
                       ┌─────────────────┐
   Pane 1 (Enrich) ───▶│  Express server │── AI calls ──▶ OpenAI / Anthropic
                       │                 │── PATCH ─────▶ AudiobookShelf
   Pane 2 (Validate) ─▶│   /data/*.csv   │
   Pane 3 (Push)    ──▶│   /data/index.db│ (optional)
                       └─────────────────┘
```

API keys live only in the server process. They never reach the browser.

---

## Quick start (Docker, build locally)

```bash
git clone <this repo>
cd audiobook-tagger-server
cp .env.example .env
$EDITOR .env                  # fill in ABS_BASE_URL, ABS_API_TOKEN, AI_API_KEY
docker compose up -d
open http://localhost:8080
```

## Quick start (Portainer, pull from GHCR)

This is the recommended path for a Synology / homelab Portainer setup, where the build context isn't available.

1. **Fork this repo** to your own GitHub account.
2. **Enable the workflow.** Go to your fork → Actions tab → enable workflows. The first push to `main` (or a manual run) builds the image and publishes to `ghcr.io/<your-username>/<your-fork>:latest`.
3. **Make the GHCR package public** so Portainer can pull without auth:
   `github.com/<you>/<repo>/pkgs/container/<repo>` → ⚙ Package settings → **Change visibility** → Public.
4. **In Portainer:** Stacks → Add stack → Web editor. Paste the contents of `compose.ghcr.yml`, replacing `your-username/audiobook-tagger-server` with your fork's path.
5. **Add environment variables** in the Portainer stack editor (the section below the compose):
   - `ABS_BASE_URL`, `ABS_API_TOKEN`, `AI_API_KEY` are required.
   - Everything else is optional with sensible defaults.
6. **Deploy the stack.** First pull takes a minute; subsequent updates are seconds.

To update later, click **Pull and redeploy** in Portainer (or wire up Watchtower / Portainer's auto-update). The Action retags `:latest` on every push to `main`.

If you keep the GHCR package private, add a registry credential in Portainer (**Settings → Registries → Add registry**) pointing at `ghcr.io` with a GitHub PAT that has `read:packages` scope.

---

## Environment variables

Every knob lives in `.env` (or in the Portainer stack's environment section). The defaults are sane; only the three `*_API_*` lines are strictly required.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `ABS_BASE_URL` | yes | — | AudiobookShelf base URL, no trailing slash |
| `ABS_API_TOKEN` | yes | — | Long-lived ABS API token |
| `ABS_LIBRARY_ID` | no | first library | Pin to a specific library |
| `AI_PROVIDER` | no | `openai` | `openai` or `anthropic` |
| `AI_API_KEY` | yes | — | Provider key |
| `AI_MODEL` | no | provider default | e.g. `gpt-5-nano`, `claude-haiku-4-5-20251001` |
| `AI_BASE_URL` | no | provider default | OpenAI-compatible proxy URL |
| `ENRICH_RUN_CLASSIFICATION` | no | `true` | Run the genres/tags/age/themes/tropes call |
| `ENRICH_RUN_DNA` | no | `true` | Run the BookDNA fingerprint call |
| `ENRICH_RUN_DESCRIPTION` | no | `true` | Run the description validate/rewrite call |
| `ENRICH_RUN_METADATA` | no | `false` | Title/author/series cleanup (off by default; needs filename context ABS doesn't expose) |
| `ENRICH_CONCURRENCY` | no | `3` | Books in flight against the AI provider |
| `GENRE_ENFORCEMENT` | no | `true` | Apply approved-genre list on push |
| `DATA_DIR` | no | `/data` | Where CSVs are written |
| `SQLITE_DB_PATH` | no | `$DATA_DIR/index.db` | SQLite index path. Set to `off` or empty to disable. |
| `PORT` | no | `8080` | HTTP port |
| `LOG_LEVEL` | no | `info` | `info` or `silent` |

See `.env.example` for the full annotated list.

---

## The three panes

### 1. Enrich → CSV

Loads your library from ABS, lets you filter and select books, and runs the AI enrichment pipeline (classification + BookDNA + description) for each selected book. Results stream to a CSV in `/data/enrich-YYYYMMDD-HHmmss-XXXX.csv`.

Each enrichment is fault-isolated per step. A book where the DNA call fails still gets a row written with classification + description fields populated and `steps_failed=dna` recorded.

### 2. Validate

Scans your library for structural problems without calling the AI. Each issue is one row in a `validate-...csv` and (if SQLite is enabled) one row in the `validation_issues` table for instant filtering by severity / type.

Rules implemented (matching the upstream's issue type taxonomy):

| Severity | Issue type | What it catches |
|---|---|---|
| Error | `InvalidAuthor` | Empty, "Unknown", single-token, contains `@` or URL |
| Error | `InvalidSeries` | Series field is just a number |
| Error | `SeriesMatchesAuthor` | Series equals author (scraping artifact) |
| Error | `InconsistentData` (year) | Year outside 1450–current+5 |
| Error | `MissingField` (title) | Title is empty |
| Warning | `SuspiciousAuthor` | Contains digits or "(narrator)"-style markers |
| Warning | `AuthorNeedsNormalization` | ALL CAPS author (auto-fix to title case) |
| Warning | `TitleAllCaps` | ALL CAPS title (auto-fix) |
| Warning | `TitleMatchesSeries` | Title is identical to series name |
| Warning | `SuspiciousTitle` | Title looks like a filename or "Track 03" |
| Warning | `InvalidSequence` | Non-numeric or implausibly large |
| Warning | `InvalidSeries` | Series contains "Book 3" / "Vol 2" |
| Warning | `DescriptionContainsHtml` | HTML tags or entities in description |
| Info | `MissingSequence` | Has series but no sequence number |
| Info | `NarratorMatchesAuthor` | Often correct for memoirs, just a flag |
| Info | `TitleContainsSeriesNumber` | "Book 1: Foo" patterns |
| Info | `DescriptionMissing` / `DescriptionTooShort` | Empty or under 80 chars |
| Info | `MissingField` (genres) | No genres assigned |

The pane lets you filter by severity (Error / Warning / Info) and issue type. The CSV has columns `abs_id, title, author, issue_type, severity, field, value, suggested_value, message, validated_at` so you can triage offline.

**Fix from validation.** The toolbar shows a "Fix N → CSV" button when one or more issues have a `suggested_value` (currently: ALL CAPS authors and titles, which auto-titlecase). Clicking it fetches each affected book's current ABS state, applies every applicable suggestion, and writes a `fix-...csv` to disk. The button then routes you to the Push pane with that CSV pre-loaded and the field toggles already set to series-only (since fix CSVs only populate title/author/series/sequence). Review, dry-run, push.

You can also edit fix CSVs by hand before pushing — they're standard schema.

### 3. CSV → Push

Lists enrichment CSVs, lets you inspect rows, and pushes selected rows to ABS. Three controls deserve callouts:

- **Field toggles** — choose which fields to PATCH (description / genres / tags / series). Series is off by default since enrichment doesn't change title/author/series.
- **Merge tags with existing** — when `tags` is included, fetches each book's current ABS tags and unions them with the CSV row's tags before pushing. The DNA-aware tag policy is then re-applied so the cap still holds. Useful when you've manually curated tags in ABS that you don't want enrichment to overwrite.
- **Diff button (per row)** — opens a side-by-side preview: current ABS values on the left, incoming CSV values on the right, with green chips for additions and red strikethrough for removals. Backed by a single `/api/diff` call that uses the same payload builder as the actual push, so what you see is exactly what would land.

A dry run streams the would-be PATCH payloads to the UI without calling ABS.

---

## CSV file format

Each enrichment run writes one CSV to `$DATA_DIR/enrich-YYYYMMDD-HHmmss-XXXX.csv` plus a sidecar `…meta.json` with run metadata. The CSV is self-describing and stable; appending new columns is backward-compatible.

Multi-value cells use `|` instead of `,` because real book metadata contains commas constantly and pipes essentially never. The push side splits on `|`. You can edit these files in any spreadsheet — the Push pane will use your edits.

Validation runs use a separate `validate-...csv` schema with one row per issue.

---

## SQLite index (optional)

When `SQLITE_DB_PATH` is set (default: `$DATA_DIR/index.db`), the server maintains a parallel SQLite index of CSV runs, enrichment rows, and validation issues. This is **purely an accelerator** — losing the DB never loses data.

What it powers:

- **Instant file listing** — no need to scan every CSV to count rows.
- **Validation pane filtering** — `WHERE severity = 'Error' AND issue_type = 'InvalidAuthor'` instead of in-memory JS scans.
- **Live progress** — partial enrichment runs show up in the UI with current row counts.

Schema is migrated automatically on first boot. Three tables, FK cascade on delete:

- `csv_runs` — one row per CSV file, with summary metadata
- `enrich_rows` — one row per enriched book (denormalized for fast filter, full row JSON for round-tripping)
- `validation_issues` — one row per (book, issue_type)

To disable: set `SQLITE_DB_PATH=off`. The UI shows `sqlite: off` in the config banner and falls back to filesystem scans transparently. The Validate pane will still work (it reads the CSV directly when SQLite isn't there to query), just without filtered queries.

`better-sqlite3` is loaded with a try/catch — if the native binding fails on an exotic platform, the server logs a warning and continues without the index.

---

## How push works

`Push pane → POST /api/push/:filename` with:

```json
{
  "rowIds": ["abs_id_1", "abs_id_2"],
  "fields": { "description": true, "genres": true, "tags": true, "series": false },
  "mergeTags": false,
  "dryRun": false
}
```

For each row:

1. Build an ABS PATCH payload via `buildAbsPayloadFromRow`:
   - Authors: split on `,` and `&`, mapped to `[{id: "new-N", name}]`
   - Narrators: split on `,`, sent as a string array
   - Series: at top level inside `metadata.series`, no `id` field, sequence as string
   - Genres: capped at 3, run through `enforceGenrePolicyWithSplit` if `GENRE_ENFORCEMENT=true`
   - Tags: at the top level of the payload, run through `enforceTagPolicyWithDna`
2. If `mergeTags=true`, fetch the item's current ABS tags, union with incoming, re-apply tag policy.
3. Skip rows where the payload is empty (no fields to update).
4. With `dryRun=true`, stream the would-be payloads without calling ABS.
5. With `dryRun=false`, PATCH `/api/items/:abs_id/media`.

Progress streams as Server-Sent Events.

---

## Architecture

| Path | Purpose |
|---|---|
| `server/index.js` | Express bootstrap; serves `/api/*` and the built SPA from `/dist` |
| `server/config.js` | Loads + validates every env var once, freezes the result, exposes `publicConfig()` for the browser (no secrets) |
| `server/lib/absClient.js` | Talks to ABS — list libraries, paginate items, fetch one item, PATCH metadata |
| `server/lib/aiClient.js` | Talks to OpenAI (Responses API for GPT-5, Chat for older) or Anthropic |
| `server/lib/prompts.js` | Classification / DNA / description / metadata prompts (verbatim from upstream) |
| `server/lib/genres.js` | Approved genre/tag taxonomy + DNA-aware tag policy |
| `server/lib/enrichOne.js` | Per-book pipeline; each step fault-isolated |
| `server/lib/csvStore.js` | Streaming CSV writer with sandboxed paths; integrates SQLite indexing on write |
| `server/lib/sqliteStore.js` | Optional better-sqlite3 index; lazy-loads, degrades gracefully if disabled |
| `server/lib/validation.js` | Pure-function validation rules; no AI, no network |
| `server/lib/absPayload.js` | Build a PATCH payload from a CSV row |
| `server/lib/sse.js` | Tiny Server-Sent Events helper |
| `server/routes/*.js` | Thin HTTP layer over the libs |
| `src/` | React 18 + Vite + Tailwind frontend |

### Streaming endpoints

Four endpoints stream progress as SSE:

- `GET /api/abs/items` — paginate ABS library
- `POST /api/enrich` — per-book enrichment
- `POST /api/validate` — per-book validation
- `POST /api/push/:filename` — per-row push (with optional tag merge)

Browser-side, `src/lib/api.js` parses SSE manually because `EventSource` is GET-only and we need POST.

---

## GitHub Actions / GHCR

The included workflow at `.github/workflows/docker-publish.yml` builds and publishes the image on:

- Push to `main` → tags `latest` + `sha-<short-sha>`
- Git tag `vX.Y.Z` → tags `X.Y.Z`, `X.Y`, `X`, `latest`
- Manual workflow dispatch → custom tag

Authentication uses `GITHUB_TOKEN` (no PAT needed). Multi-arch: `linux/amd64` + `linux/arm64`. Provenance and SBOM attestations enabled.

To enable on your fork:

1. Fork the repo.
2. Go to **Settings → Actions → General → Workflow permissions** → enable **Read and write permissions** (lets the Action push to GHCR).
3. Push to `main`, or click **Actions → Build & publish Docker image → Run workflow**.
4. The Action's summary tells you the published tags. Pull with `docker pull ghcr.io/<you>/<repo>:latest`.

Image size: roughly 200 MB (Node 20-slim base + node_modules + built SPA). Cold pull on a Synology is well under a minute on a decent connection.

**Dependabot** (`.github/dependabot.yml`) is configured to open monthly grouped PRs for npm + GitHub Actions updates. Dev-tool minor/patch bumps are batched into one PR; runtime patches into another; React major upgrades are deliberately ignored (you should opt into those). Pause individual ecosystems by commenting out their `updates:` block.

---

## Differences from upstream

| Aspect | Upstream `audiobook-tagger-web` | This rebuild |
|---|---|---|
| Topology | 100% client-side SPA | Express server + SPA |
| Config | `localStorage`, in-app Settings page | Environment variables only |
| API keys | In the browser | On the server, never exposed |
| ABS access | Direct from browser; Cloudflare Worker proxy fallback | Direct from server (no CORS issue) |
| Enrichment results | In-memory, lost on tab close | Streamed to `/data/*.csv`, durable |
| Push to ABS | Implicit, same session as enrichment | Explicit, separate pane, can use any saved CSV |
| Validation | Client-side scan with modals | Separate pane, writes to CSV + SQLite, filterable |
| Diff before push | None | Per-row side-by-side preview |
| Tag merge | None | Optional per-push toggle |
| State backend | Browser memory | CSV files (source of truth) + optional SQLite index |
| Editability | Inline in the SPA | Edit CSVs in any spreadsheet, push later |

---

## Security notes

- API keys never enter the browser. `GET /api/config` returns `hasToken: true/false` flags, not values.
- The CSV store rejects any filename outside `[A-Za-z0-9._-]+\.csv` and confirms the resolved path is still inside `DATA_DIR` before any read/write/delete. No path traversal.
- The container runs as a non-root user (`tagger`, uid 10001).
- **No auth on the web UI itself** — keep it behind your existing reverse proxy auth (whatever fronts your ABS).

## License

MIT (matching the upstream).
