import test from 'node:test';
import assert from 'node:assert/strict';
import { loadR59Profile, loadSyntheticBatch } from './helpers/test-fixtures.mjs';
import { extractNewcomerReviewOriginBreakdown as breakdown, sanitizeNewcomerMemberReviews } from '../src/observations.mjs';
import { ingestTrialSpecification } from '../src/raw-ingest.mjs';
import { renderReport } from '../src/report.mjs';
import { scoreBatch } from '../src/scoring.mjs';

const partialSample = [
  { title: 'Fits cleanly', content: 'Arrived intact and matches listing.', verified_purchase: true },
  { title: 'Example A', content: 'Written review without origin flags.' },
  { title: 'Example B', content: 'Second written review without origin flags.' },
];

test('partial written sample discloses sample size, omits unproven zeros, and labels missing flags as 来源字段缺失', () => {
  const result = breakdown({ reviews_list: partialSample });
  assert.deepEqual(result.sample, { size: 3, vine_count: 0, vp_count: 1, direct_count: 0, unknown_count: 2 });
  assert.equal(result.vine_count, null);
  assert.equal(result.vp_count, 1);
  assert.equal(result.direct_count, null);
  assert.equal(result.display_zh, '抽查 3 篇文字评：VP 1 · 来源字段缺失 2');
});

test('complete written samples classify native SellerSprite reviews[] (vine + purchased), data.reviews[], reviews_raw, and symmetric vp:false with explicit zeros while keeping totalStoredReviewCount separate', () => {
  const nativeBundle = {
    asin: 'B0SYNRVW01',
    totalStoredReviewCount: 84,
    returnedReviewCount: 4,
    reviews: [
      { title: 'T1', content: 'Body 1', vine: true, purchased: false },
      { title: 'T2', content: 'Body 2', vine: false, purchased: true },
      { title: 'T3', content: 'Body 3', vine: false, purchased: true },
      { title: 'T4', content: 'Body 4', vine: false, purchased: false },
    ],
  };
  const nativeRes = breakdown(nativeBundle);
  assert.deepEqual(nativeRes.sample, { size: 4, vine_count: 1, vp_count: 2, direct_count: 1, unknown_count: 0 });
  assert.equal(nativeRes.vine_count, 1);
  assert.equal(nativeRes.vp_count, 2);
  assert.equal(nativeRes.direct_count, 1);
  assert.equal(nativeRes.display_zh, '抽查 4 篇文字评：Vine 1 · VP 2 · 直评 1');

  // Unwrapped data.reviews[] with explicit zero categories
  const dataWrapped = breakdown({
    code: 'OK',
    data: {
      totalStoredReviewCount: 42,
      reviews: [
        { title: 'Only VP 1', content: 'Sturdy unit.', vine: false, purchased: true },
        { title: 'Only VP 2', content: 'Good finish.', vine: false, purchased: true },
      ],
    },
  });
  assert.deepEqual(dataWrapped.sample, { size: 2, vine_count: 0, vp_count: 2, direct_count: 0, unknown_count: 0 });
  assert.equal(dataWrapped.vine_count, 0);
  assert.equal(dataWrapped.direct_count, 0);
  assert.equal(dataWrapped.display_zh, '抽查 2 篇文字评：Vine 0 · VP 2 · 直评 0');

  // Symmetric vp:false and vine precedence over verified_purchase
  const symmetric = breakdown({
    reviews_raw: {
      content: [{
        type: 'text',
        text: JSON.stringify({
          reviews: [
            { title: 'Vine item', content: 'Reviewed via Vine.', is_vine: true, verified_purchase: true },
            { title: 'Direct item', content: 'Unverified review.', vp: false },
          ],
        }),
      }],
    },
  });
  assert.deepEqual(symmetric.sample, { size: 2, vine_count: 1, vp_count: 0, direct_count: 1, unknown_count: 0 });
  assert.equal(symmetric.vp_count, 0);
  assert.equal(symmetric.display_zh, '抽查 2 篇文字评：Vine 1 · VP 0 · 直评 1');
});

test('written-review-only filter excludes star-only and empty-text rows, keeps vine:false-only rows unknown, and never resurrects stale cached breakdowns when a raw array is supplied', () => {
  const mixed = breakdown({
    review_origin_breakdown: { display_zh: 'STALE CACHE SHOULD NOT APPEAR' },
    reviews: [
      { star: 5, purchased: true, vine: false }, // star-only (no text) -> excluded
      { star: 4, title: '   ', content: '', purchased: true, vine: false }, // empty text -> excluded
      { star: 5, title: 'Star only flagged', star_only: true, purchased: true, vine: false }, // explicit star_only -> excluded
      { star: 5, title: 'Only title text', content: '', vine: false, purchased: true }, // written (title) -> VP
      { star: 4, title: '', content: 'Only body text', vine: false, purchased: false }, // written (content) -> 直评
      { star: 3, title: 'Missing purchased flag', content: 'Has vine:false only.', vine: false }, // unknown
    ],
  });
  assert.deepEqual(mixed.sample, { size: 3, vine_count: 0, vp_count: 1, direct_count: 1, unknown_count: 1 });
  assert.equal(mixed.vine_count, null);
  assert.equal(mixed.vp_count, 1);
  assert.equal(mixed.direct_count, 1);
  assert.equal(mixed.display_zh, '抽查 3 篇文字评：VP 1 · 直评 1 · 来源字段缺失 1');

  // Raw review array with zero written reviews MUST return null and never resurrect stale cache
  assert.equal(breakdown({
    reviews_list: [null, 'unreadable', [], { star: 5, purchased: true, vine: false }],
    review_origin_breakdown: { display_zh: 'Vine 0 · VP 1 · 直评 0' },
  }), null);
  assert.equal(breakdown({
    reviews: [],
    review_origin_breakdown: { display_zh: 'Vine 0 · VP 1 · 直评 0' },
  }), null);

  // Wholly unknown written sample
  const unknown = breakdown({ reviews_list: [{ title: 'No origin supplied', content: 'Text without flags.' }] });
  assert.equal(unknown.vp_count, null);
  assert.equal(unknown.display_zh, '抽查 1 篇文字评：来源字段缺失 1');
});

test('independent totals and shares keep their scope alongside a sample or standalone', () => {
  const result = breakdown({ vine_count: 0, vp_share: 0.75, reviews_list: partialSample });
  assert.equal(result.vine_count, 0);
  assert.equal(result.vp_share, 0.75);
  assert.equal(result.display_zh, '来源汇总 Vine 0 · VP 75%。抽查 3 篇文字评：VP 1 · 来源字段缺失 2');
  assert.equal(breakdown({ vine_count: 0, vp_share: 0.75 }).display_zh, 'Vine 0 · VP 75%');
});

const profile = loadR59Profile();
const { candidates: [template], evidence } = loadSyntheticBatch();
const vpReview = Object.freeze({
  author: 'Synthetic Private Author', title: 'Good', content: 'Synthetic raw body should not leak.', vine: false, purchased: true,
});
const directReview = Object.freeze({
  author: 'Second Synthetic Author', title: 'Direct', content: 'No VP badge.', vine: false, purchased: false,
});
const vineReview = Object.freeze({
  author: 'Synthetic Vine Author', title: 'Fresh Vine', content: 'Synthetic Vine body.', vine: true, purchased: false,
});

function reviewFixture() {
  const candidate = structuredClone(template);
  const batch = { schema_version: 1, profile_revision: 59, candidates: [candidate] };
  return { candidate, batch, members: candidate.newcomer_cohort.members };
}

function assertNoReviewText(output) {
  const text = typeof output === 'string' ? output : JSON.stringify(output);
  for (const { author, content } of [vpReview, directReview, vineReview]) {
    assert.equal(text.includes(author), false, 'Raw reviewer name leaked');
    assert.equal(text.includes(content), false, 'Raw review body leaked');
  }
}

function ingest(entry) {
  const { batch } = ingestTrialSpecification({
    profile_revision: 59,
    allow_synthetic_without_receipts: true,
    evidence,
    candidates: [entry],
  }, profile);
  assertNoReviewText(batch);
  return batch;
}

function renderCard(batch, scored = scoreBatch(batch, profile)) {
  assertNoReviewText(scored);
  const html = renderReport(scored, batch);
  assertNoReviewText(html);
  return html;
}

function nestedData(depth, leaf) {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = { data: value };
  return value;
}

test('review origins survive every supported data depth without review text or empty wrappers', () => {
  const asin = 'B0SYNSAN01';
  for (const [review, expected] of [
    [vineReview, 'Vine 1 · VP 0 · 直评 0'],
    [vpReview, 'Vine 0 · VP 1 · 直评 0'],
    [directReview, 'Vine 0 · VP 0 · 直评 1'],
  ]) {
    for (let depth = 0; depth <= 4; depth++) {
      const member = { asin, ...nestedData(depth, { reviews: [review] }) };
      const original = structuredClone(member);
      const clean = sanitizeNewcomerMemberReviews(member);
      assert.deepEqual(member, original);
      const { review_origin_breakdown, ...retained } = clean;
      assert.deepEqual(retained, { asin });
      assert.equal(review_origin_breakdown.display_zh, '抽查 1 篇文字评：' + expected, 'depth ' + depth);
      assertNoReviewText(clean);
    }
  }
});

test('review cleanup respects source precedence and preserves scalar and sibling diagnostics', () => {
  const asin = 'B0SYNSAN01';
  const data = { asin, totalStoredReviewCount: 84, note: 'keep me', content: 'plain data note' };
  const vine = '抽查 1 篇文字评：Vine 1 · VP 0 · 直评 0';
  const mixed = {
    reviews_raw: { reviews: [vineReview] }, reviews_list: [vpReview], reviews: [directReview],
    content: [{ type: 'text', text: 'raw mcp content block' }], structuredContent: { reviews: [vpReview] },
  };
  for (const [fields, kept, display] of [
    [mixed, {}, vine],
    [{ data: { structuredContent: { reviews: [vineReview] } } }, {}, vine],
    [{ data: { ...data, reviews: [vineReview] } }, { data }, vine],
    [{ data, reviews_raw: { vp_count: 3 } }, { data }, 'VP 3'],
    [{ data: [{ author: 'Synthetic Author', content: 'No flags' }] }, {}, '抽查 1 篇文字评：来源字段缺失 1'],
    [{ reviews_raw: { isError: true, reviews: [vineReview] }, review_origin_breakdown: { display_zh: 'STALE' } }, {}, undefined],
  ]) {
    const member = { asin, ...fields };
    const original = structuredClone(member);
    const clean = sanitizeNewcomerMemberReviews(member);
    assert.notEqual(clean, member);
    assert.deepEqual(member, original);
    const { review_origin_breakdown, ...rest } = clean;
    assert.deepEqual(rest, { asin, ...kept });
    assert.equal(review_origin_breakdown?.display_zh, display);
    assert.equal('review_origin_breakdown' in clean, display !== undefined);
    assertNoReviewText(clean);
  }
});

test('scalar diagnostics stay intact, but an array of raw reviews cannot pass as a member', () => {
  const scalar = {
    asin: 'B0SYNSAN06', reviews: 84, content: 'plain note', reviews_raw: null,
    data: { reviews: 12, content: 'plain data note' },
  };
  const original = structuredClone(scalar);
  for (const input of [null, undefined, 'raw', scalar]) assert.equal(sanitizeNewcomerMemberReviews(input), input);
  assert.deepEqual(scalar, original);
  const rows = [vineReview];
  assert.deepEqual(sanitizeNewcomerMemberReviews(rows), []);
  assert.deepEqual(rows, [vineReview]);
});

test('r59 renders legacy summaries until raw rows replace them, keeping listing ratings separate', () => {
  const { batch, members: [member] } = reviewFixture();
  const displayedOrigin = html => html.match(/代表新品评论构成：([^<]*)</u)?.[1] ?? null;
  member.review_origin_breakdown = { display_zh: 'Vine 0 · VP 1 · 直评 0' };
  assert.equal(displayedOrigin(renderCard(batch)), member.review_origin_breakdown.display_zh);

  member.reviews_list = partialSample;
  const partialHtml = renderCard(batch);
  assert.equal(displayedOrigin(partialHtml), '抽查 3 篇文字评：VP 1 · 来源字段缺失 2');
  assert.match(partialHtml, /评价数\s*\d+/u);

  member.reviews_list = [{ star: 5, purchased: true, vine: false }];
  assert.equal(displayedOrigin(renderCard(batch)), null);

  delete member.reviews_list;
  member.review_origin_breakdown = { vp_count: 7 };
  assert.equal(displayedOrigin(renderCard(batch)), 'VP 7');
});

test('mapped reviews replace stale samples while a null mapping preserves member.reviews_raw', () => {
  const { candidate, members: [mapped, inline] } = reviewFixture();
  mapped.review_origin_breakdown = { display_zh: 'STALE_M0' };
  mapped.vine_count = 6;
  mapped.vp_share = 0.75;
  mapped.data = { reviews: [{ ...vpReview, title: 'Old stale row' }] };
  inline.review_origin_breakdown = { display_zh: 'STALE_M1' };
  inline.reviews_raw = { asin: inline.asin, totalStoredReviewCount: 50, reviews: [vpReview, directReview] };

  const batch = ingest({
    candidate,
    q31_review_sources: {
      [mapped.asin]: {
        asin: mapped.asin,
        totalStoredReviewCount: 75,
        reviews: [
          vineReview,
          vpReview,
          { title: 'Missing vine flag', content: 'Has purchased:false without vine flag.', purchased: false },
          { star: 5, vine: false, purchased: true },
        ],
      },
      [inline.asin]: null,
    },
  });
  const [first, second] = batch.candidates[0].newcomer_cohort.members;
  const html = renderCard(batch);
  for (const [member, size, expected] of [
    [first, 3, '来源汇总 Vine 6 · VP 75%。抽查 3 篇文字评：Vine 1 · VP 1 · 来源字段缺失 1'],
    [second, 2, '抽查 2 篇文字评：Vine 0 · VP 1 · 直评 1'],
  ]) {
    assert.equal(member.review_origin_breakdown.display_zh, expected);
    assert.equal(member.review_origin_breakdown.sample.size, size);
    assert.ok(html.includes('代表新品评论构成：' + expected));
  }
});

test('empty and summary-only replacements clear stale data and reviews_list', () => {
  const { candidate, members: [first, second] } = reviewFixture();
  first.data = { reviews: [{ ...vpReview, title: 'Old VP' }] };
  first.review_origin_breakdown = { display_zh: 'STALE' };
  second.reviews_list = [{ ...vpReview, title: 'Old list VP' }];
  const batch = ingest({
    candidate,
    q31_review_sources: {
      [first.asin]: { asin: first.asin, reviews: [] },
      [second.asin]: { vp_count: 0 },
    },
  });
  const [cleared, replaced] = batch.candidates[0].newcomer_cohort.members;
  assert.equal(cleared.review_origin_breakdown, undefined);
  assert.equal(replaced.review_origin_breakdown.display_zh, 'VP 0');
  const html = renderCard(batch);
  assert.doesNotMatch(html, /Old VP|Old list VP/u);
  assert.match(html, /代表新品评论构成：VP 0/u);
});

test('with a null mapping fresh member.reviews_raw supersedes stale member.data.reviews', () => {
  const { candidate, members: [member] } = reviewFixture();
  member.data = { reviews: [vpReview] };
  member.reviews_raw = { asin: member.asin, reviews: [vineReview] };
  const batch = ingest({ candidate, q31_review_sources: { [member.asin]: null } });
  assert.match(renderCard(batch), /代表新品评论构成：抽查 1 篇文字评：Vine 1 · VP 0 · 直评 0/u);
});

for (const field of ['q31_review_sources', 'member.data']) {
  test(field + ' rejects another ASIN and accepts the same review for the matching ASIN', () => {
    const { candidate, members: [member] } = reviewFixture();
    const source = { asin: 'B0SYNWRONG', reviews: [vineReview] };
    const entry = { candidate };
    if (field === 'member.data') member.data = source;
    else entry.q31_review_sources = { [member.asin]: source };

    assert.throws(() => ingest(entry), /does not match newcomer member ASIN/);
    source.asin = member.asin;
    const [matched] = ingest(entry).candidates[0].newcomer_cohort.members;
    assert.equal(matched.review_origin_breakdown.display_zh, '抽查 1 篇文字评：Vine 1 · VP 0 · 直评 0');
  });
}

test('missing vine flags remain unknown and an empty badge does not hide an explicit origin', () => {
  const missingVine = breakdown({
    reviews: [
      { title: 'Ambiguous', content: 'No vine flag.', purchased: false },
      { title: 'Non-vine VP', content: 'Explicitly not Vine.', vine: false, purchased: true, origin: 'non-vine' },
    ],
  });
  assert.deepEqual(missingVine.sample, { size: 2, vine_count: 0, vp_count: 1, direct_count: 0, unknown_count: 1 });
  assert.equal(missingVine.display_zh, '抽查 2 篇文字评：VP 1 · 来源字段缺失 1');

  const emptyBadgeVine = breakdown({
    reviews: [{ title: 'T', content: 'Body', badge: '', origin: 'Vine Voice' }],
  });
  assert.deepEqual(emptyBadgeVine.sample, { size: 1, vine_count: 1, vp_count: 0, direct_count: 0, unknown_count: 0 });
  assert.equal(emptyBadgeVine.display_zh, '抽查 1 篇文字评：Vine 1 · VP 0 · 直评 0');
});

test('failed MCP envelopes discard partial reviews and summary fields', () => {
  for (const error of [{ code: 'RATE_LIMIT', vp_count: 7 }, { dataStatus: 'NO_DATA' }, { isError: true }]) {
    assert.equal(breakdown({ ...error, reviews: [vpReview] }), null, JSON.stringify(error));
  }
  assert.equal(breakdown({
    structuredContent: { reviews: [vpReview] },
    content: [{ type: 'text', text: JSON.stringify({ code: 'RATE_LIMIT' }) }],
  }), null);
});

test('cached samples retain independent totals only when supplied, even if the counts match', () => {
  const combined = breakdown({ reviews_raw: { vine_count: 6, vp_share: 0.75, reviews: [vpReview] } });
  const cached = breakdown({ review_origin_breakdown: combined });
  assert.equal(combined.display_zh, '来源汇总 Vine 6 · VP 75%。抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0');
  assert.equal(cached.display_zh, combined.display_zh);
  assert.equal(cached.vine_count, 6);
  assert.equal(cached.vp_share, 0.75);

  const sampleOnly = {
    vine_count: 0, vp_count: 1, direct_count: 0,
    sample: { size: 1, vine_count: 0, vp_count: 1, direct_count: 0, unknown_count: 0 },
  };
  const equalSummaryAndSample = breakdown({
    vp_count: 1,
    review_origin_breakdown: { ...sampleOnly, display_zh: '抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0' },
  });
  assert.equal(equalSummaryAndSample.display_zh, '来源汇总 VP 1。抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0');
  assert.equal(breakdown({ review_origin_breakdown: sampleOnly }).display_zh, '抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0');
});

const staleSample = {
  vine_count: 5,
  sample: { size: 5, vine_count: 5, vp_count: 0, direct_count: 0, unknown_count: 0 },
  display_zh: '抽查 5 篇文字评：Vine 5 · VP 0 · 直评 0',
};

test('a fresh summary supersedes both the cached sample and stale review list', () => {
  const fresh = breakdown({
    review_origin_breakdown: structuredClone(staleSample),
    reviews_list: [vineReview],
    reviews_raw: { vp_count: 0 },
  });
  assert.equal(fresh.sample, undefined);
  assert.equal(fresh.display_zh, 'VP 0');
});

test('lowercase ASIN lookup carries both the external summary and sample into HTML, replacing stale data', () => {
  const { candidate, members: [first, second] } = reviewFixture();
  second.review_origin_breakdown = structuredClone(staleSample);
  const batch = ingest({
    candidate,
    q31_review_sources: {
      [first.asin.toLowerCase()]: { asin: first.asin, vine_count: 6, vp_share: 0.75, reviews: [vpReview] },
      [second.asin]: { vp_count: 0 },
    },
  });
  const html = renderCard(batch);
  assert.match(html, /代表新品评论构成：来源汇总 Vine 6 · VP 75%。抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0/u);
  assert.match(html, /代表新品评论构成：VP 0<\/p>/u);
  assert.doesNotMatch(html, /抽查 5 篇文字评/u);
});

test('ingest strips raw reviews from inline lists and flat candidates while retaining the sample', () => {
  const inline = reviewFixture();
  inline.members[0].reviews_list = [vpReview];
  const { candidate, members: [member] } = reviewFixture();
  candidate.q31_review_sources = { [member.asin]: { asin: member.asin, reviews: [vpReview] } };

  for (const entry of [{ candidate: inline.candidate }, candidate]) {
    const [clean] = ingest(entry).candidates;
    assert.equal(clean.q31_review_sources, undefined);
    assert.equal(clean.newcomer_cohort.members[0].review_origin_breakdown.display_zh, '抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0');
  }
});

test('direct scoring strips nested reviews but preserves scalar diagnostics, caller input and rendered origins', () => {
  const { batch, members: [first, second] } = reviewFixture();
  first.reviews_raw = { asin: first.asin, reviews: [vineReview] };
  first.data = { data: { reviews: [vpReview] } };
  second.reviews = 84;
  second.content = 'plain diagnostic note';
  second.data = { content: 'plain data note' };
  const original = structuredClone(batch);

  const scored = scoreBatch(batch, profile);
  const diagnostic = scored.candidates[0].diagnostics.newcomers.members[1];
  assert.equal(diagnostic.reviews, 84);
  assert.equal(diagnostic.content, 'plain diagnostic note');
  assert.equal(diagnostic.data.content, 'plain data note');
  assert.deepEqual(batch, original);
  assert.match(renderCard(batch, scored), /代表新品评论构成：抽查 1 篇文字评：Vine 1 · VP 0 · 直评 0/u);
});

test('a mapped Vine review replaces nested VP history without leaking either source into scores or cards', () => {
  for (const depth of [3, 4]) {
    const { candidate, batch, members: [member] } = reviewFixture();
    member.data = nestedData(depth - 1, { reviews: [vpReview] });
    const original = structuredClone(batch);
    const scored = scoreBatch(batch, profile);
    assertNoReviewText(scored);
    assert.deepEqual(batch, original);
    const direct = scored.candidates[0].diagnostics.newcomers.members[0];
    assert.equal(direct.review_origin_breakdown.display_zh, '抽查 1 篇文字评：Vine 0 · VP 1 · 直评 0');

    const source = { asin: member.asin, reviews: [vineReview] };
    const html = renderCard(ingest({ candidate, q31_review_sources: { [member.asin]: source } }));
    assert.equal(html.match(/代表新品评论构成：([^<]*)</u)?.[1], '抽查 1 篇文字评：Vine 1 · VP 0 · 直评 0');
    assert.doesNotMatch(html, /Vine 0 · VP 1 · 直评 0/u);
  }
});
