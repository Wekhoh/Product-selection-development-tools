import { resolveCategoryReturnWithFallback } from '../observations.mjs';
import { isPayloadUpstreamFailure, unwrapMcpEnvelope } from './mcp-envelope.mjs';
import { finite } from '../utils/objects.mjs';

// Determine the leaf-first rate exclusively from the raw receipts scoped to this card.
export function observedCategoryReturn(cand, candPayloads) {
  const candLeafNodeIds = new Set();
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
        if (typeof block?.text === 'string') {
          const s = block.text.trim();
          if (s.startsWith('{') && s.endsWith('}')) {
            try {
              const p = JSON.parse(s);
              if (p && typeof p === 'object' && ('ratioComparison' in p || 'ratioComparison' in (p.data ?? {}))) {
                parsedTextObj = p.data ?? p;
                break;
              }
            } catch { /* ignore */ }
          }
        }
      }
    }
    const rawData = rawP?.structuredContent?.data ?? rawP?.structuredContent ?? rawP?.data ?? parsedTextObj ?? rawP;
    const looksLikeDemand = /(?:demand|compass)/i.test(String(item?.source_id ?? '')) ||
      Boolean(rawData && typeof rawData === 'object' && ('ratioComparison' in rawData || ('goodsTrendItems' in rawData && 'popularKeywordItems' in rawData)));
    if (looksLikeDemand && isPayloadUpstreamFailure(rawP)) {
      throw new TypeError(
        `Candidate "${cand.id}" binds a failed category_demand_report receipt ("${item.source_id}"); upstream errors cannot be treated as NO_DATA fallback.`,
      );
    }
    if (looksLikeDemand && (rawP?.dataStatus === 'NO_DATA' || rawData?.dataStatus === 'NO_DATA' || rawData?.ratioComparison === null)) {
      hasNoDataDemandReceipt = true;
    }
    const unw = unwrapMcpEnvelope(rawP);
    const rc = unw?.ratioComparison;
    if (rc && typeof rc === 'object' && (finite(rc.returnRatio) || finite(rc.avgReturnRatio))) {
      const np = String(unw?.nodePath ?? unw?.categoryId ?? '').trim();
      const tailNode = np.match(/(\d{5,15})\s*$/)?.[1] ?? null;
      validDemandReceipts.push({
        source_id: item?.source_id ?? 'unknown',
        rc,
        leafNodeId: tailNode,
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
