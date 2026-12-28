import { nonemptyStr as text } from '../src/utils/objects.mjs';
import { BUSINESS_THRESHOLDS as policy } from '../src/business-thresholds.mjs';
import { digest } from './receipts.mjs';
import { isRepresentative } from './domestic-us.mjs';

// Owner blueprint, 新旧候选小批比较 and 什么时候补充候选, amended 2026-12-29.
const perSide = 5,
  priority = 2;
const routes = [1, 2, 3, 4, 5];
const exclusions = ['服装', '3C 数码电子', '大型家具', '婴儿用品', '儿童产品', '强日期或节日依赖', '确认侵权', '禁售'];

export function historicalStops(db) {
  return db
    .prepare(`SELECT DISTINCT f.target_child_asin asin, f.label, f.spec_sha256 hash,
      f.saleable_set_composition_json kit,
      CASE WHEN p.form_id IS NOT NULL THEN 'delivered' ELSE f.lifecycle_status END reason
    FROM candidate_forms f LEFT JOIN candidate_presentations p USING(form_id)
    WHERE p.form_id IS NOT NULL OR f.lifecycle_status IN ('excluded','gate1a_rejected','gate1b_rejected')
    UNION SELECT f.target_child_asin, r.canonical_label, r.inspected_spec_sha256, r.physical_spec_json,
      coalesce(r.scratch_reason_code,r.status)
    FROM reservoir_items r LEFT JOIN candidate_forms f USING(form_id)
    WHERE r.status IN ('investigating','paused_external','scratched_spec')
      OR r.scratch_reason_code='owner_deferred_duplicate_pull_bundle'`)
    .all()
    .map((row) => ({ ...row, hash: row.hash ?? digest([row.label, row.kit, row.reason]) }));
}

// A historical case can still be labelled 'preview'. Only the frozen
// selection report identifies what was actually delivered. Never load its
// images, prices or conclusions into a new investigation.
export function registeredStops(db) {
  return db.prepare(`SELECT r.id batch, c.value ->> '$.asin' asin, c.value ->> '$.id' id,
      c.value ->> '$.spec' kit, json_extract(r.state,'$.members.' || (c.value ->> '$.asin') || '.key') opportunity
    FROM rehearsals r, json_each(r.state, '$.final.cards') c
    WHERE json_extract(r.state,'$.mode')='selection' AND json_extract(r.state,'$.final.registered')=1`)
    .all().map((s) => ({ ...s, hash: digest([s.batch, s.id, s.kit]), reason: 'delivered' }));
}

// The exceptional fresh run kept a separate list while its predecessor was
// paused. Merge their observations once, without moving either batch's work.
export function inheritedPool(ordinary, separate, paused = []) {
  const list = structuredClone({ items: ordinary.items, groups: ordinary.groups });
  for (const item of Object.values(list.items)) {
    if (item.status === 'active' || paused.includes(item.row.asin)) item.hold ??= 'paused_external';
  }
  for (const [key, group] of Object.entries(separate.groups)) {
    const old = list.groups[key];
    list.groups[key] = old
      ? { ...old, ...group, first: old.first, entered: Math.min(old.entered, group.entered) }
      : { ...group };
  }
  for (const [asin, item] of Object.entries(separate.items)) {
    const old = list.items[asin];
    const merged = structuredClone(item);
    if (old) {
      merged.first = old.first;
      merged.sources = [...new Map([...old.sources, ...item.sources].map((s) => [s.page + '/' + s.route, s])).values()];
      merged.hold ??= old.hold;
      merged.exclusion ??= old.exclusion;
      if (!item.relation && old.relation) Object.assign(merged, { key: old.key, relation: old.relation });
      if (['registered', 'blocked', 'ended'].includes(old.status) && item.status === 'waiting')
        Object.assign(merged, { status: old.status, previous: old.previous });
    }
    list.items[asin] = merged;
  }
  list.classes = Object.fromEntries(Object.entries({ ...ordinary.classes, ...separate.classes }).filter(([, v]) => v.ref));
  return list;
}

export function stopped(stops, asin, key, match) {
  return stops.find((s) => s.asin === asin || (match && s.hash === match) ||
    (key && s.opportunity === key));
}

export function semantics(row) {
  const { asin, title, nodeIdPath, nodeLabelPath, sku, variant, kit, keyword, context } = row;
  const fields = asin
    ? { asin, title, nodeIdPath, nodeLabelPath, sku, variant, kit }
    : { keyword: keyword?.trim().toLowerCase(), context, nodeIdPath };
  if ((row.marketplace && row.marketplace !== 'US') || !(asin ? text(title) : text(keyword)))
    throw Error('归类对象无效');
  const input = JSON.parse(JSON.stringify({ marketplace: 'US', ...fields }));
  return { key: digest(['lean-20261226', input]), input };
}

// Only the advisory classification travels back from Decisions. No commercial rank.
export function classification(rows, cache) {
  const unseen = new Map();
  for (const row of rows) {
    const { key, input } = semantics(row);
    if (!cache[key] || ['prepared', 'needed'].includes(cache[key].status)) unseen.set(key, input);
  }
  return [...unseen].map(([key, input]) => ({ key, input }));
}

export function purchase(row) {
  return (
    /^[A-Z0-9]{10}$/.test(row.asin) &&
    text(row.title) &&
    (!row.currency || row.currency === 'USD') &&
    Number.isFinite(row.price) &&
    row.price >= policy.minimum_reference_price_usd &&
    ((isRepresentative(row) && Number.isFinite(row.monthlySales) && row.monthlySales > 0) ||
      (row.conversion?.asin === row.asin &&
        row.conversion.share > 0 &&
        row.conversion.share <= 1 &&
        row.conversion.ref))
  );
}

export function pool() {
  return { items: {}, groups: {}, classes: {} };
}

// Missing attributes in another result on the same day do not erase evidence.
// A different seller or spec cannot inherit that seller's fields or a prior SKU.
function mergeFacts(prior, row, ref) {
  if (!prior || !ref.day || prior.day !== ref.day) return row;
  const saved = prior.row;
  if (
    ['sku', 'parent', 'variant', 'kit'].some(
      (field) => saved[field] != null && row[field] != null && digest(saved[field]) !== digest(row[field])
    )
  )
    return row;
  const merged = { ...saved };
  if ((row.sellerId && saved.sellerId !== row.sellerId) || (row.sellerName && row.sellerName !== saved.sellerName)) {
    delete merged.sellerId;
    delete merged.sellerName;
  }
  for (const [field, value] of Object.entries(row)) if (value != null) merged[field] = value;
  return merged;
}

export function observe(list, { batch, route, ref, rows, keyword, decisions = {}, independent = [], at }, stops = []) {
  if (!routes.includes(route) || !text(batch) || !ref?.hash || !Number.isFinite(at)) throw Error('缺来源');
  const page = digest([batch, ref.hash]);
  const unassigned = new Set(independent);
  for (const incoming of rows) {
    const { asin } = incoming;
    const prior = list.items[asin];
    const row = mergeFacts(prior, incoming, ref);
    if (!/^[A-Z0-9]{10}$/.test(asin) || !text(row.title)) continue;
    const decision = decisions[asin] ?? {};
    const { exclude, quote, reason, opportunity } = decision;
    if ((exclude || opportunity) && !(text(quote) && row.title.includes(quote) && text(reason)))
      throw Error('缺归组或排除的商品原文');
    if (exclude && !exclusions.includes(exclude)) throw Error('不属于已定排除项');
    const key = opportunity ? digest(['need', opportunity]) : (prior?.key ?? asin);
    if (prior && prior.key !== key && prior.status !== 'waiting') throw Error('在查或冻结对象不可重组');
    const item = (list.items[asin] ??= { status: 'waiting', sources: [], first: batch });
    // A changed original is a cue to check the recorded gap, not permission
    // to resume. A different page hash alone says nothing about this child.
    if (item.status === 'blocked' && item.previous && !item.previous.seen?.includes(ref.hash)) {
      const fields = ['title', 'variant', 'sku', 'kit', 'price', 'pkgDimensions', 'pkgWeight', 'fulfillment',
        'sellerId', 'material', 'dimensions', 'weight', 'monthlySales', 'conversion']
        .filter((key) => incoming[key] != null && digest(incoming[key]) !== digest(prior.row[key] ?? null));
      if (fields.length) item.update = { batch, fields, id: ref.id, route };
    }
    if (!item.sources.some((s) => s.page === page && s.route === route))
      item.sources.push({ page, route, ref, at, ...(keyword && { keyword }),
        ...(route === 2 && unassigned.has(asin) && { independent: true }) });
    const group = (list.groups[key] ??= { first: prior?.first ?? batch, entered: at });
    if (prior && prior.key !== key) {
      const old = list.groups[prior.key];
      if (old.entered < group.entered || (group.first === batch && old.first !== batch)) {
        group.first = old.first;
        group.entered = old.entered;
      }
    }
    const fingerprint = semantics(row).key;
    if (item.fingerprint !== fingerprint && !['禁售', '确认侵权'].includes(item.exclusion?.exclude)) item.exclusion = null;
    if (exclude) item.exclusion = { ...decision, ref };
    if (opportunity) item.relation = decision;
    const hold = stopped(stops, asin, key, decision.match);
    if (decision.match && !hold) throw Error('历史身份不存在');
    if (decision.match && hold?.batch && !(text(quote) && row.title.includes(quote) && text(reason)))
      throw Error('换链接同套须有原文和判断依据');
    if (decision.match) item.match = { ...decision, ref };
    Object.assign(item, { key, row, fingerprint, day: ref.day, hold: hold?.reason ?? item.hold });
  }
}

function order(a, b) {
  return (a.compared ?? a.entered) - (b.compared ?? b.entered) ||
    (a.turn ?? 0) - (b.turn ?? 0) || Number(b.preferred) - Number(a.preferred) || a.row.asin.localeCompare(b.row.asin);
}

export function opportunities(list, { batch, onlyNew, permit = () => true, prefer, slots }) {
  const byNeed = new Map();
  const reserved = new Set(
    Object.values(list.items)
      .filter((item) => ['preview', 'registered'].includes(item.status))
      .map((item) => item.key)
  );
  for (const item of Object.values(list.items)) {
    const group = list.groups[item.key];
    if (
      reserved.has(item.key) ||
      item.hold ||
      item.exclusion ||
      !purchase(item.row) ||
      !permit(item.row) ||
      (onlyNew && group.first !== batch) ||
      !['waiting', 'active'].includes(item.status)
    )
      continue;
    if (group.closed && !(item.relation?.remedy && item.relation.reason)) continue;
    const { key, row, status, sources, fingerprint, day, relation, previous, change } = item;
    const preferred = prefer?.(row) === true;
    const prior = byNeed.get(item.key);
    if (!prior || status === 'active' || (prior.status !== 'active' && !prior.preferred && preferred))
      byNeed.set(key, { ...group, key, row, status, sources, fingerprint, day, relation, previous, change, preferred });
  }
  // Reserve and comparison share the same decision. Skipping the entire
  // slate suspends its unchanged offers, without deleting the observations.
  return [...byNeed.values()].filter((item) => {
    const { last } = item;
    if (item.status === 'active' || last?.batch !== batch) return true;
    item.unchanged = (last.skipped ?? last.basis) === basis(item);
    return !(last.skipped && item.unchanged && (!slots || last.slots === slots));
  });
}

// A multi-route observation has one seat. Reassign it if doing so lets a
// different opportunity represent a route that has no other candidate.
function newSide(fresh) {
  const turns = (a, b) => (a.shown ?? 0) - (b.shown ?? 0);
  fresh.sort((a, b) => turns(a, b) || Number(b.preferred) - Number(a.preferred) || order(a, b));
  const seats = new Map();
  function place(item, tried) {
    for (const { route, independent } of item.sources) {
      if (independent || tried.has(route) || !routes.includes(route)) continue;
      tried.add(route);
      if (!seats.has(route) || place(seats.get(route), tried)) {
        seats.set(route, item);
        return true;
      }
    }
    return false;
  }
  for (const item of fresh) {
    if (seats.size === routes.length) break;
    place(item, new Set());
  }
  const represented = routes.map((r) => seats.get(r)).filter(Boolean);
  represented.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  return [...new Set([...represented, ...fresh])].sort(turns);
}

function basis(item) {
  const { price, monthlySales, rating, reviewCount, conversion, fulfillment, pkgDimensions, pkgWeight } = item.row;
  return digest([item.fingerprint, price, monthlySales, rating, reviewCount, conversion?.share, fulfillment,
    pkgDimensions, pkgWeight, item.change?.ref?.hash]);
}

// Start with the longest wait. Rotate the search terms and, within each
// term, its pages. Older receipts have a request fingerprint but no term.
function oldSide(ordered, limit) {
  const directions = new Map();
  for (const item of ordered) {
    const source = item.sources.findLast((s) => s.ref.tool === 'asin_list') ?? item.sources.at(-1);
    const term = source.keyword ?? item.row.keyword;
    const direction = text(term) ? term.trim().toLowerCase() : (source.ref.request ?? source.page);
    if (!directions.has(direction)) directions.set(direction, new Map());
    const pages = directions.get(direction);
    if (!pages.has(source.page)) pages.set(source.page, []);
    pages.get(source.page).push(item);
  }
  const queue = [...directions.values()].map((pages) => [...pages.values()]);
  const chosen = [];
  while (chosen.length < limit && queue.length) {
    const pages = queue.shift();
    const page = pages.shift();
    chosen.push(page.shift());
    if (page.length) pages.push(page);
    if (pages.length) queue.push(pages);
  }
  return chosen;
}

export function shortlist(list, scope, available = opportunities(list, scope)) {
  const waiting = available.filter((item) => item.status === 'waiting');
  const fresh = [];
  const old = waiting.filter((item) => item.first !== scope.batch && item.recommended).sort(order).slice(0, priority);
  for (const item of old) item.priority = true;
  const unseen = [], repeats = [], recent = [];
  for (const item of waiting) {
    if (item.priority) continue;
    if (!item.unchanged) unseen.push(item);
    else (item.turn === list.turn ? recent : repeats).push(item);
  }
  // Either side may fill all spare seats before unchanged repeats return.
  for (const candidates of [unseen, repeats, recent]) {
    const slots = 2 * perSide - fresh.length - old.length;
    if (!slots) break;
    const newer = newSide(candidates.filter((r) => r.first === scope.batch));
    const older = candidates.filter((r) => r.first !== scope.batch).sort(order);
    const freshSlots = Math.min(slots, Math.max(0, perSide - fresh.length, slots - older.length));
    fresh.push(...newer.slice(0, freshSlots));
    old.push(...oldSide(older, 2 * perSide - fresh.length - old.length));
  }
  return [...fresh, ...old];
}

export function compare(list, scope, { shown, selected, backup = [], at, slots, reason }) {
  const snapshot = shortlist(list, { ...scope, slots });
  if (
    !text(reason) ||
    !Number.isFinite(at) ||
    !Number.isSafeInteger(slots) ||
    slots <= 0 ||
    !snapshot.length || !Array.isArray(selected) || !Array.isArray(backup) ||
    digest(shown) !== digest(snapshot.map((item) => item.row.asin)) ||
    ![...selected, ...backup].every((id) => shown.includes(id)) ||
    selected.length > slots ||
    new Set([...selected, ...backup]).size !== selected.length + backup.length ||
    (backup.length && selected.length !== slots)
  )
    throw Error('比较名单或调查空位不符');
  list.turn = (list.turn ?? 0) + 1;
  for (const item of snapshot) {
    const group = list.groups[item.key];
    const { asin } = item.row;
    group.turn = list.turn;
    group.compared = at;
    group.shown = (group.shown ?? 0) + 1;
    group.last = { batch: scope.batch, asin, result: 'shown' };
    if (selected.length) group.last.basis = basis(item);
    else Object.assign(group.last, { skipped: basis(item), slots });
    if (item.priority || selected.includes(asin)) {
      group.recommended = false;
      group.used = item.change?.ref?.hash ?? item.fingerprint;
    }
    if (backup.includes(asin) && (!group.used || (item.change?.ref?.hash && group.used !== item.change.ref.hash))) {
      group.recommended = true;
      group.last.result = 'backup';
      group.backups = (group.backups ?? 0) + 1;
    }
    if (selected.includes(asin)) {
      list.items[asin].status = 'active';
      group.last.result = 'selected';
      group.selected = (group.selected ?? 0) + 1;
    }
  }
  return selected.map((id) => list.items[id]);
}

export function reserve({
  target,
  registered = [],
  previews = [],
  opportunities,
  firstDone,
  started = firstDone,
  onlyNew = false,
  stopped = false,
  refill = {},
  before,
  observed = false,
  consumed,
}) {
  const credited = new Set([...registered, ...previews]);
  const remaining = Math.max(0, target - credited.size);
  const active = new Set(opportunities.map((row) => row.key).filter((key) => !credited.has(key)));
  const available = active.size;
  const shortage = available < 2 * remaining;
  const discovery = !stopped && remaining > 0 && (shortage || onlyNew || !!started);
  const next = { ...refill };
  // A smaller R or a restored preview can move the threshold without having
  // discovered or exhausted any opportunity. Neither buys another round.
  if (before && next.used) {
    if (observed && remaining && !shortage && available > before.available) next.restored = true;
    if (shortage) {
      if (next.restored && before.remaining === remaining && before.available >= 2 * remaining &&
          consumed != null && !active.has(consumed) && !credited.has(consumed)) next.used = false;
      next.restored = false;
    }
  }
  return {
    remaining,
    available,
    discovery,
    refill: next,
    canRefill: discovery && firstDone && shortage && !next.used,
    optional: discovery && available < 4 * remaining,
  };
}
