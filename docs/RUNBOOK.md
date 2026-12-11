# Operational Runbook (`Revision 59+`)

Updated: 2026-12-03. Practical operator & coordinator runbook for running, inspecting, resuming, and maintaining the local US Amazon FBA product-selection engine. For business rules see [SPEC.md](SPEC.md); for module boundaries see [ARCHITECTURE.md](ARCHITECTURE.md); for current task state see [STATE.md](STATE.md).

## 1. Minute-0 `$0` Preflight Checklist

Before starting or resuming a live selection batch, run the zero-cost preflight checks:

```powershell
# 1. Inspect sub-second SQLite batch, reservoir, and monthly OpenAI/connector ledger status (< 80 lines)
node src/phase2-cli.mjs status --db .local/state/selection.sqlite

# 2. Verify resumable in-flight cards and next required actions without dispatching network calls
node src/phase2-cli.mjs resume --db .local/state/selection.sqlite
```

Verify four operational conditions before live browsing or paid tasks:
1. **Single SQLite ledger:** `.local/state/selection.sqlite` opens cleanly (`reconcileOnOpen` stays `false` by default; `openai.pending` shows any historical unresolved rows — **never re-POST unresolved attempts lacking a `provider_response_id`**; recover stored `resp_...` attempts strictly via read-only `GET`).
2. **Signed-in Chrome handshake:** Regular Chrome is running (not minimized during initial `--autoConnect` handshake; if `chrome-devtools` `list_pages` times out waiting for connection, click **Allow** on Chrome's remote-debugging bar at `chrome://inspect/#remote-debugging`), and `https://www.1688.com/` shows the signed-in account in the top bar.
3. **Connector balances:** Check free quota endpoints (`sellersprite` `quota_remaining`, `sif` `query_quota`) and confirm `openai.committed_cents < 20000` (`$200/month` ceiling with platform `Auto-recharge OFF`).
4. **Read-only SP-API channel:** Finalist package/fee/restriction checks use locked read-only operations (`catalogItems_getCatalogItem`, `listingsRestrictions_getListingsRestrictions`, `productFees_getMyFeesEstimateForASIN` / `productFees_getMyFeesEstimates` via `sp_api_read_only` or `src/adapters/sp-api.mjs`). **All Amazon store and advertising write actions remain strictly prohibited**, and browsers must **never** open Seller Central or Amazon Ads login/console domains.

---

## 2. Standard Selection, Single-Card & Report Commands

A completed report has a verified JSON/HTML pair and one final hash receipt. For an offline replay, use a copy of the SQLite ledger. Completed paid receipts replay from stored bytes without a credential file or network access. For a task with its original input, run `openai-task --offline --db <ledger-copy> --task <task> --input <original.json> --output <result.json>`. For a pending response with a provider ID, recover the original response with authenticated GET.

To reproduce the frozen November 18 report, use the scorer from Git tag `archive/r50-r58-frozen-replay-20261125` in a temporary checkout. Copy that tag’s default profile and set `revision` and `workflow.scoring_and_ordering.revision` to `57`. Run Node on `cli.mjs` from that tag’s source directory with the frozen `batch.r57.json` and `discovery-bundle.json` as `--input` and `--discovery`, the copied profile as `--profile`, and a fresh temporary directory as `--output`. Compare `result.json` and `index.html` byte for byte with the frozen report.

All live workflows execute through canonical `src/phase2-cli.mjs` entrypoints (never create ad-hoc `.mjs` assembly scripts in `.local/trials/` or `scratch/`):

```powershell
# Start a selection batch with 6 API slots, one 1688 tab, 2 cloud model slots and 2 local Gate-4 slots
node src/phase2-cli.mjs selection-agent-loop --db .local/state/selection.sqlite --batch-id <batch-id> --report-dir .local/trials/<run>/report --limit 10

# Record a fragment containing one or more verified steps for the same specification
node src/phase2-cli.mjs record-card-step --db .local/state/selection.sqlite --batch-id <batch-id> --reservoir-id <uuid> --step <step-name> --input <fragment.json>

# Preview and then resume cards for which the missing evidence can now be obtained
node src/phase2-cli.mjs daily-batch --db .local/state/selection.sqlite --resume-wait wait_1688_gallery --dry-run
node src/phase2-cli.mjs daily-batch --db .local/state/selection.sqlite --resume-wait wait_1688_gallery

# Shrink --limit mid-batch or close out immediately at $0 extra API spend using already-verified cards
node src/phase2-cli.mjs selection-agent-loop --db .local/state/selection.sqlite --batch-id <batch-id> --report-dir .local/trials/<run>/report --limit <lower-n>

# Run on-demand deep research (including 5-bullet "1688 问厂") for an owner-confirmed card in 入选深究夹
node src/phase2-cli.mjs single-product --db .local/state/selection.sqlite --input <card-receipts.json> --rescan --report-dir .local/trials/<run>/single-report

# Re-open a previously scratched non-banned specification (or trigger a manual discovery refill wave)
node src/phase2-cli.mjs daily-batch --db .local/state/selection.sqlite --recheck <reservoir-id>
node src/phase2-cli.mjs selection-agent-loop --db .local/state/selection.sqlite --batch-id <batch-id> --report-dir .local/trials/<run>/report --rescan

# Preview the stored queue without recording a presentation
node src/phase2-cli.mjs daily-batch --db .local/state/selection.sqlite --from-store --dry-run

# Recover a background OpenAI response by attempt ID via read-only GET ($0 duplicate POST risk)
node src/phase2-cli.mjs openai-recover --db .local/state/selection.sqlite --credential-file .local/secrets/openai-credentials.json --attempt-id <attempt-uuid>

# Serve a rendered HTML report over local loopback (always share http://127.0.0.1:<port>/... with the owner)
node src/phase2-cli.mjs serve-report --dir .local/trials/<run>/report --port 4178
```

### Built-in discovery and market observations

`selection-agent-loop` and `resume --run` accept `--connector-module <path-to-local-module.mjs>`. The trusted adapter exports `callTool(tool, params, { provider, marketplace, attempt_id })` and returns the original read-only response. It can export `supports(provider, tool)` to advertise available operations. The SP-API adapter uses the authenticated seller context for restrictions or accepts `sellerId` from the same module.

For specific discovery surfaces, export `discoverySources` as an array or a function receiving the observation date, catalog, cluster crowding and channel yields. Each source names its `channel_id`, `provider`, `tool_name` and `params`, or references a completed `receipt_ref`. The built-in collector reuses current originals and opens supported starting pages that lack evidence. The planner chooses subsequent queries from the observed rows. An incomplete seller catalog stays pending and its observed products remain available.

For the same read-only view sent to Terra, run `node src/phase2-cli.mjs status --db <sqlite-path> --discovery-radar`. It includes the saved catalog, nearest semantic clusters and each channel’s latest observed queries, hits and unobserved areas.

`--offline` reuses local originals and completed model receipts. Completed receipts use the stored account scope and content hash on a replacement machine. New model calls require `--enable --credential-file <file>` and an enabled budget ledger. Missing originals appear in the batch checkpoint with the operation that needs evidence.

### Understanding the Three Progress Counters (`三种十张`)
`status` and `resume` report three distinct stages so early sourcing is never mistaken for final delivery:
- **`sourcing_passed` (`1688 稳过`)**: Single-factory complete-kit bare-goods margin clears `>= 30%` across the full verified price band and passes read-only SP-API calibration.
- **`step5_prequalified` (`Step 5 预入围`)**: Passed review/return mining, rights pre-screen, full-view/PDF `USD` design-patent visual comparison, 85-point objective core scoring, and generated the 5-bullet Chinese `"1688 问厂"` checklist.
- **`gate4_delivered` (`Gate-4 实过交付`)**: Passed per-card `GPT-6.2 Astra` (`service_tier="default"`, `max` reasoning) Gate-4 audit under the 5-material-defect rule and is ready for atomic HTML/JSON publication.

---

## 3. Five 1688 Browser Anti-Slider Rules (`src/sourcing-browser.mjs`)

1. **Single background tab in signed-in Chrome:** Never use the built-in `webview_browser`, never open concurrent 1688 tabs, and **never call `resize_page` or `select_page`**. Open one tab with `new_page({ url: 'https://www.1688.com/', background: true })` and keep active subagents `<= 2`.
2. **Native trusted events only:** Never trigger `.click()` or `dispatchEvent` inside `evaluate_script` (`isTrusted === false` trips `baxia` sliders). Use native `upload_file`, `click`, and `fill` with `includeSnapshot: false`, and write `take_snapshot` output to a temporary `filePath`.
3. **Clean image-search routing:** Upload the verified target-variant main image (matching ASIN, SHA-256, and raster magic bytes) from `https://www.1688.com/` into `air.1688.com/kapp/1688-search/pc-image-search/` (or open a known `detail.1688.com` offer or a public 1688 storefront on its own `.1688.com` subdomain). **Never visit `s.1688.com` text search or use the `(0/6)` plugin overlay.** If the crop box locks onto packaging instead of the item, re-crop at most `1` time + `1` Chinese category word; if still off-target, park as `pending_evidence` (`private_mold_reserved` applies only when image search is on-target and confirms `0` open molds).
4. **Multi-pack `blur` tier-price readback at `1440×900`:** Convert multi-packs to exact total pieces/bags for `100` saleable sets (e.g., `10 pcs/set × 100 sets = 1,000 pcs`), move focus out of the quantity input (`blur`) so tier pricing updates, set page-level `emulate` to `1440×900×1`, and capture the selected SKU row, `广东深圳` destination, and regular settlement bar (excluding green `可再减` subsidies) in **one** clean screenshot — **never save intermediate `step_#.png` walkthrough screenshots**.
5. **Human pacing & 3-way true-slider verification:** Inspect `1` store at a time (`1st` full-interval `>= 30%` complete-kit factory stops immediately; otherwise check `2nd`, and `3rd` only when cheaper comparable kits remain). Report `CAPTCHA_PAUSED` **only** when a visible foreground challenge (`display !== 'none' && visibility !== 'hidden' && width >= 120 && height >= 40`) is confirmed with a screenshot — ignoring script-comment keywords, stale pause banners, and `0×0` hidden iframes. Stop immediately and notify `主人` on a verified slider or expired login.

---

## 4. Reference-Verified Disk Hygiene & Offline Verification

```powershell
# Preview zero-reference walkthrough captures, temp scraps, and superseded scratch scripts and drafts (deletes 0 files)
node src/phase2-cli.mjs prune-local --dry-run --scratch-dir "<brain-dir>/scratch"

# Run full offline regression & repository hygiene suite ($0 API spend)
node --test --test-concurrency=4
```

- **Protected assets (never deleted by `prune-local`):** `.local/secrets/**`, `.local/state/{selection.sqlite*, CANDIDATE-PROGRESS.md, OWNER-OPERATING-NOTES.md}`, frozen `.local/trials/20261118-r57-closure/**`, historical `20261116` / `20261115` request ledgers, and every file directly or transitively referenced by `selection.sqlite` or active published report triplets (`index.html`, `result.json`, `receipt.json`).
- **Owner approval required:** Always run `prune-local --dry-run` first, present the two-bucket manifest (`确认零引用` vs. `拿不准请主人定夺` with paths and MB) to `主人`, and pass `--apply --allow-path <file>` strictly for owner-approved items. Periodically remind `主人` if `%LOCALAPPDATA%\Zeoprix\store-gate\writes.jsonl` grows past `1 GiB` so duplicate rejected handshake lines can be safely compacted while preserving real store-operation records.
