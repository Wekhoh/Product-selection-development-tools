import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBrowserBinding, consumePage, inspectHome, inspectOffer } from './browser.mjs';

const binding = { tabId: 't5', targetId: 'target', offer: '1234' };
const page = { ...binding, active: true, url: 'https://detail.1688.com/offer/1234.html' };

function browser({ tabs = [page], loaded = true, snapshot = '- link "退出登录"', switched } = {}) {
  let reads = 0;
  return async (name) => {
    if (name === 'tab_list') return { tabs: ++reads === 3 && switched ? [switched] : tabs };
    if (name === 'eval') return { result: loaded };
    if (name === 'snapshot') return { snapshot };
    assert.fail('unexpected operation ' + name);
  };
}

test('an attached daily session requires separate live permission for the exact task page', () => {
  const targetId = 'A'.repeat(32);
  let allowed = true;
  const daily = { batch: 'new', daemonPid: 12, chromePid: 19, port: 1234,
    check: (page) => allowed && page.tabId === 't5' && page.targetId === targetId && page.offer === binding.offer };
  const registered = { ...binding, targetId, session: 'named', namespace: 'local', daily };
  checkBrowserBinding(registered);
  for (const change of [{ session: 'default' }, { verifiedWindow: {} }, { tabId: 't6' }, { offer: '44' },
    { targetId: 'F'.repeat(32) }, { daily: { ...daily, port: 65536 } }, { daily: undefined }])
    assert.throws(() => checkBrowserBinding({ ...registered, ...change }));
  assert.throws(() => checkBrowserBinding(JSON.parse(JSON.stringify(registered))));
  allowed = false;
  assert.throws(() => checkBrowserBinding(registered));
});

test('a current, visible signed-in supplier tab is required and serialized evidence conveys no authority', async () => {
  assert.throws(() => checkBrowserBinding({ session: 'default' }), /独立/);
  const state = await inspectOffer(browser(), binding);
  assert.deepEqual(state, { ...binding, loggedIn: true });
  assert.throws(() => consumePage(state, 'case/1'), /专用/);
  await assert.rejects(inspectOffer(browser({ tabs: [{ ...page, targetId: 'other' }] }), binding), /当前页/);
  await assert.rejects(inspectOffer(browser({ loaded: false }), binding), /验证/);
  await assert.rejects(inspectOffer(browser({ loaded: '#nocaptcha' }), binding), { code: 'CAPTCHA_PAUSED' });
  await assert.rejects(inspectOffer(browser({ snapshot: '请完成验证' }), binding), { code: 'CAPTCHA_PAUSED' });
  await assert.rejects(inspectOffer(browser({ snapshot: '- button "登录"' }), binding), {
    code: 'LOGIN_EXPIRED_PAUSED',
  });
  await assert.rejects(inspectOffer(browser({ switched: { ...page, url: page.url + '?changed' } }), binding), /不同/);
  await assert.rejects(inspectOffer(browser(), { ...binding, offer: '9999' }), /当前页/);
});

test('recovery only reads the same signed-in homepage and rejects a remaining slider', async () => {
  const home = { ...page, url: 'https://www.1688.com/' };
  const inspect = (options) => inspectHome(browser({ tabs: [home], ...options }), binding);
  const checked = await inspect();
  assert.equal(checked.home, true);
  assert.throws(() => consumePage(checked, 'sample/2'), /专用/);
  await assert.rejects(inspect({ snapshot: '- button "登录"' }), /登录/);
  await assert.rejects(inspect({ snapshot: 'Please slide to verify\n退出登录' }), /验证/);
  await assert.rejects(inspect({ loaded: false }), /验证/);
  await assert.rejects(inspect({ switched: { ...home, targetId: 'other' } }), /原专用/);
  await assert.rejects(inspect({ tabs: [page] }), /原专用/);
});

test('a detail avatar must reveal an actual account control and the menu must close', async () => {
  const normal = browser();
  let hover = false;
  const read = async (name) => {
    if (name === 'hover') hover = true;
    else if (name === 'mouse_move') hover = false;
    else if (name === 'snapshot' && !hover) return { snapshot: '- generic "简体中文"' };
    else return normal(name);
  };
  assert.equal((await inspectOffer(read, binding)).loggedIn, true);
  assert.equal(hover, false);
  await assert.rejects(
    inspectOffer((name) => (name === 'snapshot' ? { snapshot: '简体中文' } : read(name)), binding),
    /缺已登录控件/
  );
  assert.equal(hover, false);
});
