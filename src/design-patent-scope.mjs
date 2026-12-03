export function designPatentIds(text) {
  const matches = String(text ?? '').matchAll(/\b(?:US[\s.-]*)?D[\s-]*(\d{1,3}(?:,\d{3})+|\d{5,8})(?:\s*S1?)?\b/gi);
  return Array.from(matches, ([, digits]) => 'USD' + Number(digits.replaceAll(',', '')) + 'S1');
}

export function isInactiveDesignGrant(status) {
  return status === 'expired' || status === 'abandoned';
}

export function designPatentScope(section, publicDesignPatents = []) {
  const applicable = new Map();
  const outOfScopeIds = new Set();
  for (const citation of section?.citations ?? []) {
    const ids = designPatentIds([citation?.identifier, citation?.patent_id, citation?.url, citation?.title].join(' '));
    for (const id of ids) {
      if (citation?.applies_to_target_spec === false || isInactiveDesignGrant(citation?.legal_status)) {
        outOfScopeIds.add(id);
      } else {
        applicable.set(id, citation);
      }
    }
  }
  for (const grant of publicDesignPatents) {
    const inactive = grant.next_action === 'record_inactive_grant' || isInactiveDesignGrant(grant.legal_status_hint);
    if (!inactive && !['compare_official_views', 'verify_grant_status'].includes(grant.next_action)) continue;
    for (const id of designPatentIds(grant.patent_id)) {
      if (inactive) {
        applicable.delete(id);
        outOfScopeIds.add(id);
        continue;
      }
      if (outOfScopeIds.has(id)) continue;
      const prior = applicable.get(id);
      if (!prior || !prior.legal_status || prior.legal_status === 'unknown') {
        applicable.set(id, { title: id, url: grant.patent_url, ...prior, legal_status: grant.legal_status_hint ?? prior?.legal_status });
      }
    }
  }
  return { applicable, outOfScopeIds };
}
