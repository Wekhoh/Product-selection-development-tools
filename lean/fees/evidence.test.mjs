import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryLedger, saveReceipt } from '../ledger.fixture.mjs';
import { discoveryTarget, ordinaryPage } from '../receipts.mjs';
import { cost, costFacts, goodsBound } from '../cost.mjs';
import { catalogDetails, listingMeasurements, restrictionFacts } from './evidence.mjs';

const target = 'B000000001';
const peer = 'B000000002';
const day = '2026-12-24';
const us = 'ATVPDKIKX0DER';

function setup(db, rows = {}) {
  const save = (tool, provider, params, body, observed = day) =>
    saveReceipt(db, observed, tool, params, body, { provider });
  const listing = { asin: target, fulfillment: 'FBA', title: 'Large wood tray' };
  const id = save(
    'asin_list',
    'sellersprite',
    {
      keyword: 'wood tray',
      desc: true,
      orderfield: 'total_units',
      page: { size: 100, cursor: '0' },
    },
    {
      items: [
        { ...listing, ...rows.target },
        { ...listing, asin: peer, ...rows.peer },
      ],
    }
  );
  const page = ordinaryPage(db, id);
  const state = {
    asin: target,
    version: 2,
    spec: { asin: target, version: 2, components: [{ id: 'tray', perSet: 1 }] },
    target: page.rows[0],
    asOf: day,
    pages: [page.ref],
    packaging: [peer],
    packagingChoices: [{ asin: peer, text: 'wood tray', reason: 'Same wood, dimensions and one-piece kit' }],
  };
  const amazon = (endpoint, parameters, body, observed) =>
    save('sp_api_read_only', 'sp_api', { endpoint, parameters: { ...parameters, marketplaceIds: [us] } }, body, observed);
  const catalog = (asin, body, observed) =>
    amazon('catalogItems_getCatalogItem', { asin }, { asin, ...body }, observed);
  const batch = (identifiers, items) =>
    amazon('catalogItems_searchCatalogItems', { identifiersType: 'ASIN', identifiers }, { items });
  return { state, catalog, batch, amazon, save };
}

const cm = (value) => ({ unit: 'centimeters', value });
function attributes(kg) {
  return {
    item_package_dimensions: [{ marketplace_id: us, length: cm(19.2024), width: cm(24.1046), height: cm(25.5016) }],
    item_package_weight: [{ marketplace_id: us, unit: 'kilograms', value: kg }],
  };
}

test('only a verified US new-listing check distinguishes brand gates, product bans and unresolved restrictions', () => {
  using db = memoryLedger();
  const { amazon } = setup(db);
  const record = (body, observed) =>
    amazon('listingsRestrictions_getListingsRestrictions', { asin: target, conditionType: 'new_new' }, body, observed);
  const scope = (message, asin = target, reasonCode) => {
    const restrictions = record({ asin, restrictions: [{ reasons: [{ message, reasonCode }] }] });
    return costFacts(db, { asin: target, restrictions }).restriction?.status;
  };
  assert.equal(scope('This brand is prohibited for unauthorized sellers'), 'brand_only');
  const limited =
    'To ensure a great shopping experience, only the brand owner can create or contribute to ASINs for this brand.';
  const help = ' <a href="/gp/help/example" target="_blank">Learn more</a>';
  assert.equal(scope(limited + help, target, 'NOT_ELIGIBLE'), 'brand_only');
  assert.equal(scope(limited + ' Category approval required.', target, 'NOT_ELIGIBLE'), 'pending');
  assert.equal(scope(limited + ' This product is prohibited.', target, 'NOT_ELIGIBLE'), 'pending');
  assert.equal(scope(limited, target, 'RECALLED'), 'pending');
  assert.equal(scope('This product is prohibited. You need approval to list in this category.', target, 'NOT_ELIGIBLE'), 'pending');
  assert.equal(scope('This product is prohibited. This product type is prohibited for sale.'), 'prohibited');
  assert.equal(scope('Safety recall'), 'pending');
  assert.equal(scope('Unknown restriction'), 'pending');
  assert.throws(() => scope('Brand approval', peer), /SP-API/);
  assert.equal(scope('You need approval to list products in this brand.', target, 'APPROVAL_REQUIRED'), 'brand_only');
  assert.equal(scope('Brand approval required. Category approval required.'), 'pending');
  assert.equal(scope('Brand approval required. This product is banned.'), 'pending');
  assert.equal(scope('You are prohibited from listing this ASIN.', target, 'NOT_ELIGIBLE'), 'pending');
  assert.equal(scope('This product is not prohibited.'), 'pending');
  const check = (body, observed) => restrictionFacts(db, target, record(body, observed), day);
  const brand = { reasons: [{ message: 'Brand approval required.' }] };
  assert.equal(check({ restrictions: [brand, {}] }).status, 'pending');
  const ban = { reasons: [{ message: 'The sale of this product is prohibited in the United States.' }] };
  assert.equal(check({ restrictions: [brand, ban] }).status, 'prohibited');
  assert.equal(check({ restrictions: [] }).status, 'clear');
  assert.equal(check({ restrictions: [], dataStatus: 'NO_DATA' }), null);
  assert.throws(() => check({ restrictions: [], marketplaceId: 'OTHER' }), /SP-API/);
  assert.throws(() => check({ restrictions: [] }, '2026-12-23'), /观察日/);
});

test('current and legacy item dimensions check the listing, but only complete retail fields can supply a box', () => {
  const row = { asin: target, pkgDimensions: '220 × 140 × 50 millimeters', pkgWeight: '0.35 kilograms' };
  const read = (changes) => listingMeasurements({ ...row, ...changes }, { id: 1 });
  for (const field of ['dimensions', 'itemDimensions']) {
    assert.equal(read({ [field]: '36 x 22 x 15 cm' }).pkg, null);
    assert.equal(read({ [field]: '22 x 14 x 5 cm', pkgDimensions: null }).pkg, null);
    assert.deepEqual(read({ [field]: '8 x 5 x 1 inch' }).pkg.cm, [22, 14, 5]);
  }
  assert.equal(read({ pkgWeight: null, weight: '16 oz' }).pkg, null);
  assert.equal(read({ weight: '16 oz' }).itemWeights[0].kg, 0.45359237);
  assert.deepEqual(read({ weight: '16' }).itemWeights, []);
  assert.equal(read({ pkgDimensions: '22 x 14 x 5' }).pkg, null);
});

test('the US retail box for a rack stays fixed regardless of an oversized factory carton', () => {
  using db = memoryLedger();
  const { state, catalog } = setup(db);
  const terms = { asin: target, catalog: catalog(target, { attributes: attributes(1.6) }) };
  const expected = costFacts(db, terms, state);
  assert.equal(expected.package.source, 'sp_api_catalog');
  assert.deepEqual(costFacts(db, { ...terms, package: { source: '1688', kg: 8, cm: [80, 28, 18] } }, state), expected);
});

const woodTray = {
  feeCategory: 'Home and Kitchen', materialClasses: ['wood'],
  fx: { cnyPerUsd: 7, source: 'fixture', observedAt: day },
  returnRate: 0.1, returnEvidence: 'leaf',
  restriction: { asin: target, status: 'clear', evidence: 'check' },
  referral: [{ asin: target, saleUsd: 50, feeUsd: 7.5, evidence: 'fees' }],
};

test('printed net weight checks the actual parcel, FBA bracket and exact margin before and after pricing', () => {
  using db = memoryLedger();
  function read(kg, weight, net) {
    const { state, catalog } = setup(db, { target: { weight } });
    const attributes = {
      item_package_dimensions: [{ length: cm(22), width: cm(14), height: cm(5) }],
      item_package_weight: [{ unit: 'kilograms', value: kg }],
      item_weight: net ? [{ unit: 'grams', value: net }] : [],
    };
    return { ...costFacts(db, { asin: target, catalog: catalog(target, { attributes }) }, state), ...woodTray };
  }
  const facts = read(0.789, '1.74 lb');
  assert.deepEqual(facts.weightConflict.itemWeight, { value: '1.74', unit: 'lb' });
  assert.deepEqual(facts.package.weight, { value: '0.789', unit: 'kilograms' });
  const bound = goodsBound(50, facts);
  assert.equal(bound.meetsFloor, true);
  assert.equal(bound.weightConflict.feesChanged, true);
  assert.equal(cost(50, 35, facts).basis.headhaul.actualKg, 0.789);
  const crossing = cost(50, bound.maxGoodsCnyPerSet - 0.001, facts);
  assert.equal(crossing.weightConflict.floorChanged, true);
  assert.deepEqual(crossing.missing, ['weightConflict']);
  const cliff = goodsBound(50, read(0.45359237, '454 g'));
  assert.equal(cliff.weightConflict.displayMatch, true);
  assert.equal(cliff.weightConflict.bracketChanged, true);
  assert.deepEqual(cliff.missing, ['weightConflict']);
  // A second finer source can contradict the coarser, heavier observation.
  for (const finer of [read(0.789, '1.7400 lb'), read(0.789, '1.74 lb', 789.2)])
    assert.deepEqual(goodsBound(50, finer).missing, ['weightConflict']);
});

test('a conflicting child size or incomplete package projections cannot price the locked size', () => {
  using db = memoryLedger();
  const { state, catalog } = setup(db, { target: { sku: 'Color: White | Size: King' }, peer: { sku: 'Size: Queen' } });
  const read = (body, extra) => costFacts(db, { asin: target, catalog: catalog(target, body), ...extra }, state);
  const size = (value) => ({ attributes: { ...attributes(1), size: [{ value }] } });
  assert.equal(read(size('King')).package.kg, 1);
  assert.equal(read(size('Queen')).package, null);
  const bySize = size => catalogDetails(db, state, catalog(target, {
    summaries: [{ size, marketplaceId: us }, { size: 'Other', marketplaceId: 'OTHER' }],
    attributes: { included_components: [{ value: 'tray and rack' }] },
  }));
  const wrong = bySize('Queen');
  assert.deepEqual(wrong.size, ['Queen']);
  assert.equal(wrong.included_components, undefined);
  assert.equal(wrong.status, 'size_mismatch');
  assert.deepEqual(bySize('King').included_components, ['tray and rack']);
  const otherSize = read({}, { packageAsin: peer, peerCatalog: catalog(peer, { attributes: attributes(1) }) });
  assert.equal(otherSize.package, null);
  const split = read({
    dimensions: [{ package: { length: cm(30), width: cm(20) } }],
    attributes: { item_package_dimensions: [{ height: cm(5) }], item_package_weight: [{ value: 1, unit: 'kg' }] },
  });
  assert.equal(split.package, null);
});

test('same-child net weight is a separate fee sensitivity, never a substitute for a missing package', () => {
  using db = memoryLedger();
  const { state, catalog } = setup(db);
  const weight = (value) => ({ value, unit: 'grams' });
  const box = { length: cm(22), width: cm(14), height: cm(5), weight: weight(350) };
  const read = (body) => costFacts(db, { asin: target, catalog: catalog(target, body) }, state);
  const conflict = read({
    dimensions: [{ marketplaceId: us, package: box, item: { weight: weight(800) } }],
    attributes: { item_weight: [{ marketplace_id: 'OTHER', ...weight(9000) }] },
  });
  const { package: pkg, weightConflict, alternativePackage } = conflict;
  assert.equal(pkg.kg, 0.35);
  assert.equal(weightConflict.field, 'dimensions[0].item.weight');
  assert.equal(weightConflict.evidence.id, pkg.evidence.id);
  assert.deepEqual(alternativePackage, { ...pkg, kg: 0.8 });
  const quote = (pack) => cost(50, 35, { asin: target, package: pack, ...woodTray });
  const nominal = quote(pkg);
  const sensitivity = quote(alternativePackage);
  assert.ok(sensitivity.fees.fulfillmentUsd > nominal.fees.fulfillmentUsd);
  assert.ok(sensitivity.fees.headhaulUsd > nominal.fees.headhaulUsd);
  const item = { item_weight: [weight(800)] };
  assert.equal(read({ attributes: item }).package, null);
  const volumetric = read({ attributes: { ...attributes(0.35), ...item } });
  assert.equal(volumetric.weightConflict.itemKg, 0.8);
  assert.deepEqual(quote(volumetric.package).fees, quote(volumetric.alternativePackage).fees);
  assert.equal(read({ attributes: { ...attributes(0.8), ...item } }).weightConflict, undefined);
});

test('the official retail package takes priority and stale or conflicting units cannot pass as listing fallbacks', () => {
  using db = memoryLedger();
  const { state, catalog } = setup(db, { target: { pkgDimensions: '6 x 6 x 1.6 inches', pkgWeight: '0.18 pounds' } });
  const official = { attributes: attributes(1.501) };
  const read = (id, options) => costFacts(db, { asin: target, catalog: id, ...options }, state);
  const valid = read(catalog(target, official));
  assert.deepEqual(valid.package.cm, [19.2024, 24.1046, 25.5016]);
  assert.equal(valid.package.kg, 1.501);
  assert.equal(valid.package.source, 'sp_api_catalog');
  assert.equal(read().package, null);
  assert.throws(() => read(catalog(target, official, '2026-12-23')), /时点|观察日/);
  assert.throws(() => read(catalog(target, { asin: peer })), /子体/);
  assert.throws(() => read(catalog(target, { ...official, marketplaceId: 'OTHER' })), /站点/);
  const mismatch = catalog(target, { attributes: { ...official.attributes, number_of_items: [{ value: 2 }] } });
  assert.equal(read(mismatch).package, null);
  const small = (width) =>
    catalog(target, {
      attributes: {
        item_package_dimensions: [{ length: cm(1.15), width: cm(width), height: cm(1.15) }],
        item_package_weight: [{ unit: 'grams', value: 0.5 }],
      },
    });
  assert.equal(read(small(1.15)).package.source, 'amazon_listing');
  assert.equal(read(small(0.8)).package.kg, 0.0005);
  const fallback = read(catalog(target, {}));
  assert.equal(fallback.package.source, 'amazon_listing');
  assert.equal(fallback.package.kg, 0.0816466266);
  assert.deepEqual(fallback.package.cm, [15.24, 15.24, 4.064]);
  assert.equal(fallback.packageRefs.length, 2);
});

test('package counts follow the locked set, with separate units for a box and its contents', () => {
  using db = memoryLedger();
  const { state, catalog } = setup(db, { target: { pkgDimensions: '6 x 6 x 1 in', pkgWeight: '1 lb' } });
  state.spec.components[0].perSet = 2;
  const box = (items) =>
    catalog(target, {
      attributes: { ...attributes(0.4), number_of_items: [{ value: items }], item_package_quantity: [{ value: 1 }] },
    });
  const read = (id) => costFacts(db, { asin: target, catalog: id }, state).package;
  assert.equal(read(box(1)), null);
  assert.equal(read(box(2)).kg, 0.4);
  state.spec.components.push({ id: 'stand', perSet: 1 });
  state.spec.catalogCounts = { items: 1, packages: 1, text: 'wood tray', reason: 'one assembled kit' };
  assert.equal(read(box(1)).kg, 0.4);
  assert.equal(read(box(3)), null);
  delete state.spec.catalogCounts.items;
  assert.equal(read(box(undefined)).kg, 0.4);
  assert.equal(read(box(3)), null);
  state.spec.catalogCounts.text = 'another product';
  assert.throws(() => read(box(1)), /件数/);
});

test('read the original discovery package, then prefer a documented owner measurement for this set', () => {
  using db = memoryLedger();
  const { state, catalog, save } = setup(db);
  const id = save(
    'asin_list',
    'sellersprite',
    {},
    {
      items: [{ ...state.target, pkgDimensions: '6 x 6 x 1.6 inches', pkgWeight: '0.18 pounds' }],
    }
  );
  const { ref, row } = discoveryTarget(db, id, target);
  state.origin = ref;
  state.target = row;
  const terms = { asin: target, catalog: catalog(target, {}) };
  const read = (extra) => costFacts(db, { ...terms, ...extra }, state);
  const fromPage = read();
  assert.equal(fromPage.package?.kg, 0.0816466266);
  assert.equal(fromPage.package.evidence.id, id);
  const sample = {
    asin: target,
    source: 'owner_confirmed_sample',
    evidence: 'measured sample A',
    cm: [16, 15, 4],
    kg: 0.09,
  };
  assert.equal(read({ package: sample, catalog: catalog(target, { attributes: attributes(1.501) }) }).package.kg, 0.09);
  for (const change of [{ asin: peer }, { evidence: null }, { kg: 0 }, { cm: [1, 2] }, { version: 1 }])
    assert.throws(() => read({ package: { ...sample, ...change } }), /实测/);
  state.origin = { ...ref, hash: 'wrong' };
  assert.throws(() => read(), /发现/);

  state.target = { asin: target, title: 'Large wood tray' };
  const other = save(
    'asin_list',
    'sellersprite',
    {},
    {
      items: [
        state.target,
        {
          asin: peer,
          title: 'Large wood tray',
          fulfillment: 'FBA',
          pkgDimensions: '16 x 15 x 4 cm',
          pkgWeight: '95 g',
        },
      ],
    }
  );
  state.origin = discoveryTarget(db, other, target).ref;
  const matched = read({ packageAsin: peer, peerCatalog: catalog(peer, {}) }).package;
  assert.equal(matched.source, 'matched_peer');
  assert.equal(matched.evidence.id, other);
  assert.equal(matched.kg, 0.095);
});

test('one approved physical peer is joined by requested ASIN even in an unordered batch', () => {
  using db = memoryLedger();
  const { state, batch, catalog } = setup(db, { target: { pkgWeight: '9 pounds' } });
  const options = {
    asin: target,
    catalog: catalog(target, {}),
    packageAsin: peer,
    peerCatalog: batch(
      [peer, 'B000000003'],
      [
        { asin: 'B000000003', attributes: attributes(9) },
        { asin: peer, attributes: attributes(0.54) },
      ]
    ),
  };
  const read = (input, card) => costFacts(db, { ...options, ...input }, { ...state, ...card });
  const valid = read();
  assert.equal(valid.package.asin, peer);
  assert.equal(valid.package.kg, 0.54);
  assert.equal(valid.package.source, 'matched_peer');
  assert.equal(valid.package.matchReason, state.packagingChoices[0].reason);
  assert.equal(valid.package.evidence.id, options.peerCatalog);
  assert.deepEqual(new Set(valid.packageRefs.map((ref) => ref.id)), new Set([1, 2, 3]));
  assert.equal(read({ peerCatalog: null }).package, null);
  assert.throws(() => read({}, { packagingChoices: [] }), /包装/);
  assert.throws(() => read({}, { spec: { asin: target, version: 1 } }), /规格/);
  assert.throws(() => read({ peerCatalog: batch([peer], [{ asin: target, attributes: attributes(1) }]) }), /子体/);
  assert.throws(() => read({ peerCatalog: batch([target], [{ asin: peer, attributes: attributes(1) }]) }), /子体/);
});

test('a peer needs an actual FBA listing and complete same-child measurements with explicit units', () => {
  for (const [changes, expected] of [
    [{}, 1.3380974915],
    [{ pkgWeight: null }, null],
    [{ pkgWeight: '0 pounds' }, null],
    [{ pkgWeight: 2.95 }, null],
    [{ pkgWeight: '2.95' }, null],
    [{ pkgDimensions: '0 x 0 x 0 inches' }, null],
    [{ pkgDimensions: '9.99 x 6 x 2 in', itemDimensions: '10 x 6 x 2 in', pkgWeight: '32 oz' }, 0.90718474],
    [{ pkgDimensions: '2 x 1 x 1 in', itemDimensions: '25 x 15 x 5 cm' }, null],
    [{ pkgDimensions: '1.15 x 1.15 x 1.15 cm' }, null],
    [{ pkgDimensions: '1.15 x 0.8 x 0.3 cm', pkgWeight: '0.2 g' }, 0.0002],
    [{ fulfillment: 'FBM' }, null],
  ]) {
    using db = memoryLedger();
    const { state, catalog } = setup(db, {
      target: { pkgWeight: '0.18 pounds' },
      peer: { pkgDimensions: '16.5 x 11.3 x 4.7 inches', pkgWeight: '2.95 pounds', ...changes },
    });
    const facts = costFacts(
      db,
      {
        asin: target,
        catalog: catalog(target, {}),
        packageAsin: peer,
        peerCatalog: catalog(peer, {}),
        package: { asin: target, source: '1688', cm: [11, 11, 11], kg: 0.18 },
      },
      state
    );
    assert.equal(facts.package?.kg ?? null, expected);
  }
});
