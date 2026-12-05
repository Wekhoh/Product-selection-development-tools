import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { BUSINESS_THRESHOLDS } from './business-thresholds.mjs';
import { invalid1688ReadbackField, isShenzhenDestination } from './contracts.mjs';
import { computeOrderPlan } from './fba-calculator.mjs';
import { sha256Hex } from './utils/objects.mjs';
import { hasValidRasterMagicBytes } from './utils/raster.mjs';
import { roundBigRat, toBigRat } from './utils/rational.mjs';

const imageResultsPath = '/kapp/1688-search/pc-image-search';
const sliderReadback = 'element => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return { display: style.display, visibility: style.visibility, width: rect.width, height: rect.height }; }';
const supportedTools = new Set(['list_pages', 'new_page', 'navigate_page', 'emulate', 'click', 'fill',
  'upload_file', 'take_snapshot', 'take_screenshot', 'evaluate_script']);

export function is1688WalkthroughCapture(file) {
  return /(?:^|[_-])step_(?:\d+\.png|[\w-]+\.txt)$/i.test(basename(file));
}

function searchProgress(progress = {}) {
  const count = progress.reframe_count ?? 0;
  const term = progress.supplementary_term ?? null;
  if (!Number.isSafeInteger(count) || count < 0 || count > BUSINESS_THRESHOLDS.max_1688_search_reframes ||
      (term !== null && (typeof term !== 'string' || !term.trim()))) {
    throw new TypeError('Invalid saved 1688 search progress.');
  }
  return { uploaded_sha256: progress.uploaded_sha256 ?? null, reframe_count: count, supplementary_term: term };
}

const SECURITY_OR_LOGIN_1688_HOSTS = new Set([
  'sec.1688.com',
  'login.1688.com',
  'pass.1688.com',
  'login.taobao.com',
  'havanalogin.taobao.com',
]);

function is1688SecurityOrLoginUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    if (SECURITY_OR_LOGIN_1688_HOSTS.has(host)) return true;
    return host.endsWith('.1688.com') && /^\/(?:_____tmd_____|punish|login)(?:\/|$)/i.test(url.pathname);
  } catch {
    return false;
  }
}

function makeCaptchaPausedError(message = '1688 redirected to security verification or login challenge (sec.1688.com / login.1688.com); pause immediately.') {
  return Object.assign(new Error(message), {
    code: 'CAPTCHA_PAUSED',
    pause_status: 'CAPTCHA_PAUSED',
  });
}

function pageKind(raw, knownOffers) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('Use the 1688 homepage, image-search results or a previously identified factory offer.');
  }
  if (is1688SecurityOrLoginUrl(raw)) return 'challenge_paused';
  if (url.protocol === 'https:' && !url.username && !url.password && !url.port) {
    if (url.hostname === 'www.1688.com' && url.pathname === '/') return 'home';
    if (url.hostname === 'air.1688.com' &&
        (url.pathname === imageResultsPath || url.pathname.startsWith(imageResultsPath + '/'))) return 'image_results';
    const offer = /^\/offer\/(\d+)\.html$/.exec(url.pathname);
    if (url.hostname === 'detail.1688.com' && offer && knownOffers?.some(id => String(id) === offer[1])) return 'factory';
  }
  throw new TypeError('Use the 1688 homepage, image-search results or a previously identified factory offer.');
}

function uploadParams(session, action, current, progress) {
  const image = action.image;
  if (current !== 'home' || action.target_kind !== 'native_file_input') {
    throw new TypeError('Upload a single target variant through the native file input on the 1688 homepage.');
  }
  if (!/^[A-Z0-9]{10}$/.test(session.target_asin ?? '') || image?.asin !== session.target_asin ||
      typeof image.path !== 'string' || action.params.filePaths?.length !== 1 || image.path !== action.params.filePaths[0] || !isAbsolute(image.path) ||
      !hasValidRasterMagicBytes(image.bytes, extname(image.path)) || sha256Hex(image.bytes) !== session.image_sha256) {
    throw new TypeError('The target ASIN, raster type and original variant image SHA-256 must match the upload.');
  }
  if (progress.uploaded_sha256 !== null || action.reframe) {
    if (progress.reframe_count >= BUSINESS_THRESHOLDS.max_1688_search_reframes) throw new TypeError('Image reframe already used.');
    progress.reframe_count++;
  }
  progress.uploaded_sha256 = session.image_sha256;
  return { uid: action.params.uid, filePaths: [image.path], includeSnapshot: false };
}

function prepareCapture(tool, params, session) {
  if (typeof params.filePath !== 'string' || !isAbsolute(params.filePath)) throw new TypeError('Capture requires a named file.');
  if (tool === 'take_snapshot') {
    if (typeof session.temp_dir !== 'string' || !isAbsolute(session.temp_dir)) throw new TypeError('Missing session temporary directory.');
    const child = relative(session.temp_dir, resolve(params.filePath));
    if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) {
      throw new TypeError('Save the snapshot inside the session temporary directory.');
    }
  } else if (is1688WalkthroughCapture(params.filePath)) {
    throw new TypeError('Save the observed evidence with a meaningful filename.');
  }
  return { ...params, filePath: resolve(params.filePath) };
}

// Bind one host command to the existing tab. Persist search_progress only after
// the host acknowledges the action. Image bytes are checked and then discarded.
export function prepare1688BrowserAction(session, action) {
  const pages = session?.active_page_ids;
  const tool = action?.tool;
  const params = action?.params ?? {};
  if (session?.browser !== 'chrome-devtools' || !supportedTools.has(tool)) {
    throw new TypeError('This operation requires the existing signed-in browser and a supported native tool.');
  }
  if (!Array.isArray(pages) || pages.length > 1 || (pages.length === 1 && pages[0] !== session.page_id) ||
      (params.pageId != null && params.pageId !== session.page_id) || session.action_in_progress) {
    throw new TypeError('Use one bound 1688 tab and perform one action at a time.');
  }
  const progress = searchProgress(session.search_progress);
  const command = { page_id: session.page_id ?? null, tool, search_progress: progress };
  if (tool === 'list_pages') return { ...command, params: {} };
  if (tool === 'new_page') {
    const initialKind = pageKind(params.url, session.known_offer_ids);
    if (initialKind === 'challenge_paused') throw makeCaptchaPausedError();
    if (pages.length || initialKind === 'image_results' || params.background === false) {
      throw new TypeError('Open at most one background tab, starting from home or a known factory.');
    }
    return { ...command, params: { url: params.url, background: true } };
  }
  if (pages.length !== 1 || !Number.isSafeInteger(session.page_id)) throw new TypeError('Bind the active tab before issuing a browser action.');
  const bound = nativeParams => ({ ...command, params: { ...nativeParams, pageId: session.page_id } });
  const current = pageKind(session.url, session.known_offer_ids);
  if (current === 'challenge_paused') {
    if (tool === 'take_snapshot' || tool === 'take_screenshot') {
      return bound(prepareCapture(tool, params, session));
    }
    if (tool === 'evaluate_script' && action.probe === 'slider_geometry' && action.uid && params.function === undefined) {
      return bound({ function: sliderReadback, args: [action.uid] });
    }
    throw makeCaptchaPausedError();
  }
  if (tool === 'navigate_page') {
    const destination = pageKind(params.url, session.known_offer_ids);
    if (destination === 'challenge_paused') throw makeCaptchaPausedError();
    if (destination === 'image_results' && current === 'factory') throw new TypeError('Return home to begin a new image search.');
    return bound({ url: params.url });
  }
  if (tool === 'take_snapshot' || tool === 'take_screenshot') {
    return bound(prepareCapture(tool, params, session));
  }
  if (tool === 'emulate') {
    const viewport = /^(\d+)x(\d+)x1$/.exec(params.viewport);
    if (!viewport || Number(viewport[1]) < BUSINESS_THRESHOLDS.min_1688_viewport_width_px ||
        Number(viewport[2]) < BUSINESS_THRESHOLDS.min_1688_viewport_height_px) {
      throw new TypeError('Use a page-level viewport large enough to capture the SKU and the settlement bar together.');
    }
    return bound({ viewport: params.viewport });
  }
  if (action.target_kind === 'plugin_multiselect' || /[（(]\s*[0-6]\s*\/\s*6\s*[)）]/.test(action.target_label ?? '')) {
    throw new TypeError('The purchasing-assistant multi-select control cannot be used for image sourcing.');
  }
  if (tool === 'evaluate_script') {
    if (action.probe !== 'slider_geometry' || !action.uid || params.function !== undefined) {
      throw new TypeError('Use the read-only geometry probe. Clicks, field edits and uploads use their native tools.');
    }
    return bound({ function: sliderReadback, args: [action.uid] });
  }
  if (typeof params.uid !== 'string' || !params.uid.trim()) throw new TypeError('Use a native target from the current snapshot.');
  if (tool === 'upload_file') return bound(uploadParams(session, action, current, progress));
  if (current === 'image_results' && (action.reframe === true || action.target_kind === 'reframe')) {
    if (progress.reframe_count >= BUSINESS_THRESHOLDS.max_1688_search_reframes) throw new TypeError('Image reframe already used.');
    progress.reframe_count++;
  }
  if (tool === 'fill' && current === 'image_results') {
    if (action.target_kind !== 'search_keyword' || typeof params.value !== 'string' || !params.value.trim() ||
        Number(progress.supplementary_term !== null) >= BUSINESS_THRESHOLDS.max_1688_supplementary_terms) {
      throw new TypeError('Use one supplementary search term on the image results.');
    }
    progress.supplementary_term = params.value.trim();
  } else if (tool === 'fill' && (current !== 'factory' || action.target_kind !== 'quantity' || !/^[1-9]\d*$/.test(params.value))) {
    throw new TypeError('Use the planned supplier quantity on a known factory offer.');
  }
  return bound({ ...params, includeSnapshot: false });
}

function currentScreenshot(observation) {
  const photo = observation?.screenshot;
  return observation?.page_id != null && Boolean(observation.observation_id) && photo?.page_id === observation.page_id &&
    photo.observation_id === observation.observation_id && typeof photo.path === 'string' &&
    hasValidRasterMagicBytes(photo.bytes, extname(photo.path));
}

export function inspect1688Challenge(observation) {
  if (is1688SecurityOrLoginUrl(observation?.url)) return 'CAPTCHA_PAUSED';
  const slider = observation?.slider;
  const visible = slider && typeof slider.display === 'string' && slider.display.length > 0 &&
    slider.display !== 'none' && slider.visibility === 'visible';
  return visible && Number.isFinite(slider.width) && slider.width >= BUSINESS_THRESHOLDS.min_1688_slider_width_px &&
    Number.isFinite(slider.height) && slider.height >= BUSINESS_THRESHOLDS.min_1688_slider_height_px &&
    currentScreenshot(observation) ? 'CAPTCHA_PAUSED' : null;
}

// The caller supplies the hash of a verified search receipt for a final empty result.
export function next1688SearchAction(savedProgress, observation) {
  const progress = searchProgress(savedProgress);
  if (observation?.target_correctly_framed === false) {
    if (progress.reframe_count < BUSINESS_THRESHOLDS.max_1688_search_reframes) return 'reframe_image';
    if (progress.supplementary_term === null) return 'supplement_keyword';
  }
  if (observation?.target_correctly_framed === true && Number.isSafeInteger(observation.public_mold_count)) {
    if (observation.public_mold_count > 0) return 'inspect_factories';
    if (observation.public_mold_count === 0 && observation.search_complete === true &&
        /^[a-f0-9]{64}$/.test(observation.receipt_sha256 ?? '')) return 'private_mold_reserved';
  }
  return 'pending_evidence';
}

export function prepare1688SettlementQuantities(skuLines, saleableSets = BUSINESS_THRESHOLDS.min_order_units) {
  const plan = computeOrderPlan({ sku_lines: skuLines, min_sets: saleableSets });
  let totalPieces = 0;
  const lines = plan.sku_lines.map((line, i) => {
    const source = skuLines[i];
    const units = source.units_per_order_pack ?? (source.covers_full_saleable_set ? null : 1);
    if (units !== null && (!Number.isSafeInteger(units) || units < 1)) throw new TypeError('A supplier pack requires a positive piece count.');
    const pieces = units === null ? null : units * line.ordered_qty;
    totalPieces = totalPieces === null || pieces === null ? null : totalPieces + pieces;
    if (totalPieces !== null && !Number.isSafeInteger(totalPieces)) throw new RangeError('Order quantity exceeds integer precision.');
    return { sku_id: line.sku_id, ordered_qty: line.ordered_qty, order_unit: source.order_unit ?? null, pieces };
  });
  return { sku_lines: lines, allocated_sets: plan.allocated_sets, total_pieces: totalPieces, total_goods_cny: plan.total_goods_cny };
}

function integerCnyCents(amount) {
  if (!Number.isFinite(amount)) return null;
  const rat = toBigRat(amount);
  return Math.round(roundBigRat(rat.n, rat.d, 2) * 100);
}

export function verify1688SettlementReadback(plan, observation) {
  const ui = observation?.ui_readback;
  const invalid = field => ({ ok: false, missing_or_mismatched: field });
  if (inspect1688Challenge(observation)) return invalid('CAPTCHA_PAUSED');
  if (!currentScreenshot(observation)) return invalid('screenshot');
  const field = invalid1688ReadbackField(ui);
  if (field) return invalid(field);
  if (ui.quantity_field_blurred !== true) return invalid('quantity_field_blurred');
  if (!Number.isFinite(ui.viewport_height_px) || ui.viewport_height_px < BUSINESS_THRESHOLDS.min_1688_viewport_height_px) return invalid('viewport_height_px');
  const destCandidate = (ui.destination_city != null || ui.destination_province != null)
    ? { destination_province: ui.destination_province, destination_city: ui.destination_city, redacted_destination: ui.redacted_destination }
    : ui.redacted_destination;
  if (!isShenzhenDestination(destCandidate)) return invalid('redacted_destination');
  if (!Number.isFinite(ui.regular_goods_cny_total) || ui.regular_goods_cny_total <= 0 ||
      (plan.total_goods_cny !== null && integerCnyCents(ui.regular_goods_cny_total) !== integerCnyCents(plan.total_goods_cny))) {
    return invalid('regular_goods_cny_total');
  }
  if (!Array.isArray(ui.applied_sku_quantities) || ui.applied_sku_quantities.length !== plan.sku_lines.length) {
    return invalid('applied_sku_quantities');
  }
  const actual = new Map(ui.applied_sku_quantities.map(line => [line?.sku_id, line?.ordered_qty]));
  if (actual.size !== plan.sku_lines.length || !plan.sku_lines.every(line => actual.get(line.sku_id) === line.ordered_qty)) {
    return invalid('applied_sku_quantities');
  }
  return { ok: true, screenshot_sha256: sha256Hex(observation.screenshot.bytes), applied_sets: plan.allocated_sets };
}
