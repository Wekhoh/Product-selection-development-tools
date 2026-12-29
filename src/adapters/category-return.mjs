import { evidenceDay } from '../utils/dates.mjs';
import { isPayloadUpstreamFailure } from './mcp-envelope.mjs';

// A category report can contain a labelled nodePath instead of the full ID path.
// In that case the saved request establishes the path, with any returned ID as a cross-check.
function reportFor(path, { ref, body, params, observedAt }) {
  if ([body.market, body.marketplace, params.marketplace].some((site) => site && site !== 'US'))
    throw Error('退货率报告站点不符');
  const updated = body.lastUpdatedTime;
  if (updated != null && (!evidenceDay(updated) || (observedAt
    ? Date.parse(updated) > Date.parse(observedAt) : evidenceDay(updated) > ref.day)))
    throw Error('退货率报告更新时间不符');
  const requested = params.node_paths;
  const node = requested?.[0];
  if (
    params.days !== 365 ||
    (body.days != null && body.days !== 365) ||
    !Array.isArray(requested) ||
    requested.length !== 1 ||
    !path.includes(node)
  )
    throw Error('退货率报告必须对应目标类目路径或其上级、365 天');
  for (const value of [body.nodeIdPath, body.categoryId, body.nodePath]) {
    const tail = String(value ?? '')
      .split(/[:/>,]/)
      .at(-1)
      .trim();
    if (/^\d+$/.test(tail) && tail !== node.split(':').at(-1)) throw Error('退货率报告类目与请求不符');
  }
  if (isPayloadUpstreamFailure(body) || (body.dataStatus && !['OK', 'NO_DATA'].includes(body.dataStatus)))
    throw Error('退货率请求失败，不能按细类缺失处理');

  const rates = body.ratioComparison;
  const empty = body.dataStatus === 'NO_DATA';
  const leaf = empty ? null : rates?.returnRatio;
  const average = empty ? null : rates?.avgReturnRatio;
  for (const rate of [leaf, average]) {
    if (rate != null && (!Number.isFinite(rate) || rate < 0 || rate > 100)) throw Error('退货率原值无效');
  }
  // An unrecognized successful response cannot prove that a leaf has no data.
  const missing = empty || rates === null || rates?.returnRatio === null;
  return { ref, node, leaf, average, missing, observedAt, lastUpdatedTime: updated ?? null, period: body.dataMonth ?? body.period ?? null };
}

export function categoryReturnForLeaf(nodeIdPath, originals, asOf) {
  if (!nodeIdPath || !originals.length) return null;
  const nodes = nodeIdPath.split(':');
  const path = nodes.map((_, i) => nodes.slice(0, i + 1).join(':'));
  const reports = originals.map((original) => reportFor(path, original));
  const day = asOf ?? reports[0].ref.day;
  if (!day || reports.some(({ ref }) => ref.day !== day)) throw Error('退货率证据与当前观察日不符');
  const leaves = reports.filter((r) => r.node === nodeIdPath);
  if (!leaves.length) return null;

  function select(rows, key, missingLeaf) {
    const valid = rows.filter((r) => r[key] != null);
    const row = valid[0];
    if (!row) return null;
    if (valid.some((r) => r[key] !== row[key])) throw Error('同类目同期退货率冲突');
    const fallback = key === 'average';
    return {
      value: Number((row[key] / 100).toFixed(10)),
      unit: 'fraction',
      source_id: row.ref,
      source_field: fallback ? 'ratioComparison.avgReturnRatio' : 'ratioComparison.returnRatio',
      target_leaf_node: nodes.at(-1),
      source_node: row.node.split(':').at(-1),
      period: row.period,
      lastUpdatedTime: row.lastUpdatedTime,
      observedAt: row.observedAt,
      fallback_used: fallback,
      tag: fallback ? '细类退货率缺失，使用大类均值' : null,
      ...(missingLeaf && { missing_leaf_receipt: missingLeaf }),
    };
  }

  const own =
    select(leaves, 'leaf') ??
    select(
      leaves.filter((r) => r.missing),
      'average'
    );
  if (own) return own;
  const missing = leaves.find((r) => r.missing);
  if (!missing) return null;
  for (const node of path.slice(0, -1).reverse()) {
    const result = select(
      reports.filter((r) => r.node === node),
      'average',
      missing.ref
    );
    if (result) return result;
  }
  return null;
}
