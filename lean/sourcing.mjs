import { readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { BUSINESS_THRESHOLDS as rules, BARE_GOODS_DISCLOSURE_ZH } from '../src/business-thresholds.mjs';
import { validEvidenceDate } from '../src/utils/dates.mjs';
import { canonicalJson, nonemptyStr, sha256Hex } from '../src/utils/objects.mjs';
import { hasValidRasterMagicBytes } from '../src/utils/raster.mjs';
import { addBigRat, divBigRat, mulBigRat, ratCmp, ratToNumber, roundBigRat, toBigRat } from '../src/utils/rational.mjs';

const positive = (n) => Number.isFinite(n) && n > 0;
const count = (n) => Number.isSafeInteger(n) && n > 0;
const instant = (s) => validEvidenceDate(s) && s.includes('T');
const specKey = (spec) => sha256Hex(canonicalJson(spec));
const check = (condition, issue) => {
  if (!condition) throw new EvidenceGap(issue);
};
class EvidenceGap extends Error {}

// root comes from the local evidence store, never the offer or page text.
export function evidenceFile(root, ref) {
  root = realpathSync(root);
  check(root.split(sep).includes('.local'), 'evidence_root');
  check(nonemptyStr(ref?.file) && !isAbsolute(ref.file) && !ref.file.split(/[\\/]/).includes('..'), 'file');
  const file = realpathSync(resolve(root, ref.file));
  const path = relative(root, file);
  check(!isAbsolute(path) && !path.startsWith('..' + sep) && !path.includes(':'), 'file');
  return file;
}

export function original(root, ref, image = false, cache) {
  const file = evidenceFile(root, ref);
  const saved = cache?.get(file);
  const bytes = saved?.bytes ?? readFileSync(file);
  check((saved?.sha256 ?? sha256Hex(bytes)) === ref.sha256, 'file_digest');
  if (image) check(hasValidRasterMagicBytes(bytes, extname(file)), 'image');
  if (!saved) cache?.set(file, { bytes, sha256: ref.sha256 });
  return bytes;
}

function priceLine(line, row) {
  check(
    nonemptyStr(line.sku) &&
      nonemptyStr(line.unit) &&
      positive(line.unitCny) &&
      count(line.qty) &&
      line.sku === row?.sku &&
      line.unit === row.unit &&
      line.qty === row.qty &&
      line.unitCny === row.unitCny,
    'selected_row'
  );
  check(
    Array.isArray(row.tiers) &&
      row.tiers.length &&
      row.tiers.every(
        (t) =>
          count(t?.min) &&
          (t.max == null || (count(t.max) && t.max >= t.min)) &&
          positive(t.unitCny) &&
          (!t.sku || t.sku === row.sku) &&
          (!t.unit || t.unit === row.unit)
      ),
    'tier'
  );
  const tiers = row.tiers.filter((t) => t.min <= row.qty && (t.max == null || t.max >= row.qty));
  const min = Math.max(...tiers.map((t) => t.min));
  check(
    tiers.length > 0 && tiers.every((t) => t.min !== min || t.unitCny === row.unitCny) && nonemptyStr(row.regularBasis),
    'regular_tier'
  );
  return mulBigRat(toBigRat(line.unitCny), toBigRat(line.qty));
}

// Read normal settlement directly when available. First-order reconstruction
// is the only case requiring exact equality with the sum of all regular tiers.
function settlement(record, subtotal) {
  const { regularGoodsCny, firstOrder, paidGoodsCny, firstDiscountCny, firstDiscountBasis } = record;
  check(typeof firstOrder === 'boolean' && record.includesFreight === false, 'goods_scope');
  if (positive(regularGoodsCny) && nonemptyStr(record.regularBasis)) {
    if (record.rows.length === 1) {
      check(
        ratCmp(toBigRat(regularGoodsCny), subtotal) === 0 ||
          [2, 4].some((places) => roundBigRat(subtotal.n, subtotal.d, places) === regularGoodsCny),
        'single_total'
      );
    }
    return { basis: 'regular', regularGoodsCny, reconstructed: false };
  }
  // A promotion alone says nothing about a replenishment order. For an
  // estimate require an independently visible non-promotional tier on each
  // selected row. Its total is computed here, never entered by the caller.
  if (regularGoodsCny == null && nonemptyStr(record.estimateBasis)) {
    check(
      positive(paidGoodsCny) && ratCmp(subtotal, toBigRat(paidGoodsCny)) >= 0 &&
        record.rows.every((row) => row.nonPromotional === true && nonemptyStr(row.regularBasis)),
      'conservative_basis'
    );
    return { basis: 'conservative', estimatedGoodsCny: ratToNumber(subtotal), estimateBasis: record.estimateBasis };
  }
  check(
    regularGoodsCny == null &&
      firstOrder &&
      positive(paidGoodsCny) &&
      positive(firstDiscountCny) &&
      nonemptyStr(firstDiscountBasis) &&
      record.otherDiscounts === false,
    'regular_settlement'
  );
  const restored = addBigRat(toBigRat(paidGoodsCny), toBigRat(firstDiscountCny));
  check(ratCmp(restored, subtotal) === 0, 'first_order_total');
  return { basis: 'reconstructed', regularGoodsCny: ratToNumber(restored), reconstructed: true };
}

function basket(root, spec, selection, record, cache) {
  const { lines, extras = [], coreEvidence } = selection;
  const parts = new Map(spec.components.map((part) => [part.id, part]));
  check(
    parts.size === spec.components.length && [...parts.values()].every((p) => nonemptyStr(p.id) && count(p.perSet)),
    'spec'
  );
  check(
    Array.isArray(lines) &&
      lines.length &&
      Array.isArray(record.rows) &&
      lines.length === record.rows.length &&
      Array.isArray(extras),
    'rows'
  );
  const rows = new Map(record.rows.map((row) => [row.sku, row]));
  check(rows.size === lines.length, 'duplicate_sku');
  check(rows.has(coreEvidence?.sku) && nonemptyStr(coreEvidence.source), 'core_evidence');
  check(typeof coreEvidence.sameUnit === 'boolean', 'confirm_core_and_sales_unit');
  let sets = Infinity;
  let subtotal = toBigRat(0);
  for (const line of lines) {
    const row = rows.get(line.sku);
    const part = parts.get(line.id);
    check(
      part && row && row.id === part.id && row.offer === record.offer && row.factory === record.factory,
      'component'
    );
    check(line.photoSha256 === row.photo?.sha256 && line.photoSha256 !== record.screen.sha256, 'sku_image');
    original(root, row.photo, true, cache);
    subtotal = addBigRat(subtotal, priceLine(line, row));
    // qty and moq are supplier sale units. The kit needs perSet individual pieces.
    check(count(row.pieces) && count(row.multiple) && (row.moq == null || count(row.moq)), 'pack');
    const needed = Math.ceil((rules.min_order_units * part.perSet) / row.pieces);
    const quantity = Math.ceil(Math.max(needed, row.moq ?? 1) / row.multiple) * row.multiple;
    check(row.qty === quantity && Number.isSafeInteger(row.qty * row.pieces), 'quantity');
    sets = Math.min(sets, Math.floor((row.qty * row.pieces) / part.perSet));
    parts.delete(line.id);
    // One billed SKU can contain the main item and its factory-packed accessories.
    // Do not invent a second checkout row or treat missing parts as included.
    if (row.included || line.included) {
      check(
        Array.isArray(row.included) &&
          row.included.length &&
          Array.isArray(line.included) &&
          canonicalJson(row.included) === canonicalJson(line.included),
        'kit_binding'
      );
      for (const { id, pieces, basis } of row.included) {
        const included = parts.get(id);
        check(
          included &&
            count(pieces) &&
            nonemptyStr(basis) &&
            BigInt(pieces) * BigInt(part.perSet) === BigInt(row.pieces) * BigInt(included.perSet),
          'kit_contents'
        );
        parts.delete(id);
      }
    }
    rows.delete(line.sku);
  }
  let extra = toBigRat(0);
  for (const item of extras) {
    const part = parts.get(item.id);
    check(
      selection.grade === 'yellow' &&
        part?.accessory === true &&
        part.perSet === item.qty &&
        positive(item.unitCny) &&
        nonemptyStr(item.basis) &&
        nonemptyStr(part.approval),
      'accessory'
    );
    extra = addBigRat(extra, mulBigRat(toBigRat(item.qty), toBigRat(item.unitCny)));
    parts.delete(item.id);
  }
  check(!parts.size && sets >= rules.min_order_units, 'incomplete_kit');
  const paid = settlement(record, subtotal);
  const factoryUnit = divBigRat(paid.basis === 'conservative' ? subtotal : toBigRat(paid.regularGoodsCny), toBigRat(sets));
  return {
    ...paid,
    sets,
    lineTotalCny: ratToNumber(subtotal),
    factoryComplete: !extras.length,
    selfAssembly: lines.length > 1 || record.rows.some((row) =>
      spec.components.find((part) => part.id === row.id).perSet > row.pieces),
    extraCnyPerSet: ratToNumber(extra),
    goodsCnyPerSet: ratToNumber(addBigRat(factoryUnit, extra)),
  };
}

// The operator judges compatibility from the originals. The saved readback
// binds that choice to the actual SKU, selected quantities and same checkout.
export function quote({ root, spec, selection, receipt, window } = {}, cache) {
  const pending = { valid: false, status: 'pending', sets: 0, goodsCnyPerSet: null, selection, receipt };
  if (selection?.grade === 'red' && nonemptyStr(selection.mismatch) && nonemptyStr(selection.reason)) {
    return { ...pending, status: 'mismatch', issue: selection.reason };
  }
  try {
    check(['green', 'yellow'].includes(selection?.grade) && nonemptyStr(selection.reason), 'match');
    if (selection.grade === 'yellow')
      check([selection.difference, selection.adverse, selection.check].every(nonemptyStr), 'yellow_basis');
    if (selection.priceConflicts != null)
      check(Array.isArray(selection.priceConflicts) && selection.priceConflicts.every((c) =>
        c?.scope === 'price' && [c.asin, c.feature, c.impact].every(nonemptyStr)), 'price_conflict');
    check(
      nonemptyStr(spec?.asin) && count(spec.version) && Array.isArray(spec.components) && spec.components.length,
      'spec'
    );
    check(nonemptyStr(root), 'evidence_root');
    root = realpathSync(root);
    check(root.split(sep).includes('.local'), 'evidence_root');
    const record = JSON.parse(original(root, receipt, false, cache).toString('utf8'));
    const specHash = specKey(spec);
    check(
      record.specHash === specHash &&
        nonemptyStr(record.factory) &&
        nonemptyStr(record.offer) &&
        record.offer === selection.offer &&
        record.factory === selection.factory,
      'binding'
    );
    const { observedAt, expiresAt, ui } = record;
    check(
      [window?.start, window?.end, observedAt].every(instant) &&
        Date.parse(window.start) <= Date.parse(observedAt) &&
        Date.parse(observedAt) <= Date.parse(window.end) &&
        (expiresAt == null || (instant(expiresAt) && Date.parse(expiresAt) >= Date.parse(window.end))),
      'window'
    );
    check(
      ui?.loggedIn === true &&
        ui.selectedVisible === true &&
        ui.settlementVisible === true &&
        ui.blurred === true &&
        ui.applied === true &&
        count(ui.width) &&
        ui.width >= rules.min_1688_viewport_width_px &&
        count(ui.height) &&
        ui.height >= rules.min_1688_viewport_height_px &&
        ui.destination === '广东深圳',
      'checkout'
    );
    original(root, record.screen, true, cache);
    const attributes = record.attributes ?? [];
    check(Array.isArray(attributes) && attributes.every((a) => nonemptyStr(a?.name) && nonemptyStr(a.value)), 'attributes');
    const values = basket(root, spec, selection, record, cache);
    const {
      offer,
      factory,
      aliases = [],
      screen,
      rows,
      firstOrder,
      paidGoodsCny,
      firstDiscountCny,
      freightCny,
    } = record;
    check(Array.isArray(aliases) && aliases.every(nonemptyStr), 'factory');
    return {
      valid: selection.coreEvidence.sameUnit,
      ...(!selection.coreEvidence.sameUnit && { issue: 'different_core_or_sales_unit' }),
      status: !selection.coreEvidence.sameUnit ? 'mismatch' : values.basis === 'conservative' ? 'estimated' : 'verified',
      specHash,
      unverifiedDocuments: attributes.filter((a) => a.unverifiedDocument === true).map(({ name, value }) => ({ name, value })),
      selection,
      receipt,
      offer,
      factory,
      aliases,
      observedAt,
      expiresAt,
      screen,
      rows,
      firstOrder,
      paidGoodsCny,
      firstDiscountCny,
      freightCny,
      disclosure: BARE_GOODS_DISCLOSURE_ZH,
      ...values,
    };
  } catch (err) {
    if (err instanceof EvidenceGap) return { ...pending, issue: err.message };
    if (err.code || err instanceof SyntaxError || err instanceof TypeError)
      return { ...pending, issue: 'invalid_evidence' };
    throw err;
  }
}

// One supplier may appear under several shop keys or links. Merge every
// connected group before counting so a later alias cannot create a new check.
export const factoryKey = (id) => id?.trim().toLowerCase();

function identities(offer) {
  return new Set([offer.factory, ...offer.aliases].map(factoryKey));
}

function supplierGroups(offers) {
  const groups = new Set();
  for (const offer of offers) {
    let keys = identities(offer);
    keys.add('offer:' + offer.offer);
    for (const prior of groups) {
      if (keys.isDisjointFrom(prior)) continue;
      keys = keys.union(prior);
      groups.delete(prior);
    }
    groups.add(keys);
  }
  return [...groups];
}

// Exhaustion must cover every result, including the unselected alternatives.
function exhausted(evidence, selected, known, offers, material, root, knownOffers, offerPages) {
  if (
    evidence?.specHash !== selected.specHash ||
    !Array.isArray(evidence.pages) ||
    !evidence.pages.length ||
    evidence.pages.length !== material?.results?.length ||
    !root ||
    offers.some((q) => !q.valid && q.status !== 'mismatch')
  )
    return false;
  const seen = new Set();
  let found = false;
  for (const [index, page] of evidence.pages.entries()) {
    const ref = material.results[index];
    if (
      !ref?.sha256 ||
      page?.ref !== ref.sha256 ||
      page.number !== index + 1 ||
      page.more !== index + 1 < evidence.pages.length ||
      !Array.isArray(page.rows) ||
      page.rows.length !== page.count
    )
      return false;
    try {
      original(root, ref, true);
    } catch {
      return false;
    }
    for (const row of page.rows) {
      if (!nonemptyStr(row?.offer)) return false;
      seen.add(row.offer);
      if (row.offer === selected.offer && row.factory === selected.factory) found = true;
      else if (!known.has(factoryKey(row.factory)) && !nonemptyStr(row.mismatch)) return false;
    }
  }
  for (const saved of offerPages ?? []) {
    const page = evidence.pages.find((p) => p.ref === saved.ref?.sha256);
    if (!page || page.rows.length !== saved.rows.length) return false;
    for (const row of saved.rows) {
      const entry = page.rows.find((r) => r.position === row.position && r.offer === row.offer);
      if (!entry || (!row.inspected && !known.has(factoryKey(row.factory)) &&
          !(row.loaded && nonemptyStr(entry.mismatch) && nonemptyStr(entry.quote) && row.title?.includes(entry.quote))))
        return false;
    }
  }
  return (
    found &&
    (knownOffers ?? []).every((offer) => seen.has(offer)) &&
    (material.details ?? []).every((entry) => seen.has(entry.offer)) &&
    offers.every((q) => seen.has(q.offer ?? q.selection?.offer))
  );
}

// Full calculations carry the exact comparison. A projected scenario may
// contain just its unrounded margin.
const reaches = (s) => Number.isFinite(s.margin) && s.margin >= rules.pre_ad_margin_floor && s.meetsFloor !== false;
const passes = (s) => Number.isFinite(s.saleUsd) && s.saleUsd >= rules.minimum_reference_price_usd && reaches(s);
export const meetsFloor = (s) => s.applicable !== false && passes(s);

export function profitable(state) {
  return state.supply?.action === 'continue' && state.scenarios?.some(meetsFloor);
}

function bounds(offer, scenarioCount) {
  const scenarios = offer?.scenarios;
  if (
    !count(scenarioCount) ||
    !Array.isArray(scenarios) ||
    scenarios.length !== scenarioCount ||
    !scenarios.every((s) => s?.applicable === false || (Number.isFinite(s?.margin) && Number.isFinite(s.contributionUsd)))
  )
    return null;
  const applicable = scenarios.filter((s) => s.applicable !== false);
  const margins = applicable.map((s) => s.margin);
  return {
    lower: margins.length ? Math.min(...margins) : null,
    upper: margins.length ? Math.max(...margins) : null,
    allPass: !!margins.length && applicable.every(meetsFloor),
    anyPass: applicable.some(meetsFloor),
    unsupported: scenarios.filter((s) => s.applicable === false && passes(s)).map((s) => s.objection),
  };
}

const sameUnit = (q) => q.valid && q.selection.coreEvidence?.sameUnit === true;
export const applicableOffer = (q) => sameUnit(q) && q.scenarios?.some((s) => s.applicable !== false);

// Called again with current quotes and recalculated scenarios after any
// correction. Do not retain a prior stop decision or a superseded high cost.
export function sourcing(
  offers,
  { spec, pricesClosed, scenarioCount, exhaustion, thirdLead, material, root, knownOffers, offerPages } = {}
) {
  const specHash = specKey(spec);
  const checked = offers.filter((q) => q?.specHash === specHash && positive(q.goodsCnyPerSet));
  const groups = supplierGroups(checked);
  if (groups.length > rules.max_1688_factories_to_check) throw Error('超出供应商调查上限');
  const lead =
    thirdLead?.specHash === specHash &&
    nonemptyStr(thirdLead.reason) &&
    nonemptyStr(thirdLead.ref) &&
    nonemptyStr(thirdLead.offer) &&
    nonemptyStr(thirdLead.factory);
  if (
    groups.length === rules.max_1688_factories_to_check &&
    !(lead && checked.some((q) => q.offer === thirdLead.offer && q.factory === thirdLead.factory))
  )
    throw Error('第三家必须对应已核准线索');
  const checkThird = groups.length === rules.max_1688_factories_to_check - 1 && lead &&
    groups.every((group) => !group.has('offer:' + thirdLead.offer) && !group.has(factoryKey(thirdLead.factory)));
  const usable = checked.filter(applicableOffer);
  const counted = groups.filter((g) => usable.some((q) => g.has('offer:' + q.offer)));
  const reliable = (q) => q.factoryComplete && q.basis !== 'conservative';
  const cheapest = (list) => list.toSorted((a, b) =>
    a.goodsCnyPerSet - b.goodsCnyPerSet || Number(reliable(b)) - Number(reliable(a)))[0] ?? null;
  // A lower quote cannot supply a more expensive kit's selling features.
  // Among offers that can support a passing scenario keep the lowest cost.
  const ranges = new Map(checked.filter(sameUnit).map((q) => [q, bounds(q, scenarioCount)]));
  const passing = usable.filter((q) => ranges.get(q)?.anyPass);
  const selected = cheapest(passing.length ? passing : usable);
  const result = { selected, checkedFactories: groups.length, factories: counted.length, lower: null, upper: null };
  if (!selected) return { ...result, action: checkThird ? 'check_third' : 'wait_quote' };
  const range = ranges.get(selected);
  // Missing fees on a different applicable price can still reverse a rejection.
  if (pricesClosed !== true || (!passing.length && usable.some((q) => !ranges.get(q))))
    return { ...result, action: 'wait_cost' };

  const comparison = reliable(selected) ? null : cheapest(usable.filter(reliable));
  const other = ranges.get(comparison);
  const report = {
    ...result,
    ...range,
    comparison,
    onlyEstimatePasses: other ? !other.anyPass && range.anyPass : null,
    crossing: !range.allPass && range.anyPass,
  };
  if (counted.length < rules.min_1688_factories_before_cost_kill && reliable(selected) && range.allPass)
    return { ...report, action: 'continue' };
  if (checkThird) return { ...report, action: 'check_third' };
  if (counted.length < rules.min_1688_factories_before_cost_kill) {
    if (!exhausted(exhaustion, selected, counted[0], offers, material, root, knownOffers, offerPages))
      return { ...report, action: 'check_second' };
    report.exhaustion = exhaustion;
  }
  if (!range.anyPass) {
    const lead = cheapest([...ranges.keys()].filter((q) => ranges.get(q)?.unsupported.length));
    if (lead) return { ...report, selected: lead, ...ranges.get(lead), action: 'lead' };
  }
  // A high estimate proves a pass at that cost, never a definite failure.
  if (!range.anyPass && usable.some((q) => q.basis === 'conservative'))
    return { ...report, action: 'wait_quote', estimateUnresolved: true };
  return { ...report, action: range.anyPass ? 'continue' : 'stop' };
}
