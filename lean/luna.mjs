import { isPlainObject, nonemptyStr as text } from '../src/utils/objects.mjs';
import { sanitizeWorkflowEvidence } from '../src/contracts.mjs';
import { canonicalModel, DEFAULT_DECISIONS_MODEL } from '../src/openai/pricing.mjs';
import { decisionRequest, decisionAnswers } from '../src/openai/decision-answers.mjs';
import { workflowLogicalRequestId, payloadHash } from '../src/openai/idempotent-executor.mjs';
import { verifiedPayload } from '../src/openai/budget-ledger.mjs';
import { digest } from './receipts.mjs';

function plan(task, entries, labels, subject = {}, images = []) {
  const request = decisionRequest(task, entries, subject, labels, images);
  const input = request.input[0].content.at(-1).data.subject;
  return { task, input, request, logicalRequestId: workflowLogicalRequestId(task, input, request) };
}

export function classify(entries, uses) {
  if (!entries.length) return null;
  if (!Array.isArray(uses) || !uses.every(text)) throw Error('缺购买用途');
  const labels = uses.map((label) => label.trim()).sort();
  const ordered = entries.toSorted((a, b) => a.key.localeCompare(b.key));
  return plan('lean-use', ordered, [...labels, 'unknown']);
}

const validPosition = (n) => Number.isSafeInteger(n) && n > 0;

function pageEntries(offers) {
  if (!Array.isArray(offers)) throw Error('缺货源列表');
  const positions = new Set();
  return Array.from(offers, (row, i) => {
    if (!isPlainObject(row)) throw Error('缺货源记录');
    const { offer: id, position = i + 1, loaded = null } = row;
    const offer = Number.isSafeInteger(id) ? String(id) : text(id) && id.trim();
    if (!offer || !/^0*[1-9]\d*$/.test(offer)) throw Error('缺有效货源编号');
    if (!validPosition(position) || positions.has(position)) throw Error('货源原页位置无效或重复');
    positions.add(position);
    if (loaded !== null && typeof loaded !== 'boolean') throw Error('货源加载状态无效');
    const entry = { offer, position, loaded };
    for (const field of ['title', 'unit', 'price', 'moq', 'variant', 'kit', 'factory', 'thumbnail'])
      if (row[field] !== undefined) entry[field] = row[field];
    return entry;
  });
}

// Persist rows only. Seeing an offer proves neither dispatch nor inspection.
export function offerPage(offers) {
  const page = pageEntries(offers).sort((a, b) => a.position - b.position);
  const rows = page.map(({ thumbnail, ...row }) => ({
    ...row, seen: true, sent: false, inspected: false,
    ...(thumbnail != null && row.loaded !== false && { thumbnailHash: digest(thumbnail) }),
  }));
  return {
    rows: sanitizeWorkflowEvidence(rows, '1688'),
    select(positions) {
      if (positions !== undefined && !Array.isArray(positions)) throw Error('缺货源位置列表');
      const wanted = positions && new Set(positions);
      const selected = page.filter((row) => row.loaded !== false && (!wanted || wanted.has(row.position)));
      if (wanted && selected.length !== positions.length) throw Error('待送货源未登记、位置重复或未加载');
      return selected;
    },
  };
}

// Bind the page separately from the normalized request. The local page can
// change position or contain additional rows while a paid answer is reused.
export function planOffers(card, input, prepare = false) {
  if (prepare && !text(input.reason)) throw Error('请说明货源辅助能解决的具体问题');
  const prior = card.offerPages?.find((p) => p.key === input.page);
  const ref = input.ref ?? prior?.ref;
  if (prior && !input.offers && prior.rows.some((r) => r.thumbnailHash))
    throw Error('该页含图，请接续原请求或附原缩略图核对，不能改成无图重发');
  const page = offerPage(input.offers ?? prior?.rows);
  const key = digest([card.spec, ref?.sha256, page.rows]);
  if (!page.rows.length || (input.page && input.page !== key)) throw Error('货源页与本版登记不符');
  const order = prepare && supplierOrder(card.spec, page.select(input.positions));
  if (prepare && !order) throw Error('没有能送入模型的货源');
  return { page: { key, ref, rows: page.rows }, order: order && { ...order, page: key } };
}

export function receivedOffers(ledger, task, page, ref) {
  if (!ref || !page || task?.task !== 'lean-offer' || task.page !== page.key) throw Error('缺对应的货源页');
  const rows = readDecision(ledger, task, ref);
  for (const { key, position, use } of rows) {
    const row = page.rows.find((r) => r.offer === key && r.position === position);
    if (!row || row.loaded === false) throw Error('货源位置与送入原件不符');
    Object.assign(row, { sent: true, decision: ref, advice: use });
  }
  return rows;
}

export function supplierOrder(spec, offers) {
  // Canonical order keeps question and image numbers stable across page reordering.
  const ordered = pageEntries(offers).sort((a, b) => (a.offer < b.offer ? -1 : a.offer > b.offer ? 1 : 0));
  if (!ordered.length) return null;
  const images = [],
    factories = new Map(),
    sources = [];
  const rows = ordered.map(({ offer: key, title, unit, price, moq, variant, kit, thumbnail, factory, loaded }) => {
    if (loaded === false) throw Error('货源未加载');
    const input = { title, unit, price, moq, variant, kit };
    // A later identification of a duplicate supplier changes local ordering only.
    if (text(factory)) {
      const token = factory.trim().toLowerCase();
      if (!factories.has(token)) factories.set(token, factories.size + 1);
      sources.push(factories.get(token));
    } else sources.push(null);
    if (thumbnail != null) input.thumbnail = images.push({ image_url: thumbnail });
    return { key, input };
  });
  const subject = {
    form_id: spec.asin,
    spec_version: spec.version,
    spec_sha256: digest(spec),
    kit: spec.components,
    description: spec.description,
  };
  return { ...plan('lean-offer', rows, null, subject, images), sources, positions: ordered.map((row) => row.position) };
}

export function readDecision(db, plan, id) {
  const { task, input, request, logicalRequestId } = plan;
  if (logicalRequestId !== workflowLogicalRequestId(task, input, request)) throw Error('归类请求已变化');
  if (task === 'lean-offer') {
    const { positions, sources } = plan;
    if (
      !Array.isArray(positions) ||
      positions.length !== request.questions.length ||
      !positions.every(validPosition) ||
      new Set(positions).size !== positions.length ||
      !Array.isArray(sources) ||
      sources.length !== positions.length
    )
      throw Error('缺对应的货源位置或来源');
  }
  const saved = db
    .prepare(`SELECT attempt_id,account_scope,endpoint,model,status,content_status,raw_receipt_json body,
    raw_receipt_sha256 hash,domain_validation_status,payload_sha256,provider_response_id
    FROM openai_request_ledger WHERE logical_request_id=?`)
    .get(logicalRequestId);
  // A pure lookup can distinguish a genuinely new page from an unresolved
  // attempt. A caller citing a receipt must match that precise attempt.
  if (id === undefined && !saved) return null;
  if (
    saved?.account_scope !== 'openai-default' ||
    saved.endpoint !== '/v1/decisions' ||
    saved.model !== DEFAULT_DECISIONS_MODEL ||
    (id !== undefined && saved.attempt_id !== id) ||
    saved.status !== 'completed' ||
    !['usable', 'refused'].includes(saved.content_status) ||
    saved.domain_validation_status === 'invalid' ||
    !saved.body
  )
    throw Error('无对应的已完成 Luna Decisions 回执');
  id = saved.attempt_id;
  const response = JSON.parse(saved.body);
  const original = verifiedPayload(db, id, 'decision_post');
  if (
    !original ||
    payloadHash(request) !== saved.payload_sha256 ||
    digest(response) !== saved.hash ||
    digest(JSON.parse(original.toString('utf8'))) !== saved.hash ||
    canonicalModel(response.model) !== DEFAULT_DECISIONS_MODEL ||
    (response.id ?? null) !== saved.provider_response_id
  )
    throw Error('归类请求或回执不符');
  const { indexes, status } = decisionAnswers(response, request.questions);
  if (status !== saved.content_status) throw Error('拒答标记不符');
  const entries = request.input[0].content.at(-1).data.entries;
  const rows = request.questions.map(({ choices }, i) => {
    const index = indexes[i];
    const row = { key: entries[i].key, use: choices[index].description, ref: id, index };
    if (task === 'lean-offer') {
      row.source = plan.sources[i];
      row.position = plan.positions[i];
    }
    return row;
  });
  // Source aliases help check independence, but never change the original
  // page order within a grade or move a lower grade ahead of a closer offer.
  return task === 'lean-offer' ? rows.sort((a, b) => a.index - b.index || a.position - b.position) : rows;
}
