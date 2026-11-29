import { selectionPackagingRescue } from './selection-packaging.mjs';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';

// A batch can score evidence already in hand without invoking any Step 5 executor.
export function crossingObjectiveInputs(item, form, gate, profile) {
  const supplied = item.research_out ?? (item.scored_batch ? { batch: item.scored_batch } : null);
  if (supplied?.batch) return supplied;
  const observed = [gate.early_screen].flat();
  const scenarios = observed.map((screen, index) => {
    const summary = gate.evaluated_scenarios[index];
    const ledger = screen.cost_ledger;
    return {
      id: summary.id,
      quote_id: summary.quote_id,
      declared_scenario_id: summary.declared_scenario_id,
      saleable_unit: ledger.saleable_unit,
      coherent: true,
      assumptions: ledger.assumptions,
      cost_ledger: { ...ledger, id: summary.id },
    };
  });
  return {
    batch: {
      schema_version: 1,
      profile_revision: profile.revision,
      candidates: [{
        ...item.objective_candidate,
        id: form.form_id, label: form.label, form: form.buyer_task,
        economics: { saleable_unit: scenarios[0].saleable_unit, scenarios },
      }],
    },
  };
}

export function factoryMarginScreen(screening, candidate) {
  if (candidate.selection_checks?.needs_another_before_cost_kill !== true ||
      !['fail', 'crossing_pass'].includes(screening.status)) return screening;
  return { ...screening, status: 'pending', second_factory_quote_needed: true,
    reason: '首家源头厂毛利未稳过 30%，继续查第二家独立源头厂。' };
}

export function applySelectionHold(score, candidate) {
  if (score.effective_disposition === 'private_mold_reserved') return score;
  if (candidate.selection_checks) {
    const rescue = selectionPackagingRescue(candidate, score);
    if (rescue) {
      return {
        ...score,
        queue: 'pending',
        effective_disposition: 'packaging_redesign_shortlist',
        qualification: { ...score.qualification, counts_toward_target: false, mode: 'packaging_redesign_shortlist' },
        packaging_redesign_shortlist: rescue,
      };
    }
    // A supplied suggestion cannot replace the calculation on the current receipts.
    if (score.packaging_redesign_shortlist) delete score.packaging_redesign_shortlist;
  }
  const period = score.operating_periods?.find(p => p.id === score.qualification?.primary_period_id) ?? score;
  const needFactory = period.screening?.conditions?.some(c => c.second_factory_quote_needed === true);
  const hold = needFactory ? 'pending_evidence' : candidate.selection_hold;
  if (!['crossing_30pct_interval', 'pending_evidence'].includes(hold) || ['excluded', 'deferred'].includes(score.queue)) return score;
  return {
    ...score,
    queue: 'pending',
    effective_disposition: hold,
    qualification: { ...score.qualification, counts_toward_target: false, mode: hold },
  };
}

export function includeStoredPackagingShortlist(result, stored) {
  if (!stored?.length) return;
  const active = result.packaging_redesign_shortlist ?? [];
  const covered = new Set(active.map(row => row.form_id ?? row.candidate_id ?? row.id));
  const merged = [...active];
  for (const row of stored) {
    if (covered.has(row.form_id)) continue;
    merged.push(row);
    covered.add(row.form_id);
  }
  result.packaging_redesign_shortlist = merged;
}

export function recordSelectionLifecycle(store, form, candidate, score, period, margins) {
  const needsFactory = (period ?? score).screening?.conditions?.some(c => c.second_factory_quote_needed);
  const rescue = score.effective_disposition === 'packaging_redesign_shortlist' && score.packaging_redesign_shortlist;
  if ((needsFactory || rescue) && !['excluded', 'deferred'].includes(score.queue)) {
    const prior = JSON.parse(form.gate1b_result_json ?? 'null');
    store.updateFormLifecycle(form.form_id, 'gate1b_pending', {
      gate1b_result: {
        ...(prior?.spec_sha256 === form.spec_sha256 ? prior : {}),
        status: 'gate1b_pending',
        disposition: rescue ? 'packaging_redesign_shortlist' : 'pending_evidence',
        spec_version: form.spec_version,
        spec_sha256: form.spec_sha256,
        checked_factory_quotes_count: candidate.selection_checks.checked_factories,
        second_factory_quote_needed: !rescue,
        margin_interval_verdict: margins?.[1] < BUSINESS_THRESHOLDS.pre_ad_margin_floor ? 'all_below_30pct' : 'crosses_30pct',
        margin_range: margins,
        reason: rescue ? '已核报价的原包装毛利低于 30%，单边压盒跨档可达标。' : '继续查同规格的独立整套源头厂。',
      },
      packaging_redesign_shortlist: rescue || null,
    });
    return;
  }
  store.updateFormLifecycle(form.form_id, ['excluded', 'deferred'].includes(score.queue) ? score.queue : 'evaluated');
}
