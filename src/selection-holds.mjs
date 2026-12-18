import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { selectionPackagingRescue } from './selection-packaging.mjs';

// The upper endpoint controls admission. The lower endpoint still controls the second supplier check.
export function meetsMarginFloor(range) {
  return Number.isFinite(range?.[0]) && Number.isFinite(range?.[1]) &&
    range[1] >= BUSINESS_THRESHOLDS.pre_ad_margin_floor;
}

const waitReasons = {
  next_complete_factory: 'wait_second_factory', sp_api_finalist: 'wait_sp_api',
  factory_1688_views: 'wait_1688_gallery', official_patent_views: 'wait_patent_views',
  total_rating_count: 'wait_total_rating_count',
};

export function selectionWaitReason(action, candidate) {
  if (waitReasons[action]) return waitReasons[action];
  const gaps = candidate?.patent_view_gaps ?? [];
  if (gaps.includes('factory_1688_views')) return waitReasons.factory_1688_views;
  if (gaps.includes('official_patent_views')) return waitReasons.official_patent_views;
  if (candidate?.newcomer_cohort?.members?.some(member => member.status === 'qualified' && member.ratings?.value == null)) {
    return waitReasons.total_rating_count;
  }
  return null;
}

export function factoryMarginScreen(screening, candidate) {
  if (candidate.selection_checks?.needs_another_before_cost_kill !== true ||
      !['fail', 'crossing_pass'].includes(screening.status)) return screening;
  const checkedCount = candidate.selection_checks?.checked_factories;
  const reason = checkedCount === 0
    ? '尚未核出独立供应商有效齐套报价，继续核查供应商。'
    : (Number.isSafeInteger(checkedCount) && checkedCount >= 2
      ? `已查 ${checkedCount} 家独立供应商毛利未稳过 30%，继续补查下一家独立供应商。`
      : '首家供应商毛利未稳过 30%，继续查第二家独立供应商。');
  return { ...screening, status: 'pending', second_factory_quote_needed: true, reason };
}

export function applySelectionHold(score, candidate) {
  if (score.effective_disposition === 'private_mold_reserved') return score;
  let baseScore = score;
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
    // A supplied suggestion cannot replace the calculation on the current receipts (shallow-clone instead of mutating caller input).
    if (score.packaging_redesign_shortlist) {
      const { packaging_redesign_shortlist: _omitted, ...withoutShortlist } = score;
      baseScore = withoutShortlist;
    }
  }
  const period = baseScore.operating_periods?.find(p => p.id === baseScore.qualification?.primary_period_id) ?? baseScore;
  const needFactory = period.screening?.conditions?.some(c => c.second_factory_quote_needed === true);
  const calibrate = candidate.selection_checks?.finalist_calibrated === false &&
    period.screening?.conditions?.some(condition => condition.id === 'margin' && ['pass', 'crossing_pass'].includes(condition.status));
  const hold = needFactory || calibrate ? 'pending_evidence' : candidate.selection_hold;
  if (hold !== 'pending_evidence' || ['excluded', 'deferred'].includes(baseScore.queue)) {
    return baseScore;
  }
  const low = candidate.selection_checks?.uncovered_band_low_usd;
  const qualification = { ...baseScore.qualification, counts_toward_target: false, mode: hold };
  if (Number.isFinite(low)) {
    qualification.reasons = [...(qualification.reasons ?? []), `主运营期毛利场景未覆盖已核实的价格带下沿 $${low.toFixed(2)}。`];
  }
  return {
    ...baseScore,
    queue: 'pending',
    effective_disposition: hold,
    qualification,
  };
}
