# Architecture Overview (`Revision 59+`)

Updated: 2026-12-10. Single-page architectural map for the zero-dependency Node.js 24 ESM US Amazon FBA product-selection engine. Business rules, 2027 FBA schedules, 21-item scoring weights, and permanent Non-Goals live in [SPEC.md](SPEC.md); waiting-reservoir and anti-skip gates live in [SELECTION-AGENT-UPGRADE.md](SELECTION-AGENT-UPGRADE.md); day-to-day commands and recovery procedures live in [RUNBOOK.md](RUNBOOK.md); engineering discipline lives in [DEVELOPMENT.md](DEVELOPMENT.md).

## 1. Core Architectural Invariants

1. **100% local orchestration & single SQLite source of truth:** All workflow orchestration, persistent browser sessions, connector reservations, semantic crowding vectors, and granular per-card hold states (`wait_sp_api`, `wait_1688_gallery`, `wait_second_factory`, `wait_total_rating_count` vs `owner_deferred_duplicate`) run locally on the operator's machine. `.local/state/selection.sqlite` (WAL mode) is the sole authoritative ledger for waiting-reservoir progress, candidate specifications, 1688 quotes, third-party connector reservations (`api_request_ledger`), and OpenAI spend/recovery (`openai_request_ledger`). Parallel out-of-band `handoff.json` assembly rituals and secondary `spool/` state files are prohibited.
2. **Single decision point per concern (`Deterministic Math × Embeddings × Luna Fast Triage × Terra xhigh / Astra max`):** 100% of 2027 FBA fulfillment/storage/oversize fees, Kaiqi `¥10.0/kg` (+`¥1/kg` bond and material surcharges) nationwide sea-truck headhaul, single-pass `G / R` & `(G - 0.15 * P) / R` margins, `target_goods_cny_for_30pct`, 4 hard kill lines, 21-item `r59` `BigInt` totals, and PII/path scrubbing execute in deterministic functions. Assembly and report layers hold **zero business re-adjudication power** (never equating `review_anomaly_watch` with black-hat merges, never substituting written-review counts for total star ratings, and never auto-awarding `#14` `4/4` from 1688 kit photos without review inspection). `Luna` runs solely when real `1536×768` zero-downscale contact sheets or structured store tags exist; `Terra xhigh` executes multimodal/cross-source reasoning over compact (`<= 5 KB`) Keepa plateau+review fact sheets, full Top-30 `1–3★` reviews, `external_snippets`, 5-year Google Trends, and dual-side product images under mandatory JSON-Schema pre-conclusion checklists; brittle post-hoc word-order/phrasing regex vetoes are prohibited.
3. **Receipt-only production adjudication (`Single Legal Kernel`):** Production entrypoints (`single-product`, `daily-batch`, `selection-agent-loop`, `resume`, and `export-report`) share one receipt-backed single-card adjudication and economics kernel. Unverified caller-supplied derived scores, cross-category return overrides, synthetic comparable cohorts, and unverified quote flags are rejected or held in granular `wait_*` / `pending_evidence` states without halting sibling in-flight cards.

---

## 2. Five-Layer Unidirectional Module Map

Upper layers call strictly downward (`L5 -> L4 -> L3 -> L2 -> L1`); reverse imports, L1 file/network I/O, and presentation-layer score mutations are forbidden.

```mermaid
flowchart TD
    L5["Layer 5: Read-Only Curatorial Studio Report & Thin CLI Dispatch"]
    L4["Layer 4: SQLite Real-Time State Machine & Async Foreground/Background Pipeline"]
    L3["Layer 3: Single-Card Receipt Adjudication, Attribution Locks & 1688 Sourcing"]
    L2["Layer 2: Provider Adapters, Reservation Cache Gate, OpenAI Background & Budget Ledger"]
    L1["Layer 1: Pure Domain Arithmetic, 2027 Rate Tables, Thresholds & Contracts"]

    L5 --> L4
    L5 --> L3
    L5 --> L1
    L4 --> L3
    L4 --> L2
    L4 --> L1
    L3 --> L2
    L3 --> L1
    L2 --> L1
```

| Layer | Maintained Modules | Responsibility & Boundary |
| --- | --- | --- |
| **Layer 1 — Pure Domain Kernel** | `src/business-thresholds.mjs`, `src/contracts.mjs`, `src/candidate-specification.mjs`, `src/observations.mjs`, `src/discovery-channels.mjs`, `src/design-patent-scope.mjs`, `src/sourcing-factories.mjs`, `src/rates/{index,fba-2027-tables,referral-schedules}.mjs`, `src/fba-calculator.mjs`, `src/economics.mjs`, `src/price-band.mjs`, `src/comparable-demand.mjs`, `src/selection-packaging.mjs`, `src/selection-holds.mjs`, `src/scoring.mjs`, `src/peer-comparability-rulings.mjs`, `src/adapters/{keepa,mcp-envelope}.mjs`, `src/utils/{rational,objects,dates,json-schema,raster}.mjs` | Audited business thresholds (`confirmed_at` + `provenance`, including the 5-category Gate-4 recalculation rule), 2027 off-peak sales (`02-01..10-14`) vs. storage (`02-01..09-30`) schedules, leaf-first return-rate fallback, 6-state 1688 factory stop/kill matrix, 3-tier listing-age price band, pure Keepa/MCP envelope math, and 21-item `BigInt` (`10n**18n`) scoring. **Zero filesystem, SQLite, or network I/O (`test/repo-hygiene-ratchet.test.mjs` Rule 10).** |
| **Layer 2 — Connectors, Models & Ledgers** | `src/adapters/{index,sp-api,sellersprite,sif,category-return,task-receipt}.mjs`, `src/provider-guards.mjs`, `src/provider-lookups.mjs`, `src/canonical-evidence-reader.mjs`, `src/selection-artifacts.mjs`, `src/store.mjs`, `src/reservoir-store.mjs`, `src/receipt-verifier.mjs`, `src/openai/{index,background,batch-reconciliation,batch-workflow,budget-ledger,client,codex-runner,decision-answers,embeddings,evidence-review,idempotent-executor,ledger-privacy,patent-visual-compare,peer-spec-matches,pricing,response-envelope,selection-agent-tasks,stage5-return-inquiry,task-request,workflow-tasks}.mjs`, `scripts/{render_contact_sheet,extract_patent_drawings}.py` | SellerSprite/SIF/SP-API `api_request_ledger` reservation + indexed `(payload_sha256, status, provider)` `$0` cache reuse, locked read-only SP-API operation IDs, OpenAI `<=$200/month` realized-spend ledger (`reconcileOnOpen = false` by default, zero billable retries), `/v1/responses` default `background: true` polling with immediate `provider_response_id` persistence and `$0` zero-token `cancelled` settlement, packed `SpecMatcher` (typically 6–8 single-photo peers or 3–4 multi-view peers, up to 16 distinct images), ledger-backed `text-embedding-3-small` vectors, uncapped US design-patent drawing fetch + official PDF extraction (`scripts/extract_patent_drawings.py`), and pre-hash local-path scrubbing (`codex-runner.mjs`). |
| **Layer 3 — Single-Card Adjudication, Sourcing & Pure Renderer** | `src/selection-evidence.mjs`, `src/selection-foreground.mjs`, `src/selection-review.mjs`, `src/selection-presentation.mjs`, `src/selection-ledger.mjs`, `src/card-review-packet.mjs`, `src/sourcing-browser.mjs`, `src/live-assembly.mjs`, `src/pipeline.mjs` (workflow tasks and review attachments), `src/discovery.mjs`, `src/evergreen-scenario.mjs`, `src/review-attachments.mjs`, `src/raw-ingest.mjs` (receipt ingestion and SP-API calibration), `src/report.mjs`, `src/report-selection.mjs`, `src/report-studio-css.mjs`, `src/report-fonts.mjs` | Verifies hashes and derives market dispersion (honest `null` seller share when `sellerId` is absent), BSR-sorted Q31 cohorts (supporting `< 100` exhaustive leaves with `"该小类全榜共 N 款"`), target-leaf return attribution, dual-locked 1688 quotes (`Terra` `1688-vision` receipt + `>= 1440×900` blurred Shenzhen settlement screenshot + real sales unit vs. in-pack piece count), 5-rule 1688 anti-slider browser guards, decoupled pre-finalist SP-API calibration, Step 5 / Gate-4 attachment & 5-defect ruling recomputation, and script-free offline Chinese Curatorial Studio (`01 视觉策展室`) HTML string rendering (loaded on-demand when publishing). |
| **Layer 4 — SQLite State Machine, Async Loop & Replay** | `src/selection-agent-loop.mjs`, `src/selection-loop-intake.mjs`, `src/selection-loop-investigation.mjs`, `src/selection-loop-journal.mjs` | Per-step micro-transaction persistence in SQLite; immediate spec-scoped sealing of `< $29.99`, `2–3`-factory `< 30%`, `private_mold_reserved`, and proven `USD` collisions; non-deadlocking continuation of claimed cards before new claims; background Step 5 (`--step5-concurrency`, default `2`) streaming directly into per-card `GPT-6.2 Astra` Gate-4 audit; `$0` zero-dispatch early closeout when `--limit` is lowered mid-batch; and verified delivery of each adjudicated card. The frozen r57 archive uses its original scorer and renderer. |
| **Layer 5 — Thin CLI Dispatch** | `src/phase2-cli.mjs`, `src/cli/{selection-run,batch-commands,prune-local}.mjs` | Sub-second `< 80`-line `status` / `resume` board reporting the three counts (`1688 稳过 / Step 5 预入围 / Gate-4 实过交付`), per-step `record-card-step`, reference-verified `prune-local` (covering `.local/` and `--scratch-dir`), and loopback HTTP preview (`serve-report`). |

A live card binds its quotes, package, sale price and SP-API corrections before scoring. The cost ledger in `src/economics.mjs` computes the payout fee and both margins. Research receipts refresh judgments on that prepared card. A change to sourcing or pricing rebuilds the evidence and economics. For an older Gate-4 signature, the reader verifies the sealed source and checks whether its six-decimal fee settles to the exact current economic digest.

Completed model receipts are scoped to the account and verified by content hash. The discovery planner handles new social leads. The archived SocialBridge task descriptor reconstructs historical wire requests and validates their receipts.

---

## 3. Asynchronous Foreground / Background Execution & Gate-4 Filtering

Card assembly, Step 5 and Gate-4 share a `CanonicalEvidenceReader` for one observation. It resolves receipt paths, reads each original once and retains its bytes, raw and canonical hashes, unwrapped body and research context. Gate-4 uses the admitted per-ASIN price facts. Image handles in workflow inputs resolve relative to their input file and are authenticated before constructing or replaying a signed request.

1. **Four-lane concurrent pipeline, same-day SQLite cache sharing, and buffered parallel Gate-4**
   - **Lane A (`apiPool`)**: Concurrent read-only SellerSprite (rankings + true full-storefront catalogs), SIF, Keepa, 5-year Google Trends, Exa/YouTube, and SP-API requests with `0 ms` same-day (`as_of_date`) SQLite observation sharing.
   - **Lane B (`browser1688Pool`, concurrency `1`)**: Reuses one background tab in the operator's signed-in Chrome session (`www.1688.com` native `input[type=file]` upload -> `air.1688.com/kapp/1688-search/pc-image-search/` or known `detail.1688.com` / `shop*.1688.com`), capturing the `1440×900` blurred `100`-set settlement screenshot and immediately releasing the tab to the next card.
   - **Lane C (`cloudModelPool`)**: `Luna` (`1536×768` zero-downscale sheets) + `Terra xhigh` (`3–4` adaptive `SpecMatcherPack` on multi-part kits, `5 KB` `MarketObservationJudge`, `VisionInspector1688`, and concurrent Step-5 qualitative/rights/patent judges).
   - **Lane D (Buffered Wave-End Parallel Gate-4 & `core_85` Ranking)**: Streams pre-qualified cards to `target + buffer`, runs `2–3` concurrent local `$0` `GPT-6.2 Astra max` Gate-4 audits, auto-refreshes price bands and auto-fetches finalist SP-API / 1688 gallery views when surviving peers remain `>= 30%`, and delivers the top `N` cards sorted strictly by `core_85` descending.
2. **Owner-confirmed 5-defect Gate-4 recalculation boundary (`gate4_recalculation_findings`):**
   - Gate-4 triggers peer removal / margin recalculation **solely** on 5 material defects: (1) missing functional accessories, (2) mismatched size tier, (3) major material class falsification (e.g., claiming borosilicate when official catalog states soda-lime glass, or plastic vs. solid wood), (4) different structure/buyer task, or (5) miscalculated price/margin.
   - Unspecified sub-grades on web pages (e.g., exact steel/glass sub-number) or inconsistent competitor Seller Central attribute fields route to the card's post-sample `"拿样／1688 问厂待核清单"` without rejecting the card.
3. **Shared batch stop & surface pause gate:**
   - Every billable dispatch (including packed `SpecMatcher` chunks and background Step 5 sub-tasks) checks `dispatch_frozen`, lowered `--limit`, and active surface pauses (`CAPTCHA_PAUSED` / `LOGIN_EXPIRED_PAUSED` / `SP_API_UNAVAILABLE_PAUSED`) before sending any new request. Single-card missing views (`official_patent_views` or `factory_1688_views`) hold only that card in `pending_evidence` without stalling sibling cards.
