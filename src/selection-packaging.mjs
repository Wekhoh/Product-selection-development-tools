import { isDeepStrictEqual } from 'node:util';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { resolveSharedLedgerPackage } from './economics.mjs';
import { computePackagingRedesignShortlist2027 } from './fba-calculator.mjs';

// Only active, scored off-peak scenarios have a margin we may try to rescue.
// Use the same price, freight, placement, and dates that produced that margin.
function rescueFromScenario(scenario, formId, packages, trims) {
  const input = scenario.input;
  const ledger = input?.cost_ledger;
  const calculated = input?.calculation;
  const quoteId = input?.quote_id ?? ledger?.source_inputs?.quote_id;
  if (!ledger || !quoteId || !scenario.coherence_supported || !scenario.price_anchor_supported ||
      !calculated?.scoring_supported || !Number.isFinite(scenario.margin?.value)) return null;
  const lines = new Map(calculated.lines.map(line => [line.id, line]));
  const procurement = lines.get('procurement')?.amount_usd;
  const domestic = lines.get('domestic_freight')?.amount_usd;
  const headhaul = ledger.headhaul ?? ledger.source_inputs?.headhaul;
  const placement = lines.get('placement')?.fee_basis;
  const split = placement?.split_option ?? placement?.placement_mode ?? ledger.placement_split_option;
  const sales = ledger.fee_context?.sales;
  const storage = ledger.fee_context?.storage;
  const inbound = ledger.fee_context?.inbound;
  const other = lines.get('other_applicable');
  if (![procurement, domestic, other?.amount_usd, lines.get('headhaul')?.amount_usd].every(Number.isFinite) ||
      !split || ![sales, storage, inbound].every(window => window?.from && window.through)) return null;
  // The scorer also accepts packages bound by fee_context.package_ref at the period level.
  const marketPackage = ['sp_api_catalog', 'matched_peer', 'matched_peer_median'].includes(input.package_source);
  const { pkg, conflict } = resolveSharedLedgerPackage(ledger, { externalPackages: marketPackage ? packages : undefined });
  if (!pkg || conflict) return null;
  const rescue = computePackagingRedesignShortlist2027({
    ...ledger,
    pkg,
    price_usd: calculated.price_usd,
    net_effective_price_usd: calculated.price_usd,
    list_price_usd: ledger.list_price_usd ?? calculated.list_price_usd,
    promo_basis_already_net: true,
    landed_domestic_usd: procurement + domestic,
    fx_cny_per_usd: ledger.fx_cny_per_usd ?? ledger.source_inputs?.fx_cny_per_usd,
    headhaul_usd: lines.get('headhaul').amount_usd,
    headhaul,
    headhaul_rate_cny_per_kg: headhaul?.rate_cny_per_kg ?? placement?.headhaul_rate_cny_per_kg,
    headhaul_destination_scope: headhaul?.destination_scope ?? placement?.headhaul_destination_scope,
    steady_state_replenishment: ledger.steady_state_replenishment ?? headhaul?.steady_state_replenishment,
    placement_split_option: split,
    identical_cartons_count: headhaul?.identical_cartons_count ?? placement?.identical_cartons_count,
    carton_count: headhaul?.carton_count ?? placement?.carton_count,
    multi_destination_headhaul_verified: headhaul?.multi_destination_headhaul_verified ?? placement?.multi_destination_headhaul_verified,
    other_applicable_usd: other.amount_usd,
    other_payee: other.payee,
    sales_window: sales,
    storage_window: storage,
    inbound_window: inbound,
    average_inventory_days: lines.get('storage')?.fee_basis?.average_inventory_days ??
      ledger.average_inventory_days ?? BUSINESS_THRESHOLDS.average_inventory_days,
    min_retail_price_usd: BUSINESS_THRESHOLDS.minimum_reference_price_usd,
    margin_floor: BUSINESS_THRESHOLDS.pre_ad_margin_floor,
    max_single_side_overshoot_mm: BUSINESS_THRESHOLDS.borderline_package_rescue_max_mm,
    bare_product_pkg: input?.bare_product_pkg ?? ledger.bare_product_pkg ?? pkg?.bare_product_pkg ?? null,
    bare_product_length_mm: input?.bare_product_length_mm ?? ledger.bare_product_length_mm ?? pkg?.bare_product_length_mm ?? null,
    bare_product_width_mm: input?.bare_product_width_mm ?? ledger.bare_product_width_mm ?? pkg?.bare_product_width_mm ?? null,
    bare_product_height_mm: input?.bare_product_height_mm ?? ledger.bare_product_height_mm ?? pkg?.bare_product_height_mm ?? null,
    min_box_wall_clearance_mm: input?.min_box_wall_clearance_mm ?? ledger.min_box_wall_clearance_mm ?? 0,
    packaging_trim_feasibility: input?.packaging_trim_feasibility ?? ledger.packaging_trim_feasibility,
  }, (trimmed, axis, outcome) => {
    trims.push({ quoteId, trimmed, axis, outcome: { price_usd: calculated.price_usd, ...outcome } });
  });
  if (!rescue.eligible) return null;
  return { ...rescue, form_id: formId, quote_id: quoteId, scenario_id: scenario.id };
}

export function selectionPackagingRescue(candidate, score) {
  const checks = candidate.selection_checks;
  if (!checks || checks.needs_another_before_cost_kill !== false || !(checks.checked_factories > 0) ||
      !checks.price_band || !checks.visual_peers || !checks.pagination || !checks.main_entry ||
      candidate.selection_hold === 'pending_evidence') return null;
  const periods = score.operating_periods ?? [score];
  const period = periods.find(row => row.id === 'off_peak') ??
    periods.find(row => row.id === (score.qualification?.primary_period_id ?? score.qualification?.display_period_id)) ??
    (periods.length === 1 ? periods[0] : null);
  const conditions = period?.screening?.conditions ?? [];
  if (!conditions.some(row => row.id === 'reference_price' && row.status === 'pass') ||
      !conditions.some(row => row.id === 'margin' && row.status === 'fail') ||
      conditions.some(row => row.id !== 'margin' && ['fail', 'defer'].includes(row.status))) return null;
  const economics = period.diagnostics?.economics;
  const upper = economics?.margin_range?.[1];
  if (!Number.isFinite(upper) || upper >= BUSINESS_THRESHOLDS.pre_ad_margin_floor || economics.structural_reason) return null;
  const periodId = economics.operating_period_id ?? period.id;
  const sourcePeriod = candidate.economics?.operating_periods?.find(row => row.id === periodId);
  const packages = sourcePeriod?.packages ?? candidate.economics?.packages;
  const trims = [];
  const rescues = economics.scenarios.filter(scenario => !scenario.excluded_from_active_pricing)
    .map(scenario => rescueFromScenario(scenario, candidate.id, packages, trims)).filter(Boolean);
  rescues.sort((a, b) => a.overshoot_mm - b.overshoot_mm || b.redesigned_margin - a.redesigned_margin);
  const best = rescues[0];
  if (!best) return null;
  // Compare the very same supplier and physical change at each supported selling price.
  const price_outcomes = trims.filter(row => row.quoteId === best.quote_id && row.axis === best.offending_axis &&
    isDeepStrictEqual(row.trimmed, best.redesigned_pkg)).map(row => row.outcome).sort((a, b) => a.price_usd - b.price_usd);
  return { ...best, price_outcomes };
}
