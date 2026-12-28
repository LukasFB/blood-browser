// node tests/cdp/locator-bench.mjs BIN [rows=500] [rounds=60] [REFERENCE_BIN]
// Compare stock Playwright, JS callbacks with native elements, and direct
// reads. Setup, navigation, locator construction and action waits are excluded.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { reference } from './locator-cases.mjs';

const executablePath = path.resolve(process.argv[2]);
const rows = Number(process.argv[3] || 500);
const rounds = Number(process.argv[4] || 60);
assert.ok(Number.isInteger(rows) && rows > 0 && Number.isInteger(rounds) && rounds >= 5);
const warmup = Math.max(5, Math.ceil(rounds / 10));
const html = '<!doctype html><main>' + Array.from({ length: rows }, (_, i) =>
  `<article><label for="i${i}">Item ${i}</label><input id="i${i}"><button data-testid="b${i}">Buy ${i}</button></article>`).join('') + '</main>';
const last = rows - 1;
const role = { kind: 'role', role: 'button', name: 'Buy ' + last, exact: true };
const cases = {
  id: [{ kind: 'css', value: '#i' + last }],
  testId: [{ kind: 'attr', attribute: 'data-testid', value: 'b' + last, exact: true }],
  role: [role],
  roleRegex: [{ ...role, name: { regex: '^buy ' + last + '$', flags: 'i' } }],
  text: [{ kind: 'text', value: 'Buy ' + last, exact: true }],
  label: [{ kind: 'label', value: 'Item ' + last, exact: true }],
  has: [{ kind: 'css', value: 'article' }, { kind: 'filter', has: [role] }],
  roleText: [role],
};

const launch = () => {
  const b = spawn(executablePath, ['--remote-debugging-pipe', '--selector-pipe'], {
    stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'],
  });
  const reply = new Map(), exit = once(b, 'exit');
  let text = '', serial = 0;
  b.stdio[4].setEncoding('utf8').on('data', chunk => {
    text += chunk;
    let end;
    while ((end = text.indexOf('\0')) >= 0) {
      const row = text.slice(0, end);
      text = text.slice(end + 1);
      const short = row[0] === '\x1e';
      const split = short ? row.indexOf(' ', 3) : -1;
      const obj = JSON.parse(row.slice(split + 1));
      const id = short ? Number(row.slice(3, split)) : obj.id;
      if (!id) continue;
      const pending = reply.get(id);
      reply.delete(id);
      if (obj.error) pending.reject(new Error(obj.error.message));
      else pending.resolve(short ? obj : obj.result);
    }
  });
  b.stdio[4].once('end', () => {
    for (const p of reply.values()) p.reject(new Error('Browser exited'));
  });
  const send = (method, params, sessionId) => {
    const id = ++serial;
    const pending = Promise.withResolvers();
    reply.set(id, pending);
    b.stdio[3].write((method ? JSON.stringify({ id, method, params, sessionId })
      : '\x1e1 ' + id + ' ' + sessionId + ' ' + JSON.stringify(params)) + '\0');
    return pending.promise;
  };
  return { send, async close() { b.stdio[3].end(); await exit; } };
};

function summary(samples) {
  samples.sort((a, b) => a - b);
  const at = p => Number(samples[Math.ceil(samples.length * p) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

const client = launch();
let browser, other;
try {
  const { send } = client;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  const setup = await cdp('Runtime.evaluate', {
    expression: 'document.open();document.write(' + JSON.stringify(html) + ');document.close();',
  });
  assert.equal(setup.exceptionDetails, undefined);
  const { frameTree } = await cdp('Page.getFrameTree');
  const { executionContextId } = await cdp('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'bench' });
  browser = await chromium.launch({ executablePath });
  if (process.argv[5]) other = await chromium.launch({ executablePath: path.resolve(process.argv[5]) });
  const width = 32;
  const report = { rows, rounds, warmup, unit: 'ms', browser: browser.version(), reference: other?.version(),
    results: {}, batches: { width, rounds: 20, unit: 'ms per batch', results: {} } };
  for (const [name, steps] of Object.entries(cases)) {
    // Keep an earlier Playwright workload's retained JS objects out of
    // the next case's page budget. Navigation stays outside the timer.
    const page = await browser.newPage();
    const baseline = await other?.newPage();
    await page.setContent(html);
    await baseline?.setContent(html);
    const operation = name === 'roleText' ? 'textContent' : 'count';
    const expected = operation === 'count' ? 1 : 'Buy ' + last;
    const query = { executionContextId, steps, operation };
    const pw = reference(page, steps);
    const callback = {
      functionDeclaration: operation === 'count' ? 'nodes => nodes.length' : 'nodes => nodes[0].textContent',
      executionContextId, arguments: [{ bloodLocator: { steps } }], returnByValue: true,
    };
    const paths = {
      playwright: () => pw[operation](),
      argument: async () => (await cdp('Runtime.callFunctionOn', callback)).result.value,
      cdp: async () => (await cdp('Blood.locate', query)).value,
      pipe: async () => (await send(null, query, sessionId)).value,
    };
    if (baseline) {
      const ref = reference(baseline, steps);
      paths.reference = () => ref[operation]();
    }
    const names = Object.keys(paths);
    const times = Object.fromEntries(names.map(k => [k, []]));
    for (let i = 0; i < warmup + rounds; i++) {
      for (let j = 0; j < names.length; j++) {
        const k = names[(i + j) % names.length];
        const start = performance.now();
        let value;
        try { value = await paths[k](); }
        catch (error) { throw new Error(k + ' ' + name + ' round ' + i, { cause: error }); }
        const elapsed = performance.now() - start;
        assert.equal(value, expected, k + ' ' + name);
        if (i >= warmup) times[k].push(elapsed);
      }
    }
    report.results[name] = Object.fromEntries(names.map(k => [k, summary(times[k])]));
    // Measure throughput separately. Compare the same set of requests on
    // the same document, alternating which transport goes first.
    if (name === 'id' || name === 'role') {
      const batches = { cdp: [], pipe: [] };
      for (let i = 0; i < report.batches.rounds + 2; i++) {
        for (const k of i % 2 ? ['cdp', 'pipe'] : ['pipe', 'cdp']) {
          const start = performance.now();
          const values = await Promise.all(Array.from({ length: width }, paths[k]));
          const elapsed = performance.now() - start;
          for (const value of values) assert.equal(value, expected, k + ' ' + name);
          if (i >= 2) batches[k].push(elapsed);
        }
      }
      report.batches.results[name] = { cdp: summary(batches.cdp), pipe: summary(batches.pipe) };
    }
    await Promise.all([page.close(), baseline?.close()]);
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await Promise.all([browser?.close(), other?.close(), client.close()]);
}
