export function designPatentIds(text) {
  const matches = String(text ?? '').matchAll(/\b(?:US[\s.-]*)?D[\s-]*(\d{1,3}(?:,\d{3})+|\d{5,8})(?:\s*S1?)?\b/gi);
  return Array.from(matches, ([, digits]) => 'USD' + Number(digits.replaceAll(',', '')) + 'S1');
}

export function designPatentScope(section) {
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
  return { applicable, outOfScopeIds };
}
