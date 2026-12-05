---
status: accepted
date: 2026-11-29
---

# 0005: Waiting Reservoir and Five-Step Anti-Skip Gates

## Context & Decision

Issue #61 exposed a failure at delivery. A form could be marked as shown before its report existed, or an earlier specification could hide an unseen revision. The five gates in the [selection agent upgrade](../SELECTION-AGENT-UPGRADE.md) bind each decision to its evidence.

- Persist uninvestigated leads across pulls in the waiting reservoir (待查蓄水池). Keep its queue and the owner deep-research folder (入选深究夹) physically separate. The folder reads only owner-confirmed `keep` and `sample_check` rows from `calibration_tracking`, its sole source of truth. <a name="verified-delivery-record"></a>After Gate-4 review and replenishment, write `index.html`, redacted `result.json` and `receipt.json` and verify their SHA-256 bindings on disk. Only then record the delivered set of `(form_id, spec_version)` presentations in one SQLite transaction. A failed export or hash check leaves the whole set eligible for retry.
- Retire both the pre-1688 zero-goods fee-ratio exclusion and the first-factory cost exclusion. A missing Terra vision receipt or screenshot-backed five-field `ui_readback` locks the quote at `pending` and `actual_complete_sets: 0` in memory and SQLite. Stop at the first verified complete kit whose entire margin interval is at least 30%. Before a cost exclusion, inspect two to three distinct complete-kit factories unless a receipt proves that the only comparable factory was checked (`comparable_offers_exhausted: true`). Preserve the packaging-rescue and zero-public-mold dispositions in [SPEC §3.3](../SPEC.md).
- Comparable-demand pagination may end on the final page or at a tail below 10 units/month with explicit descending monthly sales and no cursor gaps. Use `comparable_demand_tail_stop_monthly_sales` for this decision. The separate `zombie_min_monthly_sales` threshold denoises price-band quantiles. Q31 still requires the full leaf BSR Top 100.
- Adopt Option A for `crossing_30pct_interval` (`allow_crossing_auto_paid_step5 = false`). Calculate the objective score locally, show the paid-research gap and continue the pull. Automatic paid Step 5 requires a margin of at least 30% throughout the interval. The owner can trigger that research on demand by moving a crossing card into 入选深究夹.

## Considered Options

- A single presentation flag per form or a second folder table would lose specification history or duplicate the owner's decision. Keep versioned presentations and reuse the existing decision record.
- Paying for every crossing card would spend on leads the owner may never select. Early cost exclusions could discard a viable kit before another factory or its packaging was checked.
- Rebuilding the browser driver and SP-API client would duplicate working access. Use the existing local signed-in Chrome session and read-only MCPs. Revisit standalone adapters only on migration.

## Consequences

- A changed material or bundle may re-enter under its new specification. Only statutory children's products for ages 12 and under and strict date- or holiday-dependent disposables carry a product-wide exclusion. Held cards and owner follow-ups do not consume a fresh-card slot.
- Derive each billable `logicalRequestId` from task, form, specification version and input digest. Check the ledger before dispatch. Replay a usable completed receipt locally. Recover an outstanding request by read-only polling when its provider ID is known, keeping unresolved attempts pending without a second billable POST.
- `prune-local --dry-run` reports three classes. Protect secrets, state, frozen baselines, reconciliation ledgers, active reports and all database- or document-referenced evidence. Only current-step scraps with zero references and no future use or evidentiary value qualify for automatic removal. List historical, superseded and uncertain files with their paths, sizes and reference checks for the owner's item-by-item decision.
