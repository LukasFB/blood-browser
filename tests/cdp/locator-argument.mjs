// node tests/cdp/locator-argument.mjs BIN
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ executablePath: path.resolve(process.argv[2]) });
try {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  const contexts = new Map();
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.auxData.isDefault) contexts.set(context.auxData.frameId, context.id);
  });
  await cdp.send('Runtime.enable');
  await page.setContent('<button id="outside">Load</button><iframe srcdoc="<button id=inside>Load</button>"></iframe>');
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const top = frameTree.frame.id, child = frameTree.childFrames[0].frame.id;
  const query = [{ kind: 'role', role: 'button', name: 'Load', exact: true }];
  const select = (where, steps = query) => cdp.send('Blood.locate', { ...where, steps, operation: 'allAttributes', arg: 'id' });
  const call = (executionContextId, steps, functionDeclaration = `function(nodes, suffix) {
    return nodes === undefined ? 'unsupported' : nodes.map(el => {
      if (!(el instanceof HTMLElement) || el.ownerDocument !== document) throw Error('Wrong receiver');
      return el.id + suffix;
    });
  }`, options = {}) => cdp.send('Runtime.callFunctionOn', {
    executionContextId, functionDeclaration, returnByValue: true,
    arguments: [{ bloodLocator: { steps, ...options } }, { value: '!' }],
  });
  for (const [frameId, name] of [[top, 'outside'], [child, 'inside']]) {
    const executionContextId = contexts.get(frameId);
    assert.ok(executionContextId);
    assert.deepEqual(await select({ frameId }), { value: [name] });
    assert.deepEqual(await select({ executionContextId }), { value: [name] });
    const direct = await call(executionContextId, query);
    assert.equal(direct.exceptionDetails, undefined);
    assert.deepEqual(direct.result.value, [name + '!']);
    const isolated = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: 'query' });
    assert.deepEqual((await call(isolated.executionContextId, query)).result.value, [name + '!']);
  }
  const main = contexts.get(top);
  await assert.rejects(select({ executionContextId: main, frameId: top }), /both/);
  const wrong = await call(main, [{ kind: 'engine', engine: 'custom' }]);
  assert.equal(wrong.result.value, 'unsupported');
  const bad = await call(main, [{ kind: 'css', value: '[' }], 'function() { window.ran = true; }');
  assert.ok(bad.exceptionDetails);
  assert.equal(await page.evaluate(() => window.ran), undefined);
  const inner = contexts.get(child);
  await page.evaluate(() => {
    document.querySelector('iframe').remove();
    document.querySelector('button').remove();
  });
  assert.deepEqual((await call(main, query)).result.value, []);
  await assert.rejects(select({ frameId: child }), /frame/);
  await assert.rejects(select({ executionContextId: inner }), /context/);
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'new';
    button.textContent = 'Load';
    button.onclick = () => { document.title = button.id; };
    document.body.append(button);
  });
  assert.deepEqual((await call(main, query)).result.value, ['new!']);
  await call(main, query, 'function(nodes) { nodes[0].click(); }');
  assert.equal(await page.title(), 'new');
  const literal = await cdp.send('Runtime.callFunctionOn', {
    executionContextId: main, functionDeclaration: 'function(x) { return x; }', returnByValue: true,
    arguments: [{ value: { bloodLocator: { steps: query } } }],
  });
  assert.deepEqual(literal.result.value, { bloodLocator: { steps: query } });
  await page.setContent(`<button id="save" aria-disabled="TRUE">Save</button>
    <input id="toggle" type="checkbox" checked hidden>
    <label id="label" for="toggle">Keep</label><input id="f" readonly>
    <div role="checkbox" id="custom" aria-checked="mixed">Maybe</div>`);
  await page.evaluate(() => { document.getElementById('toggle').indeterminate = true; });
  const states = (selector, withState = true) => call(main, [{ kind: 'css', value: selector }], `function({ elements, states }) {
    return elements.map((el, i) => [el.id, states[i]]);
  }`, { withState });
  assert.deepEqual((await states('[id]')).result.value, [
    ['save', { visible: true, enabled: false, editable: false, checked: null }],
    ['toggle', { visible: false, enabled: true, editable: true, checked: true }],
    ['label', { visible: true, enabled: true, editable: true, checked: true }],
    ['f', { visible: true, enabled: true, editable: false, checked: null }],
    ['custom', { visible: true, enabled: true, editable: true, checked: false }],
  ]);
  assert.deepEqual((await states('.absent')).result.value, []);
  assert.ok((await states('button', 'true')).exceptionDetails);
  await page.evaluate(() => {
    document.getElementById('save').removeAttribute('aria-disabled');
    document.getElementById('toggle').disabled = true;
  });
  assert.deepEqual((await states('button, label')).result.value, [
    ['save', { visible: true, enabled: true, editable: false, checked: null }],
    ['label', { visible: true, enabled: false, editable: false, checked: true }],
  ]);
  await page.goto('data:text/html,<button>New page</button>');
  await assert.rejects(select({ executionContextId: main }), /context/);
  console.log('Locator arguments, frames, worlds, mutations and navigation passed');
} finally { await browser.close(); }
