import { latestObservations, toUsSiteCalendarDate } from './observations.mjs';
import { canonicalJson } from './utils/objects.mjs';

export function designPatentIds(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  // Scrub USD currency amounts ("USD 50,000", "USD 120,000.00") and explicit "Model D-..." tokens before matching USPTO design grants.
  const scrubbed = text
    .replace(/\bUSD\s+\d[\d,.]*/gi, ' ')
    .replace(/\b(?:model|part|item|no\.?|sku|cat\.?)\s+D[-\s]*\d+\b/gi, ' ');
  const matches = scrubbed.matchAll(/\b(?:US[\s.-]*D[\s-]*|(?<![A-Z0-9-])D[\s-]?)(\d{1,3}(?:,\d{3})+|\d{5,8})(?:\s*S1?)?\b/gi);
  return Array.from(matches, ([, digits]) => 'USD' + Number(digits.replaceAll(',', '')) + 'S1');
}

function extractDesignPatentIdsFromStructuredFields(citation) {
  if (!citation || typeof citation !== 'object') return [];
  if (citation.right_type != null && citation.right_type !== 'us_design_patent') {
    return [];
  }
  const structuredCandidates = [
    citation.identifier,
    citation.patent_id,
    citation.patent_number,
  ].filter(v => typeof v === 'string' && v.trim());
  if (typeof citation.url === 'string' && citation.url.trim()) {
    const urlMatch = citation.url.match(/\/patent\/(USD\d+(?:S1?)?)\b/i);
    if (urlMatch) structuredCandidates.push(urlMatch[1]);
    else if (structuredCandidates.length === 0) structuredCandidates.push(citation.url);
  }
  // Never scan free-text citation.title or citation.summary ("Model D-10500", "USD 50,000")!
  return [...new Set(structuredCandidates.flatMap(designPatentIds))];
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

export function designPatentScope(section, publicDesignPatents = []) {
  const citations = new Map();
  for (const citation of section?.citations ?? []) {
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
    if (citation?.applies_to_target_spec === false || inactiveGrant(status)) outOfScopeIds.add(id);
    else applicable.set(id, grant ? { title: id, url: grant.patent_url, ...citation,
      legal_status: normalizePatentLegalStatus(status.legal_status_hint ?? status.legal_status) } : citation);
  }
  return { applicable, outOfScopeIds };
}

const RIGHT_SEVERITY_RANK = Object.freeze({
  no_public_hit_observed: 0,
  cleared: 0,
  needs_verification: 1,
  unknown: 1,
  potential_conflict: 2,
  confirmed_conflict: 3,
});
