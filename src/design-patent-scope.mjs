export function designPatentIds(text) {
  const matches = String(text ?? '').matchAll(/\b(?:US[\s.-]*)?D[\s-]*(\d{1,3}(?:,\d{3})+|\d{5,8})(?:\s*S1?)?\b/gi);
  return Array.from(matches, ([, digits]) => 'USD' + Number(digits.replaceAll(',', '')) + 'S1');
}

export function designPatentScope(section, publicDesignPatents = []) {
  const applicable = new Map();
  const outOfScopeIds = new Set();
  for (const citation of section?.citations ?? []) {
    const ids = designPatentIds([citation?.identifier, citation?.patent_id, citation?.url, citation?.title].join(' '));
    for (const id of ids) {
      if (citation?.applies_to_target_spec === false || ['expired', 'abandoned'].includes(citation?.legal_status)) {
        outOfScopeIds.add(id);
      } else {
        applicable.set(id, citation);
      }
    }
  }
  for (const grant of publicDesignPatents) {
    if (grant.next_action !== 'compare_official_views') continue;
    for (const id of designPatentIds(grant.patent_id)) {
      if (!applicable.has(id)) applicable.set(id, { title: id, url: grant.patent_url, legal_status: grant.legal_status_hint });
    }
  }
  return { applicable, outOfScopeIds };
}
