# Operational Runbook (`Revision 59+`)

Updated: 2026-12-16. Practical operator & coordinator runbook for running, inspecting, resuming, and maintaining the local US Amazon FBA product-selection engine. For business rules see [SPEC.md](SPEC.md); for module boundaries see [ARCHITECTURE.md](ARCHITECTURE.md); for current task state see [STATE.md](STATE.md).

## 1. Minute-0 `$0` Preflight Checklist

Before starting or resuming a live selection batch, run the zero-cost preflight checks:

```powershell
# Read a specific batch, its queue and request state
node src/phase2-cli.mjs status --db .local/state/selection.sqlite --batch-id <batch-id>

# 2. Verify resumable in-flight cards and next required actions without dispatching network calls
node src/phase2-cli.mjs resume --db .local/state/selection.sqlite --batch-id <batch-id>
```

Verify four operational conditions before live browsing or paid tasks:
1. **Single SQLite ledger.** `.local/state/selection.sqlite` opens cleanly with `reconcileOnOpen` off by default. **Never re-POST unresolved attempts lacking a `provider_response_id`**. Recover stored `resp_...` attempts strictly via read-only `GET`. A newly uncertain charge stops further paid dispatch. Collect only accepted results by read-only lookup. Preserve all identities and budget exposure. After the owner authorizes safe continuation, isolate affected cards during recovery and release unrelated cards in the original order. No replacement POST, repack or new batch. A missing business fact alone is an evidence wait.
2. **Signed-in Chrome handshake (`1688`, `Reddit`, `Pinterest`, `Etsy`):** Regular Chrome is running (not minimized during initial `--autoConnect` handshake; if `chrome-devtools` `list_pages` times out waiting for connection, click **Allow** on Chrome's remote-debugging bar at `chrome://inspect/#remote-debugging`), and `https://www.1688.com/` (plus `Reddit` / `Pinterest` / `Etsy` when collecting Direction-5 community threads) shows a live signed-in session — **never scrape logged-out collapsed threads or dispatch paid `1688-vision` on logged-out 1688 pages**; pause with `LOGIN_EXPIRED_PAUSED` and ask `主人` to sign back in.
3. **Connector balances & uncapped background convergence:** Check free quota endpoints (`sellersprite` `quota_remaining`, `sif` `query_quota`) and confirm `openai.committed_cents < 20000` (`$200/month` ceiling with platform `Auto-recharge OFF`). Background OpenAI `/v1/responses` deep reasoning and web-search rights checks run to natural completion under read-only `GET` status monitoring without artificial `max_tool_calls` caps or premature local kill timers.
4. **Read-only SP-API channel:** Finalist package/fee/restriction checks use locked read-only operations (`catalogItems_getCatalogItem`, `listingsRestrictions_getListingsRestrictions`, `productFees_getMyFeesEstimateForASIN` / `productFees_getMyFeesEstimates` via `sp_api_read_only` or `src/adapters/sp-api.mjs`). **All Amazon store and advertising write actions remain strictly prohibited**, and browsers must **never** open Seller Central or Amazon Ads login/console domains.

---

## 2. Standard Selection, Single-Card & Report Commands

A completed report has a verified JSON/HTML pair and one final hash receipt. For an offline replay, use a copy of the SQLite ledger. Completed paid receipts replay from stored bytes without a credential file or network access. For a task with its original input, run `openai-task --offline --db <ledger-copy> --task <task> --input <original.json> --output <result.json>`. For a pending response with a provider ID, recover the original response with authenticated GET.

To reproduce the frozen November 18 report, use the scorer from Git tag `archive/r50-r58-frozen-replay-20261125` in a temporary checkout. Copy that tag’s default profile and set `revision` and `workflow.scoring_and_ordering.revision` to `57`. Run Node on `cli.mjs` from that tag’s source directory with the frozen `batch.r57.json` and `discovery-bundle.json` as `--input` and `--discovery`, the copied profile as `--profile`, and a fresh temporary directory as `--output`. Compare `result.json` and `index.html` byte for byte with the frozen report.

All live workflows execute through canonical `src/phase2-cli.mjs` entrypoints (never create ad-hoc `.mjs` assembly scripts in `.local/trials/` or `scratch/`):

```powershell
# Start a selection batch with 6 API slots, one 1688 controller, 2 cloud model slots and 2 local Gate-4 slots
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

# Re-open one non-banned specification only when authorized
node src/phase2-cli.mjs daily-batch --db .local/state/selection.sqlite --recheck <reservoir-id>

# Preview the stored queue without recording a presentation
node src/phase2-cli.mjs daily-batch --db .local/state/selection.sqlite --from-store --dry-run

# Recover a background OpenAI response by attempt ID via read-only GET ($0 duplicate POST risk)
node src/phase2-cli.mjs openai-recover --db .local/state/selection.sqlite --credential-file .local/secrets/openai-credentials.json --attempt-id <attempt-uuid>

# Serve a rendered HTML report over local loopback (always share http://127.0.0.1:<port>/... with the owner)
node src/phase2-cli.mjs serve-report --dir .local/trials/<run>/report --port 4178
```

### Resuming a targeted investigation

Repeat `--stage1-card <id>` for market work only, or `--investigate-card <id>` for a bounded full investigation. Either scope uses reservoir IDs, preserves the original delivery target and stops with a checkpoint before publication. Explicit full scope can use the supplied connector and model executors. Plain `resume --run` inherits the named scope. `--intake-only` preserves it. Use `resume --run --resume-all` to clear the list when ready to let the batch pull from the queue and publish.

On first use include `fx_snapshot` in the manifest with `source` (`settlement` or `central_parity`), `cny_per_usd`, ISO `observed_at` and optional `published_on`. Include a scoped `--owner-sample-checks` file if needed. Both survive resume. For an open pre-snapshot run, attaching a verified rate reopens affected approvals. When the new numbers change a signed decision, the original packet stays in `gate4_history`. Never resubmit an unresolved paid call.

On Curator recovery, look up the exact whole-wave receipt first. Reuse completed work and recover a pending response by its saved provider ID. An unresolved submission with no ID needs reconciliation. Chunks use the first catalog snapshot. A handoff can contain just the missing chunk, with its `input_file` relative to the handoff base. Keep the signed wave suffix and original lead set.

### Built-in discovery and market observations

`selection-agent-loop` and `resume --run` accept `--connector-module <path-to-local-module.mjs>`. The trusted adapter exports `callTool(tool, params, { provider, marketplace, attempt_id })` and returns the original read-only response. It can export `supports(provider, tool)` to advertise available operations. The SP-API adapter uses the authenticated seller context for restrictions or accepts `sellerId` from the same module.

For a file-based tool bridge, read the ready list once and carry each independent `attempt_id` forward. Before sending, confirm that exact attempt is still authorized, reserved, unanswered and unsent, with the same provider, marketplace, tool and parameters. Mark it exclusively, then attach the original response to that attempt. Reconcile unknown outcomes before any retry. A screen decision cannot replace this check.

Use `discoverySources` for a scoped investigation. An array or a function of the observation date, catalog, crowding and channel yields supplies `channel_id`, `provider`, `tool_name` and `params`, or a completed `receipt_ref`. Specifying sources suppresses the default starting pages. Applicable saved receipts can still contribute. Omit this setting for normal discovery. The collector reuses current originals and opens supported starting pages that lack evidence. An incomplete seller catalog stays pending and its observed products remain available.

For the same read-only discovery context sent to Terra, run `node src/phase2-cli.mjs status --db <sqlite-path> --discovery-radar`. It includes the catalog, nearest semantic clusters and each channel’s latest observed queries, hits and unobserved areas.

At an existing checkpoint, compare `investigation_history` with `scope` and `latest_wave`. The history lists the batch's cards in first-recorded order, including completed ones. Compare the product labels, buyer needs and kits. The primary direction identifies a source channel. Multiple brands or channels can represent the same need. A named investigation does not demonstrate default discovery. A default run draws eligible stock before asking for new sources. Flag repeated work in the handoff without changing the queue or requesting a new wave. To inspect only these fields in PowerShell, pipe the command to `ConvertFrom-Json | Select-Object scope,investigation_history,latest_wave | ConvertTo-Json -Depth 8`.

For local experiments only, a host may pass `providers.exploreNext` to `runSelectionAgentLoop` with a fresh `:memory:` store. At most once per invocation, `exploreNext(checkpoint, choices)` receives the claimed history, default `next` and `available` count in the first argument. Start with that summary. Keep the second argument local for on-demand access to every eligible ordinary option. If comparing directions, display identical buyer tasks and kits together and inspect the individual items before choosing. Sharing a description never merges the evidence. Return `{reservoir_id, reason}` for an alternative or `null` to keep the default. The runner rechecks the available slot and queue head before claiming. The CLI and file-backed batches keep their existing order.

`--offline` reuses local originals and completed model receipts. Completed receipts use the stored account scope and content hash on a replacement machine. New model calls require `--enable --credential-file <file>` and an enabled budget ledger. Missing originals appear in the batch checkpoint with the operation that needs evidence.

### Optional host decisions

For an authorized agent-led investigation, pass `--host-dir .local/state/<batch-id>/decisions` on both `selection-agent-loop` and `resume --run`. Keep that private directory outside any served report. An active connector exporting `screeningDecision(question)` takes precedence. File handoff also works with `--offline` and loads no external connector in that mode. Neither path grants lookup or billing authority.

1. Save the latest CLI result in the private batch directory when handing off. Read all `pending_decisions` there. Plain `status` shows work in progress but does not reconstruct question IDs. Open each `file` under the host directory. Its ID binds the batch, specification, actual choices and evidence. Inspect the local images and checked quotes before choosing.
2. Supply one `answers.json` object in that directory mapping each exact ID to its answer below. Retain still-relevant answers across restarts. For example, `{"<id>":{"investigate":false,"reason":"其余链接是同厂重复款，未发现可改变结论的其他报价。"}}` requires evidence for that conclusion. Do not invent a reply to clear the queue.
3. For a batch waiting for evidence, resume with the same scope and host directory. Once enabled, host decisions remain enabled for that batch across disconnects. A missing, invalid or outdated answer leaves the item waiting. Other cards can advance and may already have completed the batch. A remaining question never authorizes reopening a completed or stopped batch. Only the normal workflow can retrieve a selected offer, verify actual quantities, calculate fees and authorize delivery. Check the supplier’s actual SKU and photographs independently of the target description.

| `kind` | What the host receives alongside `target_spec` | Supported answer |
|---|---|---|
| `factory_offer` | Remaining clickable `choices`, original `sheet_images` when available and `checked_quotes` | Return one listed `offer_id` for the pictured variant and full kit. A failed listing can reveal another link from that supplier. Count suppliers by verified identity. A revised specification requires a rank bound to that version. An empty choice leaves the step open. |
| `representative_package` | Real same-spec `choices` when a reliable target box is unavailable | Return `asin` and `reason`. The program uses all measurements from that box. |
| `third_supplier` | Two suppliers checked, `checked_quotes`, `margin_range` and a usable same-spec `ranking` when available | Return a Boolean `investigate` and a `reason`. Choose true only when another quote could change the outcome. The saved `third_supplier_skip_reason` applies to the same specification, checked quotes, available alternatives and upper-margin eligibility. Answer again if the workflow presents a changed question. |
| `bid_coverage` | `entries` and the exact `missing_queries` after all tiers of investigation | Return a Boolean `representative` and a `reason`. Repeating the missing terms is optional. An explicitly conflicting list stays on record and cannot justify scoring the partial bids. Missing bids remain unknown. |

With neither handoff, use the existing shortlist or supply verified fragments with `record-card-step`. A shortlist does not prove exhaustion. Keep actual quotes under `quotes_1688`, the rationale for checking or skipping a third supplier under `third_supplier_reason` or `third_supplier_skip_reason`, and the two analysis records under `selection_evidence.representative_package` or `selection_evidence.bid_coverage`. A manually recorded bid assessment also needs `missing_queries`. For older supplier records, attach the original scoped `offer_rank_input` including its `target_spec` and verified `sheet_images`. A matching inspected SKU can restore kit details, never a missing image or an unverified component.

For a harmless color difference, bind both `target_color` and `selected_color` in the inspected listing and explain the comparison. For a minor missing accessory with a credible cost, include `listing_attributes.accessory_completion` in the original 1688 inspection. Supply the omitted `component_ids`, positive `cost_cny_per_set` for the full shortfall and a `basis` citing the comparable offer, tier and quantity. The model must confirm `functional_match`, `minor_accessory` and those IDs in `component_gaps`. Do not fill in a missing price or treat the planned set as photographed. Keep actual SKU lines and the regular checkout unchanged. The cost ledger and card show the estimate separately.

### Reading batch progress

`status` and plain `resume` show the same snapshot. Supply `--batch-id` to inspect an older run. Without it, `status` selects the latest run.

Use the ordered `in_flight` rows to see each claimed item's `canonical_label`, `primary_direction` and `channels` even before a form exists. Check for repeated product families before deciding whether to suggest further exploration. This view does not alter ranking or require a quota by source.

- `openai.pending` covers the selected account and UTC month. Older unresolved attempts can still block a duplicate request. A zero `dispositions.pending_evidence` can coexist with unfinished cards in `in_flight`. Only the owner can authorize resuming a stopped run, regardless of `dispatch_frozen`.
- `counts.sourcing_passed` counts completed-kit margin estimates whose high reaches 30%. `counts.step5_prequalified` tracks preliminary qualification after further research.
- `progress.reviewed_qualifying` counts qualifying reviewed cards including any unshown reserve. Use `progress.verified_delivered` for published cards. The legacy `counts.gate4_delivered` changes meaning at publication. Older batches can lack intermediate counts.
- `scope` describes the saved run mode, named set size and concurrency limits, not the entire history of the batch. `in_flight[].work_state` separates assigned cards, waiting cards, pending requests and reconciliation. `progress.open_card_requests` counts distinct unresolved card requests. The subset in `progress.reconciliation_required` needs reconciliation and may include old requests on a closed batch. Check wave and budget records separately. A missing provider ID never authorizes a second submission.
- For the most recent wave, compare `latest_wave.source_access` with `intake_counts` by direction. A source may be outside the specified scope, offline, unsupported, missing a receipt or lack usable rows. Available rows with zero plans were not selected for collection. Count source rows, plans, intake receipts, unique leads and newly queued items separately. Older waves may lack these fields.

---

## 3. Five 1688 Browser Anti-Slider Rules (`src/sourcing-browser.mjs`)

1. **Retain task tabs in the existing signed-in Chrome.** Resolve `agent-browser` through the trusted default command. Keep one named connection. After an update, verify the running session version and rebind tabs by their unchanged Chrome target IDs. Discard stale element references. Keep the result page and the supplier pages still needed for follow-up. The host registers each `tabId` and Chrome `targetId` when opening a task page or verifying an official search popup. Reuse that binding only for the same product and offer. Never adopt another user tab, switch by index, open chat, resize the window, use `select_page` or use the built-in webview. Re-read the current tab and login after a switch or restart. Treat missing evidence as pending.
   For multiple pages, the host resolves `context.sourcing_task` to a registered page before reading. Bind that page using Agent Browser and take a fresh snapshot. Return `task_tab` with `agent_browser_tab_list` data, including both IDs and the registered scope (`form_id`, `spec_version`, `spec_sha256`, `offer_id` or `ranking_kind` as applicable). Include a current `logged_in` or `login_verified` readback on the active tab. Check its public account control and pass the relevant `snapshot` lines only to the local guard. A visible 登录 overrides old login flags. On recovery, confirm the registered page has actually finished loading in the foreground before asking the owner to sign in again. A selected tab can still be hidden. Freight, SKU quantities and the tab list cannot prove login. Never persist the account header or tab list in a receipt. Keep one active ID per command. Release the browser while model calls and local calculations run for other products. Keep at most two sourcing agents.
2. **Trusted events.** Use the guarded upload, click and fill commands. Save snapshots to temporary files. For a potential slider, use `agent_browser_get_box` for geometry and `agent_browser_get_styles` for `display` and `visibility` on the same element. Confirm against the screenshot per rule 5. JavaScript probes are read-only. Never use `.click()` or `dispatchEvent` in the page.
3. **Verify the official 以图搜款 control.** On `https://www.1688.com/`, bind the exact native camera input to the visible toolbar button or the visible image-search panel. Check the target ASIN, original main image SHA-256 and raster bytes. Select exactly one file. Verify its preview and the search button inside the same control before submitting. The official panel may show `(1/6)` or `已上传1张图`. File counts and the `multiple` attribute alone cannot identify a camera. Never use chat, inquiry, feedback, extension uploads or `s.1688.com`. Follow only the site-generated single-image result on `air.1688.com/kapp/1688-search/pc-image-search/` or `air.1688.com/kapp/1688-global/sales/search` with `tab=imageSearch` and one image ID. Retain the verified result page even when the site opens a new tab. Known `detail.1688.com` offers, public 1688 storefronts and authorized Direction-4 domestic ranking pages remain available. If the crop box locks onto packaging instead of the item, re-crop at most `1` time + `1` Chinese category word; if still off-target, park as `pending_evidence` (`private_mold_reserved` applies only when image search is on-target and confirms `0` open molds).
   When preparing a shortlist, scan the titles and thumbnails already collected across the result page. Keep the original offer IDs. The default 24 tiles are one sheet. A strong match can appear later. Prefer it over an obvious mismatch in the initial 20–40 candidates. If more evidence could change the result, check unreviewed matches without resubmitting offers already ranked. Distinguish another listing from another supplier.
4. **Multi-pack `blur` tier-price readback at `1440×900` & bare-goods reporting:** Convert multi-packs to exact total pieces/bags for at least `100` saleable sets at the applicable tier (e.g., `10 pcs/set × 100 sets = 1,000 pcs`), move focus out of the quantity input (`blur`) so tier pricing updates, set the page viewport to `1440×900×1`, and capture the selected SKU row, `广东深圳` destination, and regular settlement bar (excluding green `可再减` subsidies) in **one** clean screenshot — **never save intermediate `step_#.png` walkthrough screenshots**. In all chat updates and cards, report only the 1688 bare-goods unit price (`裸货价`), recording any visible page freight strictly as `$0`-impact advisory metadata (`domestic_freight_advisory_cny_total`).
5. **Human pacing & 3-way true-slider verification:** Inspect one supplier at a time for each product (`1st` full-interval `>= 30%` complete-kit factory stops immediately; otherwise check the second if available and only pursue a third if it could change the result). Report `CAPTCHA_PAUSED` **only** when a visible foreground challenge (`display !== 'none' && visibility !== 'hidden' && width >= 120 && height >= 40`) is confirmed with a screenshot — ignoring script-comment keywords, stale pause banners, and `0×0` hidden iframes. Stop immediately on `CAPTCHA_PAUSED` or `LOGIN_EXPIRED_PAUSED` and notify `主人`.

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
