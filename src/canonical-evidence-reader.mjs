import { readFileSync } from 'node:fs';
import { parseMcpReceiptText, resolveReceiptFile, unwrapMcpEnvelope } from './adapters/mcp-envelope.mjs';
import { canonicalJson, sha256Hex } from './utils/objects.mjs';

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

function collectResearchContext(originals, targetCatalogAsin, mainEntryTerms) {
  const monthlyValues = series => Array.isArray(series)
    ? series.filter(row => row?.date && typeof row.value === 'number').slice(-24) : [];
  let categoryDemandHistory = null;
  let categoryReport24m = null;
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
  for (const { source_id: file, body } of originals) {
    if (!body || typeof body !== 'object') continue;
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
          source_file: file,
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
      if (months.length) categoryReport24m = { source_file: file, months };
    }
    if (typeof body.keyword === 'string' && Array.isArray(body.series?.searchVolume)) {
      const searches = monthlyValues(body.series.searchVolume);
      const purchases = monthlyValues(body.series.purchaseVolume);
      if (searches.length) {
        keywordMonthlyTrends.push({
          source_file: file,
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
          source_file: file,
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
            source_file: file,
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
        keywordSearchTopPeers.push({ source_file: file, top_products: topProducts });
      }
    }
    if (wantedEntryKeys.size > 0 && Array.isArray(body.items) && body.items.some(it => typeof it?.keyword === 'string' && Array.isArray(it?.matchedAsins))) {
      for (const it of body.items) {
        const kw = typeof it?.keyword === 'string' ? it.keyword.trim() : '';
        if (!kw || !wantedEntryKeys.has(kw.toLowerCase()) || !Array.isArray(it.matchedAsins)) continue;
        reverseKeywordPeerTraffic.push({
          source_file: file,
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
    const ts = Array.isArray(body.ts) ? body.ts : null;
    const series = body.series;
    if (kpAsin && ts && series && typeof series === 'object') {
      const soldSeries = Array.isArray(series.monthlySoldHistory) ? series.monthlySoldHistory : [];
      const bsrSeries = Array.isArray(series.bsr) ? series.bsr : [];
      const soldByMonth = new Map();
      const bsrByMonth = new Map();
      for (let i = 0; i < ts.length; i += 1) {
        const sec = Number(ts[i]);
        if (!Number.isFinite(sec) || sec <= 0) continue;
        const month = new Date(sec * 1000).toISOString().slice(0, 7);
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
      if (monthly_sold_by_month.length || bsr_median_by_month.length) {
        keepaMonthlyByAsin.set(kpAsin, { monthly_sold_by_month, bsr_median_by_month });
      }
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
    categoryReport24m,
    keywordMonthlyTrends,
    asinMonthlySalesTrends,
    keepaMonthlyByAsin,
    spApiCatalogDetails,
    reverseKeywordPeerTraffic,
    keywordSearchTopPeers,
  };
}
