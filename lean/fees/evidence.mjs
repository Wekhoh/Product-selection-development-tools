import { digest, evidencePages, receipt } from '../receipts.mjs';
import {
  catalogPackage,
  collectCatalogItemNodes,
  measuredMass,
  metric,
  newListingRestriction,
  referralFromEstimate,
  sizeMatches,
  US,
} from '../../src/adapters/sp-api.mjs';
import { categoryReturnForLeaf } from '../../src/adapters/category-return.mjs';
import { nonemptyStr } from '../../src/utils/objects.mjs';
import { toBigRat, subBigRat, ratCmp } from '../../src/utils/rational.mjs';

const many = (value) => (value == null ? [] : [value].flat());

function amazon(db, id, asin, endpoint) {
  const { ref, body, params } = receipt(db, id, 'sp_api_read_only', 'sp_api');
  const request = params.parameters;
  const batch = endpoint === 'catalogItems_getCatalogItem' && params.endpoint === 'catalogItems_searchCatalogItems';
  const matching = batch
    ? request?.identifiersType === 'ASIN' && Array.isArray(request.identifiers) && request.identifiers.includes(asin)
    : params.endpoint === endpoint && (request?.asin ?? request?.Asin) === asin;
  if (!matching || !request || (request.marketplaceIds && !many(request.marketplaceIds).includes(US))) {
    throw Error('只读 SP-API 回执与目标子体、操作或站点不符');
  }
  return { ref, body, request };
}

// Use the precision printed on the listing for the volume comparison.
function dimensionsOf(raw) {
  if (!nonemptyStr(raw)) return null;
  const box = /^([\d.]+)\s*[x×]\s*([\d.]+)\s*[x×]\s*([\d.]+)\s*([a-z]+)$/i.exec(raw.trim());
  if (!box) return null;
  const dimensions = box.slice(1, 4);
  const unit = box[4];
  const cm = dimensions.map((n) => metric({ value: Number(n), unit }, 'cm'));
  if (!cm.every(Boolean)) return null;
  const factor = metric({ value: 1, unit }, 'cm');
  const volume = (direction) =>
    dimensions.reduce((total, value) => {
      const places = value.split('.')[1]?.length ?? 0;
      return total * (Number(value) + direction * 0.5 * 10 ** -places) * factor;
    }, 1);
  return { cm, volume };
}

function listedMass(raw) {
  const match = nonemptyStr(raw) && /^([\d.]+)\s*([a-z]+)$/i.exec(raw.trim());
  return match ? measuredMass({ value: Number(match[1]), unit: match[2] }, match[1]) : null;
}

function netWeights(row, ref) {
  const item = listedMass(row.weight);
  return item ? [{ ...item, evidence: ref, field: 'weight' }] : [];
}

export function listingMeasurements(row, ref) {
  const box = dimensionsOf(row.pkgDimensions);
  const mass = listedMass(row.pkgWeight);
  const itemWeights = netWeights(row, ref);
  if (!box || !mass) return { pkg: null, itemWeights };
  const maximum = box.volume(1);
  const conflict = [row.dimensions, row.itemDimensions].some(raw => dimensionsOf(raw)?.volume(-1) > maximum);
  const pkg = conflict ? null : { asin: row.asin, source: 'amazon_listing', cm: box.cm, ...mass, evidence: ref };
  return { pkg, itemWeights };
}

// Would the reliable parcel itself print as this net weight in its source
// unit? Never round either input for the actual fee or margin calculation.
function matchesDisplay(parcelKg, { kg, weight: { value, unit } }) {
  if (!/^[\d.]+$/.test(value)) return false;
  const places = value.split('.')[1]?.length ?? 0;
  const halfStep = metric({ unit, value: Number('5e-' + (places + 1)) }, 'kg');
  return !!halfStep && ratCmp(subBigRat(toBigRat(kg), toBigRat(parcelKg)), toBigRat(halfStep)) <= 0;
}

// Compare the highest observed same-child net weight for sensitivity only.
// This cannot supply a missing shipping weight or replace the original.
function checkWeight(pkg, weights) {
  const result = { package: pkg };
  if (!pkg) return result;
  const conflicts = weights.filter((w) => w.kg > pkg.kg).sort((a, b) => b.kg - a.kg);
  if (!conflicts.length) return result;
  const [{ kg: itemKg, field, evidence, weight }] = conflicts;
  result.weightConflict = { asin: pkg.asin, packageKg: pkg.kg, itemKg, field, evidence,
    packageWeight: pkg.weight, itemWeight: weight,
    displayMatch: conflicts.every((net) => matchesDisplay(pkg.kg, net)) };
  if (conflicts.length > 1) result.weightConflict.observations = conflicts;
  result.alternativePackage = { ...pkg, kg: itemKg };
  return result;
}

const positive = (value) => Number.isFinite(value) && value > 0;
export function supported(ref) {
  const id = ref?.id ?? ref?.source_id?.id ?? ref?.source_id ?? ref;
  return nonemptyStr(id) || (Number.isSafeInteger(id) && id > 0);
}

// Only the documented marketplace placeholder cube is excluded. Physical
// measurements from the owner take precedence, even for a very small product.
const usable = (pkg) => pkg && !pkg.cm.every((edge) => edge === 1.15);

export function validPackage(pkg, asin) {
  if (
    !supported(pkg?.evidence) ||
    !positive(pkg.kg) ||
    !Array.isArray(pkg.cm) ||
    pkg.cm.length !== 3 ||
    !pkg.cm.every(positive)
  )
    return false;
  if (pkg.source === 'owner_confirmed_sample') return pkg.asin === asin;
  if (!usable(pkg)) return false;
  if (pkg.source === 'matched_peer') return nonemptyStr(pkg.asin) && pkg.asin !== asin && nonemptyStr(pkg.matchReason);
  return pkg.asin === asin && ['sp_api_catalog', 'amazon_listing'].includes(pkg.source);
}

// Compare the normalized request, including when the receipt is reused.
export function isUnitCatalog(params, asin) {
  if (params?.endpoint !== 'catalogItems_getCatalogItem' || params.region !== 'NA' || params.method !== 'GET') return false;
  // Only the ledger adds this field. The wire request uses marketplaceIds.
  const { marketplace = 'US', parameters: p, ...operation } = params;
  const fields = p?.includedData ?? [];
  return marketplace === 'US' && p?.asin === asin && Array.isArray(p.marketplaceIds) &&
    p.marketplaceIds.length === 1 && p.marketplaceIds[0] === US && Array.isArray(fields) &&
    fields.every(k => ['attributes', 'dimensions', 'summaries'].includes(k)) &&
    Object.keys(p).every(k => ['asin', 'marketplaceIds', 'includedData'].includes(k)) &&
    Object.keys(operation).every(k => ['region', 'endpoint', 'method'].includes(k));
}

// Use only the child and site already checked by catalogPackage.
function catalogFields(body, asin) {
  const node = collectCatalogItemNodes(body).find(n => n.asin === asin);
  const us = r => {
    const site = r?.marketplace_id ?? r?.marketplaceId;
    return r && (!site || site === US);
  };
  const attributes = node.attributes ?? {};
  const summaries = (node.summaries ?? []).filter(us);
  const values = key => many(attributes[key]).filter(us).map(r => r.value).filter(v => v != null);
  const summary = key => summaries.map(r => r[key]).filter(v => v != null);
  return {
    values, items: values('number_of_items'),
    packages: [...values('item_package_quantity'), ...summary('packageQuantity')],
    size: [...values('size'), ...summary('size')], units: many(attributes.unit_count).filter(us),
  };
}

// A bonus, a mixed kit and a single outer box can all have different counts.
export function catalogDetails(db, state, id) {
  const { ref, body } = amazon(db, id, state.asin, 'catalogItems_getCatalogItem');
  if (ref.day !== state.asOf || body.dataStatus === 'NO_DATA') return;
  catalogPackage(body, state.asin, ref);
  const { items, packages, size, units, values } = catalogFields(body, state.asin);
  if (size.some(s => !sizeMatches(state.asin, state.target.sku, s))) return { id, size, status: 'size_mismatch' };
  const details = { id, items, packages };
  if (size.length) details.size = size;
  if (units.length) details.unit_count = units.map(r => ({ value: r.value, unit: r.type?.value }));
  for (const key of ['item_name', 'number_of_pieces', 'included_components', 'bullet_point']) {
    const rows = values(key);
    if (rows.length) details[key] = rows;
  }
  return details;
}

function retailCounts(state) {
  const { components = [], catalogCounts } = state?.spec ?? {};
  if (!catalogCounts) {
    if (components.length === 1) return { items: components[0].perSet };
    return { requireMapping: components.length > 1 };
  }
  const { items, packages, reason, text } = catalogCounts;
  const positiveCount = (value) => Number.isSafeInteger(value) && value > 0;
  const packageOnly = items == null && components.length > 1 && packages != null;
  if (
    (!packageOnly && !positiveCount(items)) ||
    (packages != null && !positiveCount(packages)) ||
    !nonemptyStr(reason) ||
    !nonemptyStr(text) ||
    !state.target.title?.includes(text)
  )
    throw Error('目录件数与零售计量关系缺少依据');
  return { items, packages };
}

export function ownerMeasurement(sample, asin, version) {
  if ((sample.version != null && version != null && sample.version !== version) || !validPackage(sample, asin))
    throw Error('主人实测缺少同款包装、单位或原件依据');
  const { source, cm, kg, evidence } = sample;
  return { asin, source, cm, kg, evidence, ...(version != null && { version }) };
}

function retailPackage(db, input, state, refs) {
  const { asin, catalog, packageAsin, peerCatalog } = input;
  if (
    state &&
    (state.asin !== asin ||
      state.target.asin !== asin ||
      state.spec.asin !== asin ||
      state.spec.version !== state.version)
  )
    throw Error('包装与零售规格版本不符');
  const sample =
    input.package?.source === 'owner_confirmed_sample' ? ownerMeasurement(input.package, asin, state?.version) : null;
  if (!catalog) return { package: sample };
  const expected = { ...retailCounts(state), sku: state?.target.sku };

  function readCatalog(child, id) {
    const { ref, body, request } = amazon(db, id, child, 'catalogItems_getCatalogItem');
    if (state && ref.day !== state.asOf) throw Error('包装目录观察日不符');
    if (request.includedData && !request.includedData.some((k) => k === 'dimensions' || k === 'attributes'))
      throw Error('未请求包装字段');
    refs.set(ref.id, ref);
    const record = catalogPackage(body, child, ref, expected);
    if (expected.items == null && expected.packages != null) {
      const { items, packages } = catalogFields(body, child);
      if (items.length || !packages.length) return { mismatch: true };
    }
    return record;
  }

  const primary = readCatalog(asin, catalog);
  if (sample || primary.mismatch) return { package: sample };
  if (!state) return checkWeight(usable(primary.pkg) ? primary.pkg : null, primary.itemWeights);

  const { discoveries, pages } = evidencePages(db, { pages: [], ...state });
  const listings = [...discoveries, ...pages].flatMap(({ rows, ref }) =>
    rows.filter((row) => row.asin === asin || row.asin === packageAsin).map((row) => ({ row, ref }))
  );
  function selected(record, rows, choice) {
    const official = usable(record.pkg) && record.pkg;
    const boxes = [];
    const weights = [...record.itemWeights];
    for (const { row, ref } of rows) {
      const size = /(?:^|[|,;/])\s*size\s*:\s*([^|,;]+)/i.exec(row.sku)?.[1];
      if (!sizeMatches(asin, expected.sku, size)) {
        refs.set(ref.id, ref);
        return { package: null, mismatch: true };
      }
      // A complete official parcel still needs the listing's net weight, never its box.
      const { pkg, itemWeights } = official ? { itemWeights: netWeights(row, ref) } : listingMeasurements(row, ref);
      if (!official || itemWeights.length || choice) refs.set(ref.id, ref);
      if (usable(pkg)) boxes.push(pkg);
      weights.push(...itemWeights);
    }
    const pkg = official || boxes[0] || null;
    if (boxes.some(box => box.kg !== pkg.kg || box.cm.some((edge, i) => edge !== pkg.cm[i])))
      throw Error('同一子体的包装记录冲突');
    const matched = choice && pkg ? { ...pkg, source: 'matched_peer', matchReason: choice.reason } : pkg;
    return checkWeight(matched, weights);
  }
  const target = selected(
    primary,
    listings.filter(({ row }) => row.asin === asin)
  );
  if (target.package || target.mismatch || !packageAsin || !peerCatalog || packageAsin === asin) return target;
  const choice = state.packagingChoices?.find((item) => item.asin === packageAsin);
  if (!state.packaging?.includes(packageAsin) || !nonemptyStr(choice?.reason) || !nonemptyStr(choice.text))
    throw Error('包装参照缺少实物可比依据');
  const peers = listings.filter(
    ({ row }) => row.asin === packageAsin && row.fulfillment === 'FBA' && row.title?.includes(choice.text)
  );
  if (!peers.length) return { package: null };
  const peer = readCatalog(packageAsin, peerCatalog);
  return peer.mismatch ? { package: null } : selected(peer, peers, choice);
}

export function unitRequest(asin) {
  const parameters = { asin, marketplaceIds: [US], includedData: ['attributes', 'summaries'] };
  return { provider: 'sp_api', tool: 'sp_api_read_only',
    params: { region: 'NA', method: 'GET', endpoint: 'catalogItems_getCatalogItem', parameters } };
}

// Before spending on pricing, only a contradiction independent of fees
// and display precision is decisive. Final costing still checks both.
export function unitStatus(db, state) {
  if (!state || state.frozen || state.superseded) return;
  if (state.step === 'spec' && !state.reads?.some(r => r.catalog) && (!state.access || listingAllowed(state.access)))
    return { request: unitRequest(state.asin) };
  if (!['pricing', 'sourcing'].includes(state.step) || (!state.terms?.catalog && !state.terms?.package)) return state.catalog;
  const details = state.catalog ?? { id: state.terms.catalog };
  const refs = new Map();
  try {
    const { package: pkg, weightConflict } = retailPackage(db, { ...state.terms, asin: state.asin }, state, refs);
    if (weightConflict?.displayMatch === false)
      return { ...details, weightConflict, packageEvidence: pkg.evidence, refs: [...refs.values()] };
    if (pkg) return { ...details, parcel: pkg };
  } catch {
    // A disputed projection cannot block status, corrections or other cases.
    // Costing still requires the original, including every referenced page.
  }
  return { ...details, status: 'unknown' };
}

function feeFacts(db, asin, id) {
  const { ref, body, request } = amazon(db, id, asin, 'productFees_getMyFeesEstimateForASIN');
  return referralFromEstimate(body, request, asin, ref);
}

export function listingAllowed(access) {
  return ['clear', 'brand_only', 'own_label', 'conditional'].includes(access?.status);
}

export function restrictionFacts(db, asin, id, asOf, state) {
  const { ref, body, request } = amazon(db, id, asin, 'listingsRestrictions_getListingsRestrictions');
  if (asOf != null && ref.day !== asOf) throw Error('刊登限制观察日不符');
  if (request.conditionType !== 'new_new') throw Error('需要美国站新品刊登限制');
  const raw = newListingRestriction(body, asin, ref);
  const decision = state?.access?.decision;
  if (raw?.status !== 'pending' || !decision || decision.version !== state.version ||
      digest(state.access.evidence) !== digest(ref)) return raw;
  return { ...raw, decision, status: decision.status };
}

export function unsupportedFees(input) {
  if (input.calculator_verified_override != null || input.fulfillmentUsd != null || input.placement_usd != null)
    return '手填配送或入库费用只能用于诊断';
  if (input.sales_window || input.storage_window || input.inbound_window) return '仅支持已核准的 2027 常规期';
  return null;
}

// Include both sides of a fallback. The day check and the reviewer need
// the same records even when only one furnished a usable rate.
export function feeRefs(facts) {
  return [
    ...(facts.packageRefs ?? [facts.package?.evidence]),
    facts.returnEvidence?.source_id, facts.returnEvidence?.missing_leaf_receipt,
    facts.restriction?.evidence,
    ...(facts.referral ?? []).map(fee => fee.evidence),
  ].filter(Boolean);
}

export function costFacts(db, input, state) {
  const issue = unsupportedFees(input);
  if (issue) throw Error(issue);
  const { asin, nodeIdPath, fx, feeCategory, materialClasses, returns, fees, restrictions, dangerousGoods, shoes } =
    input;
  if (input.coupon != null) throw Error('优惠券必须与各自的历史售价绑定');
  const reports = many(returns).map((id) => receipt(db, id, 'category_demand_report'));
  const rate = categoryReturnForLeaf(nodeIdPath, reports, state?.asOf);
  const refs = new Map();
  const { package: pkg, weightConflict, alternativePackage } = retailPackage(db, input, state, refs);
  return {
    asin,
    fx,
    feeCategory,
    materialClasses,
    dangerousGoods,
    shoes,
    package: pkg,
    ...(weightConflict && { weightConflict, alternativePackage }),
    packageRefs: [...refs.values()],
    returnRate: rate?.value ?? null,
    returnEvidence: rate,
    referral: many(fees)
      .map((id) => feeFacts(db, asin, id))
      .filter(Boolean),
    restriction: restrictions ? restrictionFacts(db, asin, restrictions, state?.asOf, state) : null,
  };
}
