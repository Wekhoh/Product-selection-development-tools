# Product selection development tools

An independent, open-source product-selection tool for personal use and optional self-hosting.

**Current stage: Revision 59 (`r59`) sole active runtime, 3-layer 2027 FBA/economics engine (`src/rates/`, `src/fba-calculator.mjs`, `src/economics.mjs`), Curatorial Studio (`01 视觉策展室`) HTML report (`src/report.mjs`, `src/report-studio-css.mjs`), provider & Keepa adapters (`src/adapters/`), daily single-item/small-batch CLI entrypoints (`src/phase2-cli.mjs`), audited business-threshold registry (`src/business-thresholds.mjs`), and Scheme A `src/openai/` + subscription `Codex CLI` (`GPT-6.2 Astra`) integration complete.** The offline runner applies 21 mappings (8 groups, 100 points) to explicit local evidence, ranks all qualifying cards (`complete`, `seasonal_eligible`, and `sample_pending_qualifying`) on a unified 85-point objective core, and produces self-contained script-free Chinese decision cards. Historical `r50–r58` frozen replay is archived intact on Git tag `archive/r50-r58-frozen-replay-20261125` (and `docs/archive/design/reference-profile.r58.archived.json`). Importing modules or the profile never starts external requests.

## Run the offline examples

Use Node.js 24 or newer; this repository has zero third-party npm dependencies and no embedded credentials.

For live contact-sheet rendering (`scripts/render_contact_sheet.py`), install `Python 3.11+` with `Pillow` (`python -m pip install Pillow`). Clean clones initialize local state via `node src/phase2-cli.mjs init --db .local/state/selection.sqlite` (store OpenAI credentials at `.local/secrets/openai-credentials.json`; pass `--offline` / `--dry-run` on `redteam-review` when running without a local `Codex` subscription).

```sh
node --test
node src/phase2-cli.mjs export-report --db :memory: --batch fixtures/synthetic-batch.json --profile docs/design/reference-profile.r59.draft.json --output outputs/example
```

Serve and preview rendered HTML reports locally via `serve-report` (`http://127.0.0.1:<port>/...`) rather than opening raw `.html` source in an editor:

```sh
node src/phase2-cli.mjs serve-report --dir outputs/example --port 4179
```

These cards are explicitly synthetic. For live product selection, follow the [active specification](docs/SPEC.md), keep batches, databases, ledgers, and outputs in ignored local directories (`.local/`, `data/`, `outputs/`), and retain original evidence. Consult the [archived input contract](docs/archive/design/TRIAL-INPUT.md) or [archived decisions](docs/archive/DECISIONS.md) only when reviewing an earlier batch or tracing a past decision. A missing total stays unknown; supported points are not scaled to 100.

To include the reviewed source-word-to-form trail, add the optional discovery bundle:

```sh
node src/phase2-cli.mjs export-report --db :memory: --batch fixtures/synthetic-batch.json --profile docs/design/reference-profile.r59.draft.json --discovery fixtures/synthetic-discovery.json --output outputs/example-linked
```

To inspect the SQLite store, daily single-product / batch workflows, OpenAI budget status, offline Terra `xhigh` Batch `.jsonl` builder, and dry-run Gate-4 red-team packet validator on synthetic fixtures (without touching live provider accounts or spending credits):

```sh
node src/phase2-cli.mjs init --db outputs/example-phase2.sqlite
node src/phase2-cli.mjs replay --db outputs/example-phase2.sqlite --batch fixtures/synthetic-batch.json --profile docs/design/reference-profile.r59.draft.json --discovery fixtures/synthetic-discovery.json
node src/phase2-cli.mjs status --db outputs/example-phase2.sqlite
node src/phase2-cli.mjs openai-status --db outputs/example-phase2.sqlite
```

This offline example screens a synthetic form. Without a verified factory quote, its status is `gate1b_pending`. The second command pulls the next forms from the local store.

```sh
node --input-type=module -e "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('outputs', { recursive: true }); writeFileSync('outputs/example-daily-batch.json', JSON.stringify({ as_of_date: '2026-11-27', items: [{ form: { form_id: 'example-desk-tray', product_family_key: 'example-desk-tray', label: 'Synthetic Desk Tray', buyer_task: 'Sort desk tools', saleable_set_composition: [{ component_id: 'tray', qty_per_saleable_set: 1 }] }, asin: 'B0SYNTRAY1', gate1a_scenarios: [{ id: 'sc-40', price_usd: 40, available_date: '2025-05-01', pkg: { length_in: 12, width_in: 8, height_in: 4, unit_weight_lb: 1.5 }, fx_cny_per_usd: 7.2, refund_fraction: 0.04, physical_return_fraction: 0.04, fee_category: 'Home and Kitchen', referral_terms: { referral_fraction: 0.15, refund_admin_fraction: 0.2, refund_admin_cap_usd: 5, minimum_referral_usd: 0.3 }, headhaul_usd: 2.0, collection_rate: 0.005, other_applicable_usd: 0, sales_window: { from: '2027-02-01', through: '2027-10-14' }, storage_window: { from: '2027-02-01', through: '2027-09-30' }, inbound_window: { from: '2027-01-15', through: '2027-10-14' } }] }] }, null, 2));"
node src/phase2-cli.mjs daily-batch --db :memory: --input outputs/example-daily-batch.json --limit 10
node src/phase2-cli.mjs daily-batch --db outputs/example-phase2.sqlite --from-store --limit 10
```

OpenAI budget reconciliation, offline Batch `.jsonl` construction, and Gate-4 red-team review CLI subcommands (paid OpenAI HTTP policy remains `enabled: false` by default; `redteam-review` runs strictly offline when `--dry-run` or `--offline` is supplied, and when run live uses local subscription-backed `codex exec` on `gpt-6.2-astra` at normal/default speed with `max` reasoning):

```sh
node src/phase2-cli.mjs openai-reconcile --db outputs/example-phase2.sqlite --legacy-budget .local/legacy-budget.sqlite3 --monthly-limit-cents 20000
node src/phase2-cli.mjs openai-batch-build --task rights-prescreen --input outputs/rights-items.json --output outputs/rights-batch.jsonl
node src/phase2-cli.mjs redteam-review --packet outputs/packet.json --output outputs/review.json --effort max --dry-run
```

## Daily operator entrypoints & 0→1 blueprint commands

For a fresh selection run from 0→1 to 10 decision cards, `node src/phase2-cli.mjs --help` lists all canonical operator commands (all live assembly, preflight, scoring, and redaction run inside tested `src/` entrypoints—never untracked ad-hoc scripts):

1. **Discovery (keyword & third-party selection tools as primary, social media as auxiliary):**
   - `openai-task --task social-bridge` extracts native English buyer pain points, idiomatic search queries, and companion accessory ideas from auxiliary social/crowdfunding posts before SellerSprite/SIF keyword verification.
   - `dedupe-forms` checks proposed titles, keywords, buyer tasks, and identifiers against persisted leads and forms.
2. **Stage 1–2 visual peer filtering, Keepa steadiness, SP-API calibration & 1688 factory screening:**
   - `price-band` computes category boundaries and the three listing-age price bands. `openai-task --task spec-matcher` accepts ordered peer inputs, including a final partial pack.
   - `sp-api-calibrate` extracts read-only SP-API `catalogItems`, `productFees`, and `listingsRestrictions` calibration before finalist profit evaluation (distinguishing peer brand-gating from white-label category sale bans).
   - `contact-sheet --mode 1688` + `luna-1688-rank` rank 20–40 1688 search-page offers so the operator opens only the top `1–3` source factories; `openai-task --task 1688-vision` checks HD gallery/carton specs and single-factory complete-kit parity.
   - `solve-min-price`, `reverse-1688`, `profit-check`, and `openai-preflight` evaluate 2027 FBA off-peak margins (`max(actual, L×W×H/6000)` volumetric Kaiqi `¥10.0/kg` steady-state headhaul + `>= 5` cartons `$0` placement) and hard-block `< 30%` eliminated items before paid post-Gate-1B OpenAI calls.
3. **Gate 2/3 deep mining, US design patent visual comparison & 1688 inquiry checklist:**
   - `openai-task` runs `--task review-judge`, `--task return-cause-diagnosis` (verbatim 1–3★ return/complaint quotes), `--task rights-prescreen` (resumable background web search), `--task patent-visual-compare` (side-by-side Simplified Chinese comparison of active `USD...` drawings fetched via `fetch-patent-drawings` against 1688 factory photos), and `--task factory-inquiry-1688` (copy-paste 5-bullet Chinese 1688 inquiry checklist, `auto_send_prohibited: true`).
4. **Canonical batch assembly, Gate-4 independent review, 10-card queue & local preview:**
   - `assemble-live-batch --db <sqlite> --spec <live-spec.json> --report-dir <dir>` replays local evidence into an empty or existing database. It records verified complete sets and exact CPC bounds, applies peer rulings, scores once, and binds each evaluation and its evidence to the same form. The CLI writes `result.json`, `index.html`, and their hashes in `receipt.json`. Use `--batch-out <batch.json>` to also export the bound input.
   - `redteam-review` runs Gate-4 independent review on qualifying cards (`--dry-run` / `--offline` for zero-network validation, or live via local subscription `codex exec` on `gpt-6.2-astra` at normal speed with `max` reasoning); confirmed peer comparability rulings are written back and recomputed via `assemble-live-batch`.
   - `single-product` runs single-seed / single-item workflows, `daily-batch --from-store --limit 10` pulls up to 10 unconfirmed non-drill cards on demand from SQLite (resumable after `CAPTCHA_PAUSED` via `resume-1688`), `calibration-track` records owner decisions and sample measurements, `funnel-ledger` reports realized spend/quotas, and `serve-report --dir <dir> --port 4178` serves the rendered Chinese report at `http://127.0.0.1:4178/index.html`.

## Documentation map

| Start here | Purpose |
| --- | --- |
| [Active specification](docs/SPEC.md) | Single active business & workflow specification, model boundaries, and permanent Non-Goals |
| [Selection agent upgrade](docs/SELECTION-AGENT-UPGRADE.md) | 5-direction waiting reservoir (`待查蓄水池`), 5-step anti-skip gates, OpenAI task contracts, anti-omission report rules, and local disk hygiene |
| [Architecture decisions](docs/adr/0001-decouple-steady-state-freight-from-100-set-sourcing.md) | Concise records of hard-to-reverse architectural and business-boundary tradeoffs (`ADR-0001..0005`) |
| [Current state](docs/STATE.md) | Single current outcome, evidence, blockers, and next step |
| [Context router](docs/CONTEXT-ROUTER.md) | Causal history, code/test map, and private source routing |
| [Archived requirements & decisions](docs/archive/PRODUCT.md) | Frozen historical [PRODUCT.md](docs/archive/PRODUCT.md) and [DECISIONS.md](docs/archive/DECISIONS.md) ledgers (superseded by `docs/SPEC.md`) |
| [Active scoring profile (`r59`)](docs/design/reference-profile.r59.draft.json) | 21 item mappings, 100-point budget, 85-pt core ranking, and 3-tier USD CPC curves |
| [Business thresholds registry](src/business-thresholds.mjs) | Single audited frozen source of truth for all owner-confirmed business cutoffs |
| [Provider & OpenAI routing](docs/API-MIGRATION.md) | Scheme A `src/openai/` + subscription `Codex CLI` routing and `$200/month` guardrails |
| [Development workflow](docs/DEVELOPMENT.md) | Engineering conventions, anti-bloat ratchet, and review rules |
| [Domain glossary](GLOSSARY.md) | Shared meanings for discovery, candidates, evidence, and scores |
| [Historical archive](docs/archive/) | Archived `r50–r58` profile (`reference-profile.r58.archived.json`), early drafts, research, and migration notes |

Use this checkout as the single primary repository (`Scheme A`). Start new chats here and follow the [startup instructions in AGENTS.md](AGENTS.md). Public clones contain source, specifications, and synthetic examples; genuine cards, supplier quotations, credentials, and live SQLite ledgers stay strictly in git-ignored `.local/` storage.

Licensed under [Apache 2.0](LICENSE).
