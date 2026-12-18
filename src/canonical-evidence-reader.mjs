import { normalizeKeepaTimestampToIsoDate } from './adapters/keepa.mjs';
import { googleTrendsInterest, googleTrendsWeekCoverage, googleTrendsWeeks, writtenReviewRows } from './observations.mjs';
import { readFileSync } from 'node:fs';
import { isFailedOrEmptyRawReceipt, isPayloadUpstreamFailure, parseMcpReceiptText, resolveReceiptFile, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';
import { redactReviewIdentities } from './openai/stage5-return-inquiry.mjs';

class EvidenceFile {
  #json;
  #original;

  constructor(path) {
    this.path = path;
    this.bytes = readFileSync(path);
  }

  json(text) {
    if (this.#json === undefined) this.#json = JSON.parse(text ?? this.bytes.toString('utf8'));
    return this.#json;
  }

  original(source) {
    if (!this.#original) {
      const payload = parseMcpReceiptText(this.bytes.toString('utf8'), source, text => this.json(text));
      const body = unwrapMcpEnvelope(payload);
      const canonicalSha = sha256Hex(canonicalJson(payload));
      this.#original = { source_id: source, path: this.path, bytes: this.bytes, payload, body,
        rawFileSha: sha256Hex(this.bytes), canonicalSha, bodySha: body === payload ? canonicalSha : sha256Hex(canonicalJson(body)) };
    }
    return this.#original.source_id === source ? this.#original : { ...this.#original, source_id: source };
  }
}

export function readEvidenceOriginal(path, source = path) {
  return new EvidenceFile(path).original(source);
}

export function completedReceiptLookup(db) {
  const row = db.prepare("SELECT 1 FROM api_request_ledger WHERE payload_sha256 IN (?, ?) AND status='completed' LIMIT 1");
  return ({ canonicalSha, rawFileSha }) => Boolean(row.get(canonicalSha, rawFileSha));
}

// One observation owns this cache. A new observation (including a corrected original)
// starts with a new reader. Filename aliases share bytes but retain their cited source.
export class CanonicalEvidenceReader {
  #files = new Map();
  #summaries = new Map();

  constructor(baseDir = process.cwd()) {
    this.baseDir = baseDir;
  }

  #file(file) {
    const path = resolveReceiptFile(this.baseDir, file);
    if (!this.#files.has(path)) this.#files.set(path, new EvidenceFile(path));
    return this.#files.get(path);
  }

  read(file) {
    return this.#file(file).original(file);
  }

  readJson(file) {
    return this.#file(file).json();
  }

  researchContext(files, targetCatalogAsin, mainEntryTerms) {
    const key = canonicalJson([files, targetCatalogAsin, mainEntryTerms]);
    if (!this.#summaries.has(key)) {
      const originals = [];
      for (const file of files) {
        if (typeof file !== 'string') continue;
        // Standalone historical Step 5 inputs omitted unavailable optional sources.
        try { originals.push(this.read(file)); } catch { continue; }
      }
      this.#summaries.set(key, collectResearchContext(originals, targetCatalogAsin, mainEntryTerms));
    }
    return this.#summaries.get(key);
  }
}

function googleTrendsSummary(raw, source, query, channel) {
  if (!['WEB', 'SHOPPING'].includes(channel)) return null;
  const weeks = [...googleTrendsWeeks(googleTrendsInterest(raw))].sort(([a], [b]) => a.localeCompare(b));
  // A weekly five-year export spans 259 intervals between its 260 weekly points.
  const weekMs = 7 * 86400000;
  // An empty series can prove that a search ran, never that demand was zero.
  const sparseResult = () => {
    if (!query || raw.marketplace !== 'US' || !raw.gprop || !Array.isArray(raw.series?.interest)) return null;
    const { requestedStartDate: from, requestedEndDate: to, dataStatus: status } = raw;
    const validDate = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
      new Date(day).toISOString().slice(0, 10) === day;
    if (!validDate(from) || !validDate(to)) return null;
    const limit = new Date(to);
    limit.setUTCFullYear(limit.getUTCFullYear() - 5);
    if (new Date(from) > limit || !['PARTIAL', 'TRUNCATED', 'NO_DATA', 'OK', 'COMPLETE'].includes(status)) return null;
    if ((!weeks.length && status !== 'NO_DATA' && status !== 'PARTIAL') || (status === 'NO_DATA' && weeks.length)) return null;
    return { ...source, query, channel, data_status: status, requested_start: from, requested_end: to,
      sparse: true, points_count: weeks.length, trend_direction_ratio: null, seasonal_peak_to_trough_ratio: null };
  };
  if (raw?.marketplace && raw.marketplace !== 'US') return null;
  if (!weeks.length || ['PARTIAL', 'NO_DATA', 'TRUNCATED'].includes(raw?.dataStatus)) return sparseResult();
  const end = new Date(weeks.at(-1)[0]);
  const start = new Date(end);
  start.setUTCFullYear(start.getUTCFullYear() - 5);
  const firstDay = start.toISOString().slice(0, 10);
  const series = weeks.filter(([day]) => day > firstDay);
  const coverage = googleTrendsWeekCoverage(series.map(([day]) => day));
  if (!coverage.multiyearCoverage || coverage.spanWeeks < 5 * 52 - 1) return sparseResult();
  const firstMonth = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11, 1)).toISOString().slice(0, 7);
  const recentStart = new Date(end.getTime() - 52 * weekMs).toISOString().slice(0, 10);
  const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const recent = mean(series.filter(([day]) => day > recentStart).map(([, value]) => value));
  const historical = mean(series.filter(([day]) => day <= recentStart).map(([, value]) => value));
  const monthly = new Map(), seasonal = new Map();
  for (const [day, value] of series) {
    for (const [map, key] of [[monthly, day.slice(0, 7)], [seasonal, day.slice(5, 7)]]) {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(value);
    }
  }
  const bySeason = [...seasonal.values()].map(mean);
  const trough = Math.min(...bySeason);
  return { ...source, query, channel, data_status: raw.dataStatus ?? 'COMPLETE', sparse: false, points_count: series.length,
    recent_52w_mean: recent, historical_mean: historical,
    trend_direction_ratio: historical > 0 && recent !== null ? recent / historical : null,
    seasonal_peak_to_trough_ratio: trough > 0 ? Math.max(...bySeason) / trough : null,
    recent_12m_points: [...monthly].filter(([month]) => month >= firstMonth).map(([month, values]) => ({ month, value: mean(values) })),
  };
}

export function marketTrendQueries(selection) {
  // No US bid entry is a valid outcome. Only the model's signed market search
  // can supply a demand query here. It must never become an advertising term.
  return selection?.entry_scope === 'zero_us_entry' ? selection.market_search_terms ?? [] : selection?.main_entries ?? [];
}

export function googleTrendsCheck(rows, entries, manifest) {
  const verified = new Set(manifest.map(row => row.evidence_ref ?? row.receipt_sha256).filter(Boolean));
  const key = term => String(term?.query ?? term?.keyword ?? term ?? '').trim().toLowerCase();
  const terms = new Set(entries.map(key).filter(Boolean));
  const results = rows.filter(row => verified.has(row.evidence_ref) && terms.has(key(row.query)));
  for (const query of terms) {
    const pair = ['WEB', 'SHOPPING'].map(channel => results
      .filter(row => key(row.query) === query && row.channel === channel)
      .sort((a, b) => b.points_count - a.points_count)[0]);
    if (pair.every(Boolean)) return { status: pair.some(row => row.sparse) ? 'sparse' : 'complete', query, rows: pair };
  }
  return { status: 'missing', rows: results };
}

function collectResearchContext(originals, targetCatalogAsin, mainEntryTerms) {
  const monthlyValues = series => Array.isArray(series)
    ? series.filter(row => row?.date && typeof row.value === 'number').slice(-24) : [];
  let categoryDemandHistory = null;
  let categoryReport24m = null;
  const googleTrends5y = [];
  const targetWrittenReviews = [];
  const reviewPageRefs = new Set();
  const keywordMonthlyTrends = [];
  const asinMonthlySalesTrends = [];
  const keepaMonthlyByAsin = new Map();
  let spApiCatalogDetails = null;
  const reverseKeywordPeerTraffic = [];
  const knownAsinProducts = new Map();
  const keywordSearchTopPeers = [];
  const wantedCatalogAsin = typeof targetCatalogAsin === 'string' ? targetCatalogAsin.trim().toUpperCase() : '';
  const wantedEntryKeys = new Set(
    (mainEntryTerms ?? [])
      .map(t => (typeof t === 'string' ? t : t?.query ?? t?.keyword ?? ''))
      .map(t => String(t).trim().toLowerCase())
      .filter(Boolean),
  );
  for (const { source_id: file, canonicalSha, body: envelope, payload } of originals) {
    const source = { source_file: file, evidence_ref: canonicalSha };
    const body = envelope?.data && !Array.isArray(envelope.data) ? envelope.data : envelope;
    if (!body || typeof body !== 'object') continue;
    if (isFailedOrEmptyRawReceipt(payload)) {
      // Only a successful, dated Google search can use NO_DATA as proof of the check.
      if (body.dataStatus === 'NO_DATA' && !isPayloadUpstreamFailure(payload)) {
        const summary = googleTrendsSummary(body, source, body.keyword ?? body.query, body.gprop);
        if (summary) googleTrends5y.push(summary);
      }
      continue;
    }
    const reviews = writtenReviewRows(body);
    if (reviews) reviewPageRefs.add(canonicalSha);
    if (wantedCatalogAsin && reviews) {
      for (const row of reviews) {
        const child = row?.childAsin ?? row?.child_asin ?? row?.variant_asin;
        if (!row || String(child ?? body.asin ?? '').trim().toUpperCase() !== wantedCatalogAsin) continue;
        const stars = Number(row.star ?? row.stars ?? row.rating);
        if (!(stars >= 1 && stars <= 3) || !(row.text ?? row.content ?? row.body)) continue;
        // Copy public evidence only. Parent-normalized rows still need native SKU verification.
        targetWrittenReviews.push({ review_id: row.reviewId ?? row.review_id ?? row.id, stars,
          text: redactReviewIdentities(row.text ?? row.content ?? row.body, row),
          skus: row.skus, sku: row.sku, childAsin: child, parentAsin: row.parentAsin ?? body.parentAsin,
          variant_sku: row.variant_sku, sku_verified: row.sku_verified, helpful: row.helpful, date: row.date });
      }
    }
    const request = body.request ?? envelope.request ?? payload?.request ?? {};
    const query = body.keyword ?? body.query ?? request.comparisonItem?.[0]?.keyword ?? request.keyword ?? null;
    if (body.gprop != null || body.googleProp != null || body.property != null ||
        body.default?.timelineData || body.timelineData || /google[_-]?trend/i.test(file) || body.WEB || body.SHOPPING) {
      const defaultChannel = /shopping|froogle/i.test(file) ? 'SHOPPING' : 'WEB';
      const prop = String(body.gprop ?? body.googleProp ?? body.property ?? request.property ?? request.gprop ?? defaultChannel).toUpperCase();
      const series = body.WEB || body.SHOPPING ? [['WEB', body.WEB], ['SHOPPING', body.SHOPPING]]
        : [[['FROOGLE', 'SHOPPINGCART'].includes(prop) ? 'SHOPPING' : prop || 'WEB', body]];
      for (const [channel, curve] of series) {
        const summary = googleTrendsSummary(Array.isArray(curve) ? { series: curve } : curve, source, query, channel);
        if (summary) googleTrends5y.push(summary);
      }
    }
    if (!categoryDemandHistory && (Array.isArray(body.goodsTrendItems) || Array.isArray(body.searchPerformanceItems))) {
      const goods = (body.goodsTrendItems ?? [])
        .filter(row => row?.date && (typeof row.unitSold === 'number' || typeof row.glanceViews === 'number'))
        .slice(-12)
        .map(row => ({ month: String(row.date).slice(0, 7), unit_sold: row.unitSold ?? null, glance_views: row.glanceViews ?? null }));
      const searches = (body.searchPerformanceItems ?? [])
        .filter(row => row?.date && (typeof row.searchVolume === 'number' || typeof row.clickCount === 'number'))
        .slice(-12)
        .map(row => ({ month: String(row.date).slice(0, 7), search_volume: row.searchVolume ?? null, clicks: row.clickCount ?? null }));
      if (goods.length || searches.length) {
        categoryDemandHistory = {
          ...source,
          ...(goods.length ? { goods_trend_monthly: goods } : {}),
          ...(searches.length ? { search_performance_monthly: searches } : {}),
        };
      }
    }
    if (!categoryReport24m && Array.isArray(body.monthlyList) && body.monthlyList.length > 0) {
      const months = body.monthlyList
        .filter(row => row && (row.statMonth != null || row.month != null))
        .slice(-24)
        .map(row => ({
          month: String(row.statMonth ?? row.month),
          total_sales: row.totalSales ?? null,
          avg_sales: row.avgSales ?? null,
          avg_price_usd: row.avgPrice ?? null,
        }));
      if (months.length) categoryReport24m = { ...source, months };
    }
    if (typeof body.keyword === 'string' && Array.isArray(body.series?.searchVolume)) {
      const searches = monthlyValues(body.series.searchVolume);
      const purchases = monthlyValues(body.series.purchaseVolume);
      if (searches.length) {
        keywordMonthlyTrends.push({
          ...source,
          keyword: body.keyword,
          monthly_searches: searches,
          ...(purchases.length ? { monthly_purchases: purchases } : {}),
        });
      }
    }
    if (typeof body.asin === 'string' && Array.isArray(body.series?.parentSales)) {
      const parentSales = monthlyValues(body.series.parentSales);
      const childSales = monthlyValues(body.series.childSales);
      if (parentSales.length) {
        asinMonthlySalesTrends.push({
          ...source,
          asin: body.asin.trim().toUpperCase(),
          parent_sales_monthly: parentSales,
          ...(childSales.length ? { child_sales_monthly: childSales } : {}),
        });
      }
    }
    if (!spApiCatalogDetails && typeof body.asin === 'string' && (Array.isArray(body.summaries) || body.attributes)) {
      const catAsin = body.asin.trim().toUpperCase();
      if (!wantedCatalogAsin || catAsin === wantedCatalogAsin) {
        const usSummary = (body.summaries ?? []).find(s => s?.marketplaceId === 'ATVPDKIKX0DER') ?? body.summaries?.[0] ?? null;
        const bullets = (body.attributes?.bullet_point ?? [])
          .map(b => (typeof b?.value === 'string' ? b.value.trim() : ''))
          .filter(Boolean)
          .slice(0, 6)
          .map(b => b.slice(0, 280));
        if (usSummary?.itemName || bullets.length) {
          spApiCatalogDetails = {
            ...source,
            asin: catAsin,
            ...(usSummary?.itemName ? { item_name: usSummary.itemName } : {}),
            ...(bullets.length ? { bullet_points: bullets } : {}),
          };
        }
      }
    }
    if (Array.isArray(body.items) && body.items.some(it => typeof it?.asin === 'string' && typeof it?.title === 'string')) {
      const topProducts = [];
      for (const it of body.items) {
        const a = typeof it?.asin === 'string' ? it.asin.trim().toUpperCase() : '';
        if (!a || typeof it.title !== 'string') continue;
        const summary = {
          title: it.title.trim().slice(0, 180),
          price_usd: it.price ?? null,
          monthly_sales: it.monthlySales ?? null,
        };
        if (!knownAsinProducts.has(a)) knownAsinProducts.set(a, summary);
        if (topProducts.length < 10) topProducts.push({ asin: a, ...summary });
      }
      if (topProducts.length && keywordSearchTopPeers.length < 4) {
        keywordSearchTopPeers.push({ ...source, top_products: topProducts });
      }
    }
    if (wantedEntryKeys.size > 0 && Array.isArray(body.items) && body.items.some(it => typeof it?.keyword === 'string' && Array.isArray(it?.matchedAsins))) {
      for (const it of body.items) {
        const kw = typeof it?.keyword === 'string' ? it.keyword.trim() : '';
        if (!kw || !wantedEntryKeys.has(kw.toLowerCase()) || !Array.isArray(it.matchedAsins)) continue;
        reverseKeywordPeerTraffic.push({
          ...source,
          query: kw,
          search_volume: it.searchVolume ?? null,
          purchases: it.purchases ?? null,
          avg_price_usd: typeof it.avgPrice === 'number' ? Number(it.avgPrice.toFixed(2)) : null,
          products_count: it.products ?? null,
          title_density: it.titleDensity ?? null,
          matched_asins: it.matchedAsins.slice(0, 6).map(m => ({
            asin: m.asin ?? null,
            rank: m.rank ?? null,
            traffic_share: m.trafficShare ?? null,
          })),
        });
      }
    }
    const kpAsin = typeof body.asin === 'string' ? body.asin.trim().toUpperCase() : '';
    const curve = body.keepa_trend ?? body;
    const ts = Array.isArray(curve.ts) ? curve.ts : null;
    const series = curve.series;
    if (kpAsin && ts && series && typeof series === 'object') {
      const soldSeries = Array.isArray(series.monthlySoldHistory) ? series.monthlySoldHistory : [];
      const bsrSeries = Array.isArray(series.bsr) ? series.bsr : [];
      const soldByMonth = new Map();
      const bsrByMonth = new Map();
      for (let i = 0; i < ts.length; i += 1) {
        const date = normalizeKeepaTimestampToIsoDate(ts[i]);
        if (!date) continue;
        const month = date.slice(0, 7);
        const sold = soldSeries[i];
        if (typeof sold === 'number' && Number.isFinite(sold) && sold >= 0) {
          soldByMonth.set(month, Math.max(soldByMonth.get(month) ?? 0, sold));
        }
        const bsr = bsrSeries[i];
        if (typeof bsr === 'number' && Number.isFinite(bsr) && bsr > 0) {
          if (!bsrByMonth.has(month)) bsrByMonth.set(month, []);
          bsrByMonth.get(month).push(bsr);
        }
      }
      const monthly_sold_by_month = [...soldByMonth.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([month, monthly_sold_badge]) => ({ month, monthly_sold_badge }));
      const bsr_median_by_month = [...bsrByMonth.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([month, vals]) => {
          const sorted = [...vals].sort((a, b) => a - b);
          return { month, median_bsr: sorted[Math.floor(sorted.length / 2)], sample_days: sorted.length };
        });
      keepaMonthlyByAsin.set(kpAsin, { ...source, monthly_sold_by_month, bsr_median_by_month });
    }
  }
  for (const row of reverseKeywordPeerTraffic) {
    row.matched_asins = row.matched_asins.map(m => {
      const a = typeof m.asin === 'string' ? m.asin.trim().toUpperCase() : '';
      return a && knownAsinProducts.has(a) ? { ...m, ...knownAsinProducts.get(a) } : m;
    });
  }
  return {
    categoryDemandHistory,
    googleTrends5y,
    targetWrittenReviews,
    reviewPageRefs,
    categoryReport24m,
    keywordMonthlyTrends,
    asinMonthlySalesTrends,
    keepaMonthlyByAsin,
    spApiCatalogDetails,
    reverseKeywordPeerTraffic,
    keywordSearchTopPeers,
  };
}
