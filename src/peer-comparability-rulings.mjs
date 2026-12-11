import { finite, nonemptyStr } from './utils/objects.mjs';
import { resolveScenarioComparabilityLinkage } from './scoring.mjs';
import { describePricingPool, pricingReferencePeer, referencePriceEvidence } from './price-band.mjs';

const asinOf = value => typeof value === 'string' ? value.trim().toUpperCase() : '';

const VALID_PEER_COMPARABILITY_RULING_STATUSES = new Set([
  'confirmed_excluded',
  'pending_evidence',
  'confirmed_comparable',
]);

export function normalizeComparabilityTargetKey(raw) {
  if (!nonemptyStr(raw)) return null;
  const upper = raw.trim().toUpperCase();
  const stripped = upper
    .replace(/^(?:(?:PEER|TARGET|COMPETITOR|VARIANT|SUBJECT)[-_:\s]*)*(?:ASIN|PEER|ID)?[-_:\s]+/, '')
    .trim();
  const asinMatch = stripped.match(/^([A-Z0-9]{10})\b/);
  if (asinMatch) return asinMatch[1];
  return stripped || upper;
}

/**
 * Bind formal peer comparability rulings (`confirmed_excluded` / `pending_evidence` / `confirmed_comparable`)
 * to a candidate's current spec identity while preserving raw scenarios, raw quotes, and review history.
 * Pure (non-mutating): returns a cloned candidate object ready for deterministic `scoreBatch` / `renderReport`.
 */
export function applyPeerComparabilityRulings(candidate, rulings, { currentSpecSha = null, currentSpecVersion = null } = {}) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TypeError('applyPeerComparabilityRulings requires a candidate object.');
  }
  const inputList = Array.isArray(rulings) ? rulings : (rulings && typeof rulings === 'object' ? [rulings] : null);
  if (!inputList || inputList.length === 0) {
    throw new TypeError('applyPeerComparabilityRulings requires a non-empty ruling or rulings array.');
  }

  const candId = nonemptyStr(candidate.id)
    ? candidate.id.trim()
    : (nonemptyStr(candidate.candidate_id) ? candidate.candidate_id.trim() : null);
  const resolvedSpecSha = nonemptyStr(currentSpecSha)
    ? currentSpecSha.trim()
    : (nonemptyStr(candidate.spec_sha256)
        ? candidate.spec_sha256.trim()
        : (nonemptyStr(candidate.form_spec_sha256) ? candidate.form_spec_sha256.trim() : null));
  const resolvedSpecVer = Number.isInteger(currentSpecVersion) && currentSpecVersion > 0
    ? currentSpecVersion
    : (Number.isInteger(candidate.spec_version) && candidate.spec_version > 0 ? candidate.spec_version : null);

  const normalizedIncoming = inputList.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError(`Peer comparability ruling at index ${idx} must be an object.`);
    }
    const status = nonemptyStr(raw.status) ? raw.status.trim() : '';
    if (!VALID_PEER_COMPARABILITY_RULING_STATUSES.has(status)) {
      throw new TypeError(
        `Peer comparability ruling at index ${idx} has invalid status "${status}"; expected one of confirmed_excluded, pending_evidence, confirmed_comparable.`,
      );
    }
    const source = nonemptyStr(raw.source) ? raw.source.trim() : '';
    if (!source) {
      throw new TypeError(`Peer comparability ruling at index ${idx} requires a non-empty source.`);
    }
    const reason = nonemptyStr(raw.reason) ? raw.reason.trim() : '';
    if (!reason) {
      throw new TypeError(`Peer comparability ruling at index ${idx} requires a non-empty reason.`);
    }
    const peerRaw = [raw.peer_asin, raw.target_variant_asin, raw.subject_id].find(nonemptyStr) ?? null;
    const scenarioId = nonemptyStr(raw.scenario_id) ? raw.scenario_id.trim() : null;
    if (!peerRaw && !scenarioId) {
      throw new TypeError(`Peer comparability ruling at index ${idx} requires peer_asin, subject_id, or scenario_id.`);
    }
    const peerAsin = peerRaw ? normalizeComparabilityTargetKey(peerRaw) : null;
    const periodId = nonemptyStr(raw.period_id)
      ? raw.period_id.trim()
      : (nonemptyStr(raw.operating_period_id) ? raw.operating_period_id.trim() : null);
    const rulingCandId = nonemptyStr(raw.candidate_id) ? raw.candidate_id.trim() : candId;
    const specSha = nonemptyStr(raw.spec_sha256)
      ? raw.spec_sha256.trim()
      : (nonemptyStr(raw.form_spec_sha256) ? raw.form_spec_sha256.trim() : resolvedSpecSha);
    const specVer = Number.isInteger(raw.spec_version) && raw.spec_version > 0
      ? raw.spec_version
      : resolvedSpecVer;
    const evidence = Array.isArray(raw.evidence)
      ? raw.evidence.filter(nonemptyStr).map(e => e.trim())
      : [];
    return {
      ...(peerAsin ? { peer_asin: peerAsin } : {}),
      ...(nonemptyStr(raw.subject_id) ? { subject_id: raw.subject_id.trim() } : {}),
      ...(scenarioId ? { scenario_id: scenarioId } : {}),
      ...(periodId ? { period_id: periodId } : {}),
      status,
      source,
      reason,
      ...(evidence.length > 0 ? { evidence } : {}),
      ...(rulingCandId ? { candidate_id: rulingCandId } : {}),
      ...(specSha ? { spec_sha256: specSha } : {}),
      ...(specVer !== null ? { spec_version: specVer } : {}),
      ...(raw.stale_spec === true ? { stale_spec: true } : {}),
      ...(nonemptyStr(raw.ruled_at) ? { ruled_at: raw.ruled_at.trim() } : {}),
    };
  });

  const out = structuredClone(candidate);
  const existing = Array.isArray(out.peer_comparability_rulings) ? out.peer_comparability_rulings : [];
  const merged = [...existing];

  const targetSig = entry => {
    const peerKey = normalizeComparabilityTargetKey(entry?.peer_asin ?? entry?.target_variant_asin ?? entry?.subject_id) ?? '';
    const scKey = nonemptyStr(entry?.scenario_id) ? entry.scenario_id.trim() : '';
    const perKey = nonemptyStr(entry?.period_id ?? entry?.operating_period_id)
      ? String(entry.period_id ?? entry.operating_period_id).trim()
      : '';
    const shaKey = nonemptyStr(entry?.spec_sha256 ?? entry?.form_spec_sha256)
      ? String(entry.spec_sha256 ?? entry.form_spec_sha256).trim().toLowerCase()
      : '';
    const verKey = Number.isInteger(entry?.spec_version) ? String(entry.spec_version) : '';
    return `${shaKey}|${verKey}|${perKey}|${peerKey}|${scKey}`;
  };

  for (const nextRuling of normalizedIncoming) {
    const sig = targetSig(nextRuling);
    let prevStatus = null;
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      if (targetSig(merged[i]) === sig) {
        prevStatus = merged[i]?.status ?? null;
        break;
      }
    }
    // Append-only: preserves every prior ruling reason/history and guarantees newest ruling wins.
    merged.push({
      ...nextRuling,
      ...(prevStatus && prevStatus !== nextRuling.status ? { previous_status: prevStatus } : {}),
    });
  }

  out.peer_comparability_rulings = merged;
  return checkSelectionPriceCoverage(out);
}

function isCompanionHolidayPeakOnlyPeriod(p) {
  return Array.isArray(p?.months) &&
    p.months.length > 0 &&
    p.months.length <= 4 &&
    [10, 11, 12].every(m => p.months.includes(m)) &&
    p.months.every(m => m === 10 || m === 11 || m === 12 || m === 1);
}

export function collectPrimaryContainersForChecks(cand) {
  const econ = cand?.economics;
  if (!econ || typeof econ !== 'object') return [];
  if (Array.isArray(econ.operating_periods) && econ.operating_periods.length > 0) {
    // Identify primary vs companion holiday peak periods strictly by months (matching scoring.mjs), NEVER by p.id === 'peak'!
    const nonHolidayPeriods = econ.operating_periods.filter(p => !isCompanionHolidayPeakOnlyPeriod(p));
    const selectedPeriods = nonHolidayPeriods.length > 0 ? nonHolidayPeriods : econ.operating_periods;
    return selectedPeriods.map(p => ({
      container_id: p?.id ?? 'operating_period',
      scenarios: Array.isArray(p?.scenarios) ? p.scenarios : [],
    }));
  }
  return Array.isArray(econ.scenarios)
    ? [{ container_id: 'annual', scenarios: econ.scenarios }]
    : [];
}

export function scenarioAsins(scenario) {
  return [scenario.target_variant_asin, scenario.price_anchor?.target_variant_asin, scenario.peer_asin,
    scenario.cost_ledger?.source_inputs?.peer_asin, scenario.cost_ledger?.source_inputs?.target_variant_asin]
    .map(asinOf).filter(Boolean);
}

function currentPricingScenarios(candidate, period) {
  const periodId = candidate.economics.operating_periods?.length
    ? period.container_id : candidate.economics.operating_period_id;
  return period.scenarios.filter(sc => {
    const ruling = resolveScenarioComparabilityLinkage(sc, candidate, {
      includeAdvisoryReview: false, periodId,
    });
    return ruling?.status !== 'confirmed_excluded' && ruling?.status !== 'pending_evidence';
  });
}

export function primaryPricingAsins(candidate) {
  const periods = collectPrimaryContainersForChecks(candidate);
  return new Set([asinOf(candidate.screening?.reference_price_usd?.target_variant_asin),
    ...periods.flatMap(period => currentPricingScenarios(candidate, period).flatMap(scenarioAsins))].filter(Boolean));
}

// Project signed rulings from the original observations. Both manual adjudication and
// batch assembly call this before measuring scenario coverage against the new floor.
export function checkSelectionPriceCoverage(source, hasPricing = source.selection_checks?.price_band) {
  const candidate = { ...source, selection_checks: { ...source.selection_checks } };
  const checks = candidate.selection_checks;
  if (checks.price_coverage_hold) {
    delete checks.price_coverage_hold;
    if (candidate.selection_hold === 'pending_evidence') delete candidate.selection_hold;
  }
  delete checks.uncovered_band_low_usd;
  const analysis = source.price_band_analysis;
  if (analysis?.mainstream_pool && source.peer_comparability_rulings?.length) {
    const previous = source.screening?.reference_price_usd;
    const original = analysis.before_peer_rulings ?? { mainstream_pool: analysis.mainstream_pool, guardrail: analysis.guardrail,
      mature_regular_band: analysis.mature_regular_band, reference: previous, price_band: checks.price_band };
    const pool = original.mainstream_pool.filter(peer => {
      const ruling = resolveScenarioComparabilityLinkage(null, source, { peerAsinOverride: peer.asin, includeAdvisoryReview: false });
      return !['confirmed_excluded', 'pending_evidence'].includes(ruling?.status);
    });
    if (pool.length !== original.mainstream_pool.length || analysis.before_peer_rulings) {
      const { band, guardrail, anchorWarnings, observedPrices } = describePricingPool(pool, original.guardrail,
        analysis.all_under_90d_blue_ocean, analysis.top_amber_banner_zh);
      const anchorKeys = Object.keys(original.guardrail ?? {});
      const retainedBasis = Object.fromEntries(Object.entries(original.mature_regular_band ?? {}).filter(([key]) => !anchorKeys.includes(key)));
      const regular = pool.length ? { ...retainedBasis, ...anchorWarnings, ...observedPrices, peer_count: pool.length } : null;
      candidate.price_band_analysis = { ...analysis, before_peer_rulings: original, mainstream_pool: pool,
        mainstream_count: pool.length, band, mature_regular_band: regular, regular_band_reference: regular, guardrail };
      const ref = pricingReferencePeer(pool.filter(peer => peer.fulfillment === 'FBA'), original.reference?.target_variant_asin, band.p50_usd);
      const prices = ref ? [band.p25_usd, ref.net_price_usd, band.p75_usd] : [];
      const refEvidence = ref && referencePriceEvidence(ref.asin, ref.net_price_usd, prices, original.reference?.evidence ?? [],
        { flexible: ref.flexible_comparable_pricing, priceOnly: ref.price_reference_only });
      candidate.screening = { ...source.screening, reference_price_usd: ref ? {
        ...(asinOf(ref.asin) === asinOf(original.reference?.target_variant_asin) ? original.reference : {}), ...refEvidence,
        ...(original.reference?.value_range && { value_range: refEvidence.supported_price_range }),
      } : { unit: 'USD', value: null, matched_spec: false } };
      const calibration = source.sp_api_calibration;
      if (calibration && (!ref || asinOf(calibration.asin) !== asinOf(ref.asin))) {
        candidate.sp_api_calibration = { ...calibration, finalist_calibration_complete: false };
        checks.finalist_calibrated = false;
      }
      checks.price_band = Boolean(ref && original.price_band);
      if (!ref) {
        checks.price_coverage_hold = !candidate.selection_hold;
        candidate.selection_hold = 'pending_evidence';
      }
    }
  }
  if (!hasPricing && !checks.price_band) return candidate;
  const ref = candidate.screening?.reference_price_usd;
  const bounds = [candidate.price_band_analysis?.band?.p25_usd, ref?.value,
    ref?.value_range?.[0], ref?.supported_price_range?.[0]].filter(finite);
  if (!bounds.length) return candidate;
  const low = Math.min(...bounds);
  const periods = collectPrimaryContainersForChecks(candidate);
  const coversLow = period => currentPricingScenarios(candidate, period).some(sc =>
    sc.coherent === true && finite(sc.cost_ledger?.price_usd) && sc.cost_ledger.price_usd <= low);
  if (!periods.length || !periods.every(coversLow)) {
    candidate.selection_checks.uncovered_band_low_usd = low;
    checks.price_coverage_hold = !candidate.selection_hold;
    candidate.selection_hold = 'pending_evidence';
  }
  return candidate;
}
