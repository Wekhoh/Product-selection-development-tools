import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as fba from '../src/fba-calculator.mjs';
import { calculateEconomics } from '../src/economics.mjs';
import { REPO_ROOT, withTempDirAsync } from './helpers/test-fixtures.mjs';

const pkg4oz = { length_in: 10, width_in: 8, height_in: 0.5, unit_weight_oz: 4.00 };
const pkg401oz = { ...pkg4oz, unit_weight_oz: 4.01 };
const windows = {
  sales: fba.FBA_2027_DEFAULT_OFF_PEAK_WINDOW,
  storage: fba.FBA_2027_DEFAULT_OFF_PEAK_STORAGE_WINDOW,
  inbound: fba.FBA_2027_DEFAULT_INBOUND_WINDOW,
};
const referralTerms = { referral_fraction: 0.17, refund_admin_fraction: 0.20, refund_admin_cap_usd: 5.00 };
const packageBasis = { marketplace: 'US', currency: 'USD', package_ref: 'pkg-apparel' };
const complete = 'US-FBA-2027-nonpeak-complete-v2';
const standard = 'US-FBA-2027-nonpeak-standard-v1';

function published(version, overrides = {}) {
  return {
    ...packageBasis, status: 'published', version, evidence: ['ev-1'],
    effective_from: '2027-01-15', effective_through: '2027-12-31', ...overrides,
  };
}

function feeLine(id, basis, amount_usd, fee_basis, extra = {}) {
  return { id, status: 'estimated', basis, amount_usd, components: [id], evidence: ['ev-1'], fee_basis, ...extra };
}

function makeApparelLedger({ pkg, perReturnFeeUsd, physicalReturnFraction = 0.10, effectiveFrom = '2027-01-15' }) {
  const returnsUsd = Math.round((physicalReturnFraction * perReturnFeeUsd + Number.EPSILON) * 1e10) / 1e10;
  const price = 34.99;
  const netRevenue = price * (1 - physicalReturnFraction);
  const netRef = price * 0.17 * (1 - physicalReturnFraction) + price * 0.17 * physicalReturnFraction * 0.20;
  const disbursement = netRevenue - netRef - 4.09 - 0.16 - 0.03 - returnsUsd;
  const collectionUsd = Math.round((disbursement * 0.006 + Number.EPSILON) * 1e10) / 1e10;
  return {
    id: 'sc-apparel-4oz',
    saleable_unit: '1 synthetic garment',
    assumptions: ['Synthetic apparel returns single-table test'],
    price_usd: price,
    refund_fraction: physicalReturnFraction,
    physical_return_fraction: physicalReturnFraction,
    is_apparel_or_shoes: true,
    fee_category: 'Apparel',
    order_units: 100,
    fx_cny_per_usd: 7.2,
    collection_rate: 0.006,
    packages: [{ id: 'pkg-apparel', ...pkg }],
    fee_context: { ...packageBasis, ...windows },
    referral_terms: referralTerms,
    lines: [
      { id: 'procurement', status: 'sourced', basis: 'Synthetic 100-set quote', amount_usd: 6.00, order_units: 100, first_order_promotion: false, components: ['procurement'], evidence: ['ev-1'] },
      { id: 'domestic_freight', status: 'sourced', basis: 'Synthetic domestic delivery', amount_usd: 0.20, order_units: 100, first_order_promotion: false, components: ['domestic_freight'], evidence: ['ev-1'] },
      { id: 'headhaul', status: 'sourced', basis: 'Synthetic ocean headhaul with bond', amount_usd: 1.00, components: ['headhaul', 'carrier_bond'], evidence: ['ev-1'] },
      feeLine('referral', '2027 US Apparel 17% referral net of refund admin', Number(netRef.toFixed(10)),
        published('US-REF-2027-v1')),
      feeLine('fulfillment', '2027 US Apparel Small Standard FBA fulfillment', 4.09,
        published(complete, { effective_through: '2027-10-14' })),
      feeLine('placement', '2027 US Small Standard placement', 0.16, published(standard)),
      feeLine('storage', '2027 US off-peak storage', 0.03,
        published(standard, { effective_from: '2027-02-01', effective_through: '2027-09-30' })),
      feeLine('returns_processing', '2027 US Apparel returns processing', returnsUsd,
        published(complete, { effective_from: effectiveFrom, per_return_fee_usd: perReturnFeeUsd }),
        { per_return_fee_usd: perReturnFeeUsd }),
      ...['returns_disposal', 'recovery_credit'].map(id => ({
        id, status: 'deferred', basis: 'Deferred paired initial return assumption',
        amount_usd: null, components: [id], evidence: ['ev-1'],
      })),
      {
        id: 'collection', status: 'estimated', basis: '0.6% payout collection',
        amount_usd: collectionUsd, rate_fraction: 0.006, components: ['collection'], evidence: ['ev-1'],
      },
      feeLine('other_applicable', 'No other applicable fees', 0, published(complete), { status: 'not_applicable' }),
    ],
  };
}

const lookupOptions = { isApparelOrShoes: true, allowAll2027Tiers: true };
const returnsInput = { physical_return_fraction: 0.10, is_apparel_or_shoes: true, sales_window: windows.sales };

function checkLedger(calculator, economics, args, supported) {
  const ledger = makeApparelLedger(args);
  const opts = { profileRevision: 59, requireFeeBasis: true, evidenceIds: ['ev-1'] };
  assert.equal(calculator.validateFeeBasis(ledger, opts).status, supported ? 'validated' : 'needs_evidence');
  assert.equal(economics(ledger, opts).scoring_supported, supported);
}

// The official table and the isolated one-cent mutation must agree across four separate entry points.
function checkApparelRates(calculator, economics, fourOzFee, staleFee) {
  for (const [pkg, fee] of [[pkg4oz, fourOzFee], [pkg401oz, 1.75]]) {
    const estimate = calculator.lookupUnifiedReturnsProcessing2027({ ...returnsInput, pkg });
    assert.equal(estimate.status, 'verified');
    assert.equal(estimate.per_return_fee_usd, fee);
    assert.equal(calculator.lookupVerified2027PerReturnFee(pkg, lookupOptions), fee);
    checkLedger(calculator, economics, { pkg, perReturnFeeUsd: fee }, true);
  }
  checkLedger(calculator, economics, { pkg: pkg4oz, perReturnFeeUsd: staleFee }, false);

  const gate = calculator.estimateGate1A2027({
    pkg: pkg4oz,
    price_usd: 34.99,
    fx_cny_per_usd: 7.2,
    refund_fraction: 0.10,
    physical_return_fraction: 0.10,
    is_apparel: true,
    fee_category: 'Apparel',
    referral_terms: referralTerms,
    headhaul_usd: 1.00,
    collection_rate: 0.006,
    other_applicable_usd: 0,
    sales_window: windows.sales,
    storage_window: windows.storage,
    inbound_window: windows.inbound,
  });
  assert.equal(gate.status, 'verified');
  assert.equal(gate.components.returns_processing.per_return_fee_usd, fourOzFee);
}

test('official 2027 Apparel returns rates (4.00 oz = $1.65, 4.01 oz = $1.75) stay consistent across forward estimation and ledger verification while preserving applicability checks', () => {
  checkApparelRates(fba, calculateEconomics, 1.65, 1.66);
  assert.equal(fba.lookupVerified2027PerReturnFee(pkg4oz, { ...lookupOptions, allowAll2027Tiers: false }), null);
  checkLedger(fba, calculateEconomics, { pkg: pkg4oz, perReturnFeeUsd: 1.65, effectiveFrom: '2027-01-14' }, false);

  const badWindow = fba.lookupUnifiedReturnsProcessing2027({
    ...returnsInput, pkg: pkg4oz, sales_window: { from: '2027-01-14', through: '2027-09-30' },
  });
  assert.equal(badWindow.status, 'needs_calculator_verification');

  // Unrelated nullable package flags must not bypass rate verification.
  const pkg = { ...pkg4oz, is_sipp: null };
  assert.equal(fba.lookupVerified2027PerReturnFee(pkg, lookupOptions), 1.65);
  checkLedger(fba, calculateEconomics, { pkg, perReturnFeeUsd: 0.01 }, false);
});

test('isolated +$0.01 single-tier annual rate-table mutation on Small Standard Apparel 4.00 oz moves BOTH forward estimation and ledger verification to $1.66 while 4.01 oz stays $1.75', async () => {
  await withTempDirAsync('issue10-single-table-', async dir => {
    const tmpSrc = join(dir, 'src');
    for (const entry of ['rates', 'utils', 'business-thresholds.mjs', 'fba-calculator.mjs', 'economics.mjs']) {
      cpSync(join(REPO_ROOT, 'src', entry), join(tmpSrc, entry), { recursive: true });
    }

    // Mutate strictly ONE single row in the canonical annual table: Small Standard Apparel <= 4 oz ($1.65 -> $1.66)
    const tablesPath = join(tmpSrc, 'rates', 'fba-2027-tables.mjs');
    const origTables = readFileSync(tablesPath, 'utf8');
    const apparelSmall4ozRe = /(APPAREL_SHOES_STANDARD_RETURNS_2027[\s\S]*?small_standard_oz:\s*Object\.freeze\(\[\s*Object\.freeze\(\{\s*max_oz:\s*4,\s*return_fee:\s*)1\.65(\s*\}\))/;
    const mutated = origTables.replace(apparelSmall4ozRe, '$11.66$2');
    assert.notEqual(mutated, origTables, 'Expected Small Standard Apparel max_oz: 4 row in fba-2027-tables.mjs');
    writeFileSync(tablesPath, mutated, 'utf8');

    const isoFba = await import(pathToFileURL(join(tmpSrc, 'fba-calculator.mjs')).href);
    const isoEcon = await import(pathToFileURL(join(tmpSrc, 'economics.mjs')).href);
    checkApparelRates(isoFba, isoEcon.calculateEconomics, 1.66, 1.65);
  });
});
