import { resolveCategoryReturnWithFallback } from '../observations.mjs';
import { isPayloadUpstreamFailure, mcpTextBlockJson, unwrapMcpEnvelope } from './mcp-envelope.mjs';
import { finite } from '../utils/objects.mjs';

const DEMAND_TOOL_NAMES = new Set([
  'category_demand_report',
  'sellersprite_compass_category_demand_report',
  'compass_category_demand_report',
]);

function extractTailNodeId(nodeValue) {
  if (Array.isArray(nodeValue)) {
    const last = nodeValue.map(v => String(v ?? '').trim()).filter(Boolean).at(-1) ?? '';
    return /^\d{5,15}$/.test(last) ? last : (last.match(/(\d{5,15})\s*$/)?.[1] ?? last ?? null);
  }
  const text = String(nodeValue ?? '').trim();
  if (!text) return null;
  const parts = text.split(/[:/>]/).map(s => s.trim()).filter(Boolean);
  const tail = parts.at(-1) ?? '';
  return tail.match(/(\d{5,15})\s*$/)?.[1] ?? (tail || null);
}

function isStructuredDemandReceipt(item, rawP, rawData) {
  const toolCandidates = [
    item?.tool_name,
    item?.toolName,
    rawP?.tool_name,
    rawP?.toolName,
    rawP?.request?.tool_name,
    rawP?.request?.toolName,
    rawP?.request?.name,
  ].filter(v => typeof v === 'string' && v.trim());
  if (toolCandidates.some(t => DEMAND_TOOL_NAMES.has(t.trim().toLowerCase()))) {
    return true;
  }
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return false;
  if ('ratioComparison' in rawData) return true;
  if ('goodsTrendItems' in rawData && 'popularKeywordItems' in rawData) return true;
  if (rawData.dataStatus === 'NO_DATA' && ('nodePath' in rawData || 'categoryId' in rawData || rawP?.request?.node != null)) {
    return true;
  }
  return false;
}

// Determine the leaf-first rate exclusively from the raw receipts scoped to this card.
export function observedCategoryReturn(cand, candPayloads) {
  const candLeafNodeIds = new Set();
  for (const directNode of [
    cand?.leaf_node_id,
    cand?.category_node_id,
    cand?.newcomer_cohort?.relevant_bsr_node_id,
    cand?.metrics?.low_return_preference?.leaf_node_id,
  ]) {
    if (directNode != null && /^\d{5,15}$/.test(String(directNode).trim())) {
      candLeafNodeIds.add(String(directNode).trim());
    }
  }
  const rawRelBsr = String(cand?.newcomer_cohort?.relevant_bsr_node ?? '').trim();
  for (const m of rawRelBsr.matchAll(/\b\d{5,15}\b/g)) candLeafNodeIds.add(m[0]);
  const rawCatLabel = String(cand?.metrics?.low_return_preference?.category ?? '');
  const leafTagMatch = rawCatLabel.match(/leaf\s+(\d{5,15})\b/i) ?? rawCatLabel.match(/\((\d{5,15})\)\s*$/);
  if (leafTagMatch) candLeafNodeIds.add(leafTagMatch[1]);

  const validDemandReceipts = [];
  let hasNoDataDemandReceipt = false;
  for (const item of candPayloads) {
    const rawP = item?.payload;
    let parsedTextObj = null;
    if (Array.isArray(rawP?.content)) {
      for (const block of rawP.content) {
        const p = mcpTextBlockJson(block);
        if (p && ('ratioComparison' in p || (p.data && typeof p.data === 'object' && 'ratioComparison' in p.data) || p.dataStatus === 'NO_DATA')) {
          parsedTextObj = p.data ?? p;
          break;
        }
      }
    }
    const rawData = rawP?.structuredContent?.data ?? rawP?.structuredContent ?? rawP?.data ?? parsedTextObj ?? rawP;
    const looksLikeDemand = isStructuredDemandReceipt(item, rawP, rawData);
    if (looksLikeDemand && isPayloadUpstreamFailure(rawP)) {
      throw new TypeError(
        `Candidate "${cand.id}" binds a failed category_demand_report receipt ("${item.source_id}"); upstream errors cannot be treated as NO_DATA fallback.`,
      );
    }
    if (looksLikeDemand && (rawP?.dataStatus === 'NO_DATA' || rawData?.dataStatus === 'NO_DATA' || rawData?.ratioComparison === null)) {
      hasNoDataDemandReceipt = true;
    }
    const { body: unw = unwrapMcpEnvelope(rawP) } = item;
    const rc = unw?.ratioComparison;
    if (rc && typeof rc === 'object' && (finite(rc.returnRatio) || finite(rc.avgReturnRatio))) {
      const tailNode = extractTailNodeId(unw?.nodePath ?? unw?.nodeIdPath ?? unw?.categoryId ?? rawP?.request?.node);
      const numericTail = tailNode && /^\d{5,15}$/.test(tailNode) ? tailNode : null;
      validDemandReceipts.push({
        source_id: item?.source_id ?? 'unknown',
        rc,
        leafNodeId: numericTail,
      });
    }
  }

  if (validDemandReceipts.length === 0) return null;
  const matchingLeafReceipts = validDemandReceipts.filter(r => r.leafNodeId && candLeafNodeIds.has(r.leafNodeId));
  let expectedReturn = null;
  if (matchingLeafReceipts.length >= 1) {
    const leafVals = matchingLeafReceipts
      .map(r => resolveCategoryReturnWithFallback(r.rc, null, { preferLeafReturnRatio: true }).value)
      .filter(finite);
    if (leafVals.some(v => Math.abs(v - leafVals[0]) > 1e-6)) {
      throw new TypeError(
        `Revision 59 leaf-first return-rate ambiguity on candidate "${cand.id}": multiple bound leaf category_demand_report receipts disagree (${leafVals.join(', ')}).`,
      );
    }
    expectedReturn = leafVals[0] ?? null;
  } else if (hasNoDataDemandReceipt) {
    const hasDistinctLeafRate = validDemandReceipts.some(
      r => finite(r.rc.returnRatio) && finite(r.rc.avgReturnRatio) && Math.abs(r.rc.returnRatio - r.rc.avgReturnRatio) > 1e-6,
    );
    if (hasDistinctLeafRate && (candLeafNodeIds.size === 0 || validDemandReceipts.some(r => !r.leafNodeId))) {
      throw new TypeError(
        `Revision 59 leaf-first return-rate check on candidate "${cand.id}": department NO_DATA fallback requires explicit candidate leaf node ID (relevant_bsr_node) and receipt nodePath to prove the valid receipt is not the candidate's own leaf.`,
      );
    }
    const deptVals = validDemandReceipts
      .map(r => resolveCategoryReturnWithFallback(null, r.rc, { preferLeafReturnRatio: true }).value)
      .filter(finite);
    if (deptVals.length === 0) {
      throw new TypeError(
        `Revision 59 leaf-first return-rate check on candidate "${cand.id}": NO_DATA fallback receipt lacks department avgReturnRatio.`,
      );
    }
    if (deptVals.some(v => Math.abs(v - deptVals[0]) > 1e-6)) {
      throw new TypeError(
        `Revision 59 leaf-first return-rate ambiguity on candidate "${cand.id}": bound fallback category_demand_report receipts have conflicting avgReturnRatio values (${deptVals.join(', ')}).`,
      );
    }
    expectedReturn = deptVals[0];
  } else if (validDemandReceipts.length > 1) {
    throw new TypeError(
      `Revision 59 leaf-first return-rate ambiguity on candidate "${cand.id}": ${validDemandReceipts.length} category_demand_report receipts bound without matching candidate leaf node (${[...candLeafNodeIds].join(',') || 'none'}); set newcomer_cohort.relevant_bsr_node or bind only the candidate's leaf report.`,
    );
  } else {
    const only = validDemandReceipts[0];
    if (only.leafNodeId && candLeafNodeIds.size > 0 && !candLeafNodeIds.has(only.leafNodeId)) {
      throw new TypeError(
        `Revision 59 leaf-first return-rate mismatch on candidate "${cand.id}": bound category_demand_report node (${only.leafNodeId}) disagrees with candidate leaf node (${[...candLeafNodeIds].join(',')}) without a NO_DATA leaf receipt.`,
      );
    }
    expectedReturn = resolveCategoryReturnWithFallback(only.rc, null, { preferLeafReturnRatio: true }).value;
  }
  return expectedReturn;
}

// Bind the rate to the exact marketplace leaf observed for the pricing peer.
// A report on a sibling node cannot establish a missing-leaf fallback.
export function categoryReturnForLeaf(path, payloads, requestPaths = () => []) {
  if (!path?.length) return null;
  const leaf = String(path.at(-1));
  const normalizedPath = path.map(n => String(n));
  const reports = [];
  for (const record of payloads) {
    const { payload, source_id, body = unwrapMcpEnvelope(payload) } = record;
    if (isPayloadUpstreamFailure(payload)) {
      const rawData = payload?.structuredContent?.data ?? payload?.data ?? payload;
      if (isStructuredDemandReceipt({ source_id }, payload, rawData)) {
        throw new TypeError('Failed category_demand_report cannot supply a return rate.');
      }
      continue;
    }
    if (!body || typeof body !== 'object' || !('ratioComparison' in body || body.dataStatus === 'NO_DATA' || body.dataStatus === 'OK')) continue;
    const node = extractTailNodeId(body.nodeIdPath ?? body.categoryId ?? body.nodePath);
    const requested = new Set([...requestPaths(record), payload?.request?.node, payload?.request?.parameters?.nodeIdPath]
      .map(extractTailNodeId).filter(Boolean));
    // Current SellerSprite originals return a label (or null for NO_DATA). Bind those via the recorded request.
    const hasNodeId = /^\d{5,15}$/.test(node ?? '');
    if (hasNodeId && requested.size && !requested.has(node)) continue;
    if (!requested.size && !('ratioComparison' in body || body.dataStatus === 'NO_DATA')) continue;
    const nodes = hasNodeId || !requested.size ? [node] : requested;
    for (const boundNode of nodes) {
      if (normalizedPath.includes(boundNode)) reports.push({ node: boundNode, id: source_id, comparison: body.ratioComparison,
        status: body.dataStatus, period: body.dataMonth ?? body.period ?? null });
    }
  }
  const leafReports = reports.filter(report => report.node === leaf);
  if (!leafReports.length) return null;
  const resolved = leafReports.flatMap(report => {
    if (report.status === 'NO_DATA') return [];
    const result = resolveCategoryReturnWithFallback(report.comparison);
    return result.value == null ? [] : [{ ...result, period: report.period, source_id: report.id, source_node: leaf, target_leaf_node: leaf }];
  });
  const primary = resolved.filter(result => !result.fallback_used);
  let choices = primary.length ? primary : resolved;
  if (!choices.length) {
    for (const node of normalizedPath.slice(0, -1).reverse()) {
      choices = reports.filter(report => report.node === node && report.status !== 'NO_DATA' && finite(report.comparison?.avgReturnRatio))
        .map(report => ({
          ...resolveCategoryReturnWithFallback(null, { avgReturnRatio: report.comparison.avgReturnRatio, category_label: node }),
          period: report.period, source_id: report.id, missing_leaf_receipt: leafReports[0].id, source_node: node, target_leaf_node: leaf,
        })).filter(result => finite(result.value));
      if (choices.length) break;
    }
  }
  if (choices.some(result => result.value !== choices[0].value)) throw new TypeError('Conflicting category return rates for the same node.');
  return choices[0] ?? null;
}
