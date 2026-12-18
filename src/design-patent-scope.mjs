import { latestObservations, toUsSiteCalendarDate } from './observations.mjs';
import { canonicalJson } from './utils/objects.mjs';

function linkedPatentPublication(url) {
  const source = URL.parse(url);
  if (source?.protocol !== 'https:' || source.username || source.password) return null;
  if (source.hostname === 'patents.google.com') {
    return /^\/patent\/([a-z0-9]+)(?:\/|$)/i.exec(source.pathname)?.[1] ?? null;
  }
  if (source.hostname === 'image-ppubs.uspto.gov' || source.hostname === 'ppubs.uspto.gov') {
    return /\/downloadPdf\/((?:US-)?D\d{5,8}(?:-?S1?)?)\/?$/i.exec(source.pathname)?.[1] ?? null;
  }
  return null;
}

export function usUtilityPublicationId(citation) {
  if (citation?.jurisdiction === 'other' || citation?.right_type !== 'us_utility_patent') return null;
  const raw = citation.identifier ?? citation.patent_id ?? citation.patent_number ?? '';
  const publication = String(raw).toUpperCase().replace(/[\s,-]/g, '');
  if (/^US\d+[AB]\d?$/.test(publication)) return publication;
  // A link can supply the missing kind code, never replace a different number or jurisdiction.
  const linked = linkedPatentPublication(citation.url)?.toUpperCase();
  const digits = /^US(\d+)[AB]\d?$/.exec(linked)?.[1];
  if (!digits || (publication && publication !== digits && publication !== 'US' + digits)) return null;
  return linked;
}

export function designPatentIds(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  // A trailing design kind code (S or S1) distinguishes "USD 1,089,400 S1" from a dollar amount.
  const scrubbed = text
    .replace(/\bUSD\s+(?![\d,]+\s*S1?\b)\d[\d,.]*/gi, ' ')
    .replace(/\b(?:model|part|item|no\.?|sku|cat\.?)\s+D[-\s]*\d+\b/gi, ' ');
  const matches = scrubbed.matchAll(/\b(?:US[\s.-]*D[\s-]*|(?<![A-Z0-9-])D[\s-]?)(\d{1,3}(?:,\d{3})+|\d{5,8})(?:\s*S1?)?\b/gi);
  return Array.from(matches, ([, digits]) => 'USD' + Number(digits.replaceAll(',', '')) + 'S1');
}

function structuredDesignPatentIds(value) {
  // A typed design identifier can omit S/S1. Keep decimal points out of the number.
  const compact = value.toUpperCase().replace(/[\s,-]/g, '');
  const match = /^(?:US)?D(\d{5,8})(?:S1?)?$/.exec(compact);
  return match ? ['USD' + Number(match[1]) + 'S1'] : designPatentIds(value);
}

function extractDesignPatentIdsFromStructuredFields(citation) {
  if (!citation || typeof citation !== 'object') return [];
  if (citation.jurisdiction === 'other') return [];
  if (citation.right_type != null && citation.right_type !== 'us_design_patent') {
    return [];
  }
  const structuredCandidates = [
    citation.identifier,
    citation.patent_id,
    citation.patent_number,
  ].filter(v => typeof v === 'string' && v.trim());
  if (typeof citation.url === 'string' && citation.url.trim()) {
    const publication = linkedPatentPublication(citation.url);
    if (publication) structuredCandidates.push(publication);
    else if (structuredCandidates.length === 0) structuredCandidates.push(citation.url);
  }
  // Never scan free-text citation.title or citation.summary ("Model D-10500", "USD 50,000")!
  const parse = citation.right_type === 'us_design_patent' ? structuredDesignPatentIds : designPatentIds;
  return [...new Set(structuredCandidates.flatMap(parse))];
}

export function isDesignPatentCitation(citation) {
  return citation?.right_type === 'us_design_patent' || extractDesignPatentIdsFromStructuredFields(citation).length > 0;
}

export function normalizePatentLegalStatus(rawStatus) {
  const s = String(rawStatus ?? '').trim().toLowerCase();
  if (!s) return 'unknown';
  // Check inactive / expired / abandoned / lapsed BEFORE matching substring "active"!
  if (/\b(?:abandoned|withdrawn|rejected)\b/.test(s)) return 'abandoned';
  if (/\b(?:inactive|not\s+active|expired|lapsed|ceased|terminated|revoked|invalidated)\b/.test(s)) {
    return s === 'inactive' ? 'abandoned' : 'expired';
  }
  if (/\b(?:active|granted|in\s+force)\b/.test(s)) return 'active';
  if (/\b(?:pending|application|published)\b/.test(s)) return 'pending';
  return 'unknown';
}

export function isInactiveDesignGrant(status) {
  if (status === 'expired' || status === 'abandoned' || status === 'inactive' || status === 'lapsed') return true;
  const norm = normalizePatentLegalStatus(status);
  return norm === 'expired' || norm === 'abandoned';
}

export function patentObservationDay(record) {
  return toUsSiteCalendarDate(record.verified_at ?? record.observed_at ?? record.checked_at ??
    record.observation_date ?? record.as_of_date ?? record.fetched_at);
}

function grantPriority(record) {
  if (inactiveGrant(record)) return 3;
  if (record.applies_to_target_spec === false) return 2;
  return normalizePatentLegalStatus(record.legal_status_hint ?? record.legal_status) === 'active' ? 1 : 0;
}

function inactiveGrant(record) {
  return record.next_action === 'record_inactive_grant' || isInactiveDesignGrant(record.legal_status_hint ?? record.legal_status);
}

function latestGrant(citations, publicGrants = []) {
  const newest = latestObservations([...citations, ...publicGrants], patentObservationDay);
  const hasDated = newest.some(record => Boolean(patentObservationDay(record)));
  // Without a date on either side, a publicly verified expiry still takes precedence over an undated prescreen hint.
  const undatedInactive = hasDated ? [] : publicGrants.filter(grant => inactiveGrant(grant) && !patentObservationDay(grant));
  return [...newest, ...undatedInactive].sort((a, b) =>
    grantPriority(b) - grantPriority(a) || canonicalJson(a).localeCompare(canonicalJson(b)))[0];
}

export function latestPublicDesignGrants(records) {
  const byId = Map.groupBy(records, grant => designPatentIds(grant.patent_id)[0]);
  return [...byId.keys()].filter(Boolean).sort().map(id => latestGrant([], byId.get(id)));
}

export function designPatentScope(section, publicDesignPatents = [], atomicRights = []) {
  const citations = new Map();
  const designs = atomicRights.filter(row => row?.right_type === 'us_design_patent');
  for (const citation of [...(section?.citations ?? []), ...designs]) {
    const ids = extractDesignPatentIdsFromStructuredFields(citation);
    for (const id of ids) {
      if (!citations.has(id)) citations.set(id, []);
      citations.get(id).push(citation);
    }
  }
  const publicEvidence = publicDesignPatents.filter(grant => inactiveGrant(grant) ||
    normalizePatentLegalStatus(grant.legal_status_hint) === 'active' ||
    ['compare_official_views', 'verify_grant_status'].includes(grant.next_action));
  const verified = new Map(latestPublicDesignGrants(publicEvidence).map(grant => [designPatentIds(grant.patent_id)[0], grant]));
  const applicable = new Map(), outOfScopeIds = new Set();
  for (const id of [...new Set([...citations.keys(), ...verified.keys()])].sort()) {
    const citation = latestGrant(citations.get(id) ?? []);
    const grant = verified.get(id);
    const status = latestGrant(citation ? [citation] : [], grant ? [grant] : []);
    // A text-only hit is insufficient to dismiss an active design. Preserve a
    // supported image/text ruling unless another citation for this ID disagrees.
    const activeDesign = normalizePatentLegalStatus(status.legal_status_hint ?? status.legal_status) === 'active';
    const unrelated = section?.image_text_review === true && section.status !== 'proven_conflict' &&
      section.citations?.some(row => extractDesignPatentIdsFromStructuredFields(row).includes(id)) &&
      citations.get(id)?.every(row => row.applies_to_target_spec === false);
    if (inactiveGrant(status) || unrelated || (citation?.applies_to_target_spec === false && !activeDesign)) outOfScopeIds.add(id);
    else applicable.set(id, grant ? { title: id, url: grant.patent_url, ...citation,
      legal_status: normalizePatentLegalStatus(status.legal_status_hint ?? status.legal_status) } : citation);
  }
  return { applicable, outOfScopeIds };
}
