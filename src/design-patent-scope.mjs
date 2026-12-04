import { latestObservations, toUsSiteCalendarDate } from './observations.mjs';
import { canonicalJson } from './utils/objects.mjs';

export function designPatentIds(text) {
  const matches = String(text ?? '').matchAll(/\b(?:US[\s.-]*)?D[\s-]*(\d{1,3}(?:,\d{3})+|\d{5,8})(?:\s*S1?)?\b/gi);
  return Array.from(matches, ([, digits]) => 'USD' + Number(digits.replaceAll(',', '')) + 'S1');
}

export function isInactiveDesignGrant(status) {
  return status === 'expired' || status === 'abandoned';
}

export function patentObservationDay(record) {
  return toUsSiteCalendarDate(record.verified_at ?? record.observed_at ?? record.checked_at ??
    record.observation_date ?? record.as_of_date ?? record.fetched_at);
}

function grantPriority(record) {
  if (inactiveGrant(record)) return 3;
  if (record.applies_to_target_spec === false) return 2;
  return (record.legal_status_hint ?? record.legal_status) === 'active' ? 1 : 0;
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
    const ids = designPatentIds([citation?.identifier, citation?.patent_id, citation?.url, citation?.title].join(' '));
    for (const id of new Set(ids)) {
      if (!citations.has(id)) citations.set(id, []);
      citations.get(id).push(citation);
    }
  }
  const publicEvidence = publicDesignPatents.filter(grant => inactiveGrant(grant) || grant.legal_status_hint === 'active' ||
    ['compare_official_views', 'verify_grant_status'].includes(grant.next_action));
  const verified = new Map(latestPublicDesignGrants(publicEvidence).map(grant => [designPatentIds(grant.patent_id)[0], grant]));
  const applicable = new Map(), outOfScopeIds = new Set();
  for (const id of [...new Set([...citations.keys(), ...verified.keys()])].sort()) {
    const citation = latestGrant(citations.get(id) ?? []);
    const grant = verified.get(id);
    const status = latestGrant(citation ? [citation] : [], grant ? [grant] : []);
    if (citation?.applies_to_target_spec === false || inactiveGrant(status)) outOfScopeIds.add(id);
    else applicable.set(id, grant ? { title: id, url: grant.patent_url, ...citation,
      legal_status: status.legal_status_hint ?? status.legal_status } : citation);
  }
  return { applicable, outOfScopeIds };
}
