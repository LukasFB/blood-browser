// node tests/cdp/selector-pipe.mjs BIN
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Cdp } from './cases-protocol.mjs';
import { cases } from './locator-cases.mjs';
import { cases as aria } from './locator-aria.mjs';
import { cases as texts } from './locator-text.mjs';

const RS = '\x1e';
const count = (name = 'Buy') => ({ steps: [{ kind: 'role', role: 'button', name, exact: true }], operation: 'count' });
const native = (id, sid, request = count()) => RS + '1 ' + id + ' ' + sid + ' ' + JSON.stringify(request) + '\0';
const command = (id, method, params = {}, sessionId) => JSON.stringify({ id, method, params, sessionId }) + '\0';

async function* records(stream) {
  let text = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    text += chunk;
    let end;
    while ((end = text.indexOf('\0')) >= 0) {
      const raw = text.slice(0, end);
      text = text.slice(end + 1);
      if (!raw.startsWith(RS)) { yield JSON.parse(raw); continue; }
      const m = /^\x1e1 (\d+) (.+)$/s.exec(raw);
      assert.ok(m, raw);
      yield { selector: Number(m[1]), body: JSON.parse(m[2]) };
    }
  }
  assert.equal(text, '');
}

async function launch(flags, run) {
  const b = spawn(process.argv[2], flags, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const write = data => b.stdio[3].write(data);
  const input = records(b.stdio[4]);
  let log = '', serial = 0, timer;
  b.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const read = async () => {
    const { done, value } = await input.next();
    assert.ok(!done, 'Unexpected pipe EOF\n' + log);
    return value;
  };
  const events = [];
  const reply = async () => {
    for (;;) {
      const m = await read();
      if (!m.method) return m;
      events.push(m);
    }
  };
  const cdp = async (method, params, session) => {
    const id = ++serial;
    write(command(id, method, params, session));
    const m = await reply();
    assert.equal(m.id, id, JSON.stringify(m));
    assert.ok(!m.error, JSON.stringify(m));
    return m.result;
  };
  const result = async id => {
    const m = await reply();
    assert.equal(m.selector, id, JSON.stringify(m));
    return m.body;
  };
  const locate = async (id, session, request) => {
    write(native(id, session, request));
    return result(id);
  };
  try {
    await Promise.race([
      run({ write, read, reply, cdp, result, locate, events, log: () => log }),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error('Pipe timeout\n' + log)), 15_000); }),
    ]);
  } finally {
    clearTimeout(timer);
    if (b.exitCode === null && !b.signalCode) {
      const done = once(b, 'exit');
      b.stdio[3].end();
      const stop = setTimeout(() => b.kill('SIGKILL'), 2000);
      await done;
      clearTimeout(stop);
    }
  }
}

// The flag is opt-in. The ordinary pipe still sees a non-JSON CDP message.
await launch(['--remote-debugging-pipe'], async ({ cdp, write, reply }) => {
  assert.equal((await cdp('Browser.getVersion')).selectorPipe, undefined);
  write(native(1, '.'));
  assert.equal((await reply()).error.code, -32700);
});

// A client without CDP can query the launch URL without racing the startup blank.
const { promise: loaded, resolve: finish } = Promise.withResolvers();
const site = createServer(async (_, res) => {
  await loaded;
  res.setHeader('content-type', 'text/html');
  res.end('<button>Buy</button>');
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
try {
  await launch(['--selector-pipe', 'http://127.0.0.1:' + site.address().port], async ({ locate, cdp, write, reply }) => {
    assert.equal((await locate(1, '.')).error.code, -32002);
    finish();
    for (let id = 2; ; id++) {
      const result = await locate(id, '.');
      if (result.error?.code !== -32002) { assert.deepEqual(result, { value: 1 }); break; }
      await delay(5);
    }
    write(command(10, 'Runtime.evaluate', { expression: '1' }, '.'));
    assert.equal((await reply()).error.code, -32001);
    const [page] = (await cdp('Target.getTargets')).targetInfos;
    await cdp('Target.closeTarget', { targetId: page.targetId });
    await cdp('Target.createTarget', { url: 'about:blank' });
    assert.equal((await locate(1, '.')).error.code, -32001);
  });
} finally {
  finish();
  site.close();
}

// locators.mjs checks Blood.locate against Playwright. Check both other
// entry points on those same fixtures, including ordering in shadow trees.
await launch(['--remote-debugging-pipe', '--selector-pipe'], async ({ cdp, locate }) => {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp(method, params, sessionId);
  let previous, executionContextId, id = 0;
  for (const { html, label, steps } of [...aria, ...texts, ...cases]) {
    if (previous !== html) {
      const expression = 'document.open();document.write(' + JSON.stringify(html) + ');document.close();';
      assert.equal((await send('Runtime.evaluate', { expression })).exceptionDetails, undefined, label);
      const { frameTree } = await send('Page.getFrameTree');
      ({ executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'query' }));
      previous = html;
    }
    const request = { executionContextId, steps, operation: 'allAttributes', arg: 'id' };
    const expected = await send('Blood.locate', request);
    assert.ok(Array.isArray(expected.value), label);
    assert.deepEqual(await locate(++id, sessionId, request), expected, label);
    const reply = await send('Runtime.callFunctionOn', {
      executionContextId, returnByValue: true, arguments: [{ bloodLocator: { steps } }],
      functionDeclaration: 'nodes => nodes.map(n => n.getAttribute("id"))',
    });
    assert.equal(reply.exceptionDetails, undefined, label);
    assert.deepEqual(reply.result.value, expected.value, label);
  }
});

const flags = ['--remote-debugging-pipe', '--selector-pipe', '--no-startup-window', '--remote-debugging-port=0',
  '--site-per-process', '--enable-features=IsolateSandboxedIframes'];
await launch(flags, async ({ write, read, reply, cdp, result, locate, events, log }) => {
  const version = await cdp('Browser.getVersion');
  assert.equal(version.selectorPipe, 1);
  assert.equal((await locate(1, '.')).error.code, -32001);
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const attach = async () => (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const sid = await attach();
  const other = await attach();
  const browser = await cdp('Target.attachToBrowserTarget');
  assert.equal((await locate(1, browser.sessionId)).error.code, -32001);
  await cdp('Runtime.enable', {}, sid);
  await cdp('Runtime.evaluate', { expression: "document.body.innerHTML='<button>Buy</button>'" }, sid);
  assert.deepEqual(await locate(2, sid), { value: 1 });
  assert.deepEqual(await locate(3, sid), await cdp('Blood.locate', count(), sid));

  // A WS client on the same browser may open a session on the same page.
  // Its session is still not an address on the pipe, or vice versa.
  const ws = await Cdp.open(/DevTools listening on (ws:\S+)/.exec(log())[1]);
  try {
    assert.equal((await ws.send('Browser.getVersion')).selectorPipe, undefined);
    const foreign = await ws.send('Target.attachToTarget', { targetId, flatten: true });
    assert.equal((await locate(4, foreign.sessionId)).error.code, -32001);
    ws.raw(native(5, sid).slice(0, -1));
    await ws.send('Browser.getVersion');
    assert.ok(ws.events.some(m => m.error?.code === -32700));
  } finally {
    ws.ws.terminate();
  }

  // The channels share page order, but not request IDs or JSON envelopes.
  const change = { expression: "document.querySelector('button').textContent='Käufer';console.log('changed')" };
  events.length = 0;
  write(native(90, sid) + command(90, 'Runtime.evaluate', change, sid) + native(91, sid));
  assert.deepEqual(await result(90), { value: 1 });
  assert.equal(events.some(e => e.method === 'Runtime.consoleAPICalled'), false);
  assert.equal((await reply()).id, 90);
  assert.ok(events.some(e => e.method === 'Runtime.consoleAPICalled'));
  assert.deepEqual(await result(91), { value: 0 });
  const split = Buffer.from(native(Number.MAX_SAFE_INTEGER, sid, count('Käufer')));
  const at = split.indexOf('ä') + 1;
  write(split.subarray(0, at));
  await delay(5);
  write(split.subarray(at));
  assert.deepEqual(await result(Number.MAX_SAFE_INTEGER), { value: 1 });

  // Targeted frames use their own document. A frame ID cannot cross the
  // target boundary, and a removed frame's session cannot fall back to top.
  await cdp('Page.enable', {}, sid);
  await cdp('Runtime.evaluate', {
    expression: `document.body.innerHTML='<button>Käufer</button><iframe sandbox srcdoc="<button>Inner</button>"></iframe>'`,
  }, sid);
  let frame;
  for (let i = 0; i < 100 && !frame; i++) {
    frame = (await cdp('Target.getTargets')).targetInfos.find(t => t.type === 'iframe');
    if (!frame) await delay(5);
  }
  assert.ok(frame);
  const { sessionId: child } = await cdp('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
  assert.deepEqual(await locate(1, child, count('Inner')), { value: 1 });
  assert.deepEqual(await locate(2, sid, count('Inner')), { value: 0 });
  assert.equal((await locate(3, child, { ...count('Käufer'), frameId: targetId })).error.code, -32000);
  assert.equal((await locate(4, sid, { ...count('Inner'), frameId: frame.targetId })).error.code, -32000);
  await cdp('Runtime.evaluate', { expression: "document.querySelector('iframe').remove()" }, sid);
  assert.equal((await locate(5, child)).error.code, -32001);

  for (const [bad, id, code] of [
    ['', 0, -32600], ['1 0', 0, -32600], ['1 -2', 0, -32600], ['1 9007199254740992', 0, -32600],
    ['2 3 ' + sid + ' {}', 3, -32602], ['1 4', 4, -32602], ['1 5 ' + sid + ' {', 5, -32700],
    ['1 6 ' + sid + ' []', 6, -32602], ['1 7 ' + sid + ' ', 7, -32602],
  ]) {
    write(RS + bad + '\0');
    assert.equal((await result(id)).error.code, code);
  }
  write(Buffer.concat([Buffer.from(RS + '1 8 ' + sid + ' {"bad":"'), Buffer.of(0xff), Buffer.from('"}\0')]));
  assert.equal((await result(8)).error.code, -32700);
  const spoof = await locate(8, sid, { method: 'Page.crash', id: 1, params: {} });
  assert.ok(spoof.error || spoof.unsupported);
  write(RS + '1 8 ' + sid + ' ' + 'x'.repeat(1_400_000) + '\0' + native(9, sid));
  assert.equal((await result(8)).error.code, -32602);
  assert.deepEqual(await result(9), { value: 0 });
  write(Array.from({ length: 256 }, (_, i) => native(1000 + i, sid)).join(''));
  for (let i = 0; i < 256; i++) assert.deepEqual(await result(1000 + i), { value: 0 });

  // Hold a page in a modal dialog to make detach and close deterministic.
  const hold = async (session, id) => {
    await cdp('Page.enable', {}, session);
    write(command(id, 'Runtime.evaluate', { expression: "alert('wait')" }, session));
    for (;;) {
      const event = await read();
      assert.ok(event.method, JSON.stringify(event));
      if (event.method === 'Page.javascriptDialogOpening' && event.sessionId === session) return;
    }
  };
  await hold(other, 19);
  write(native(20, sid) + native(20, sid) + command(21, 'Target.detachFromTarget', { sessionId: sid }));
  assert.equal((await result(0)).error.code, -32600);
  assert.equal((await result(20)).error.code, -32000);
  assert.equal((await reply()).id, 21);
  assert.equal((await locate(20, sid)).error.code, -32001);
  // A late reply must not resolve the reused ID on the remaining session.
  write(native(20, other, count('Käufer')) + command(25, 'Page.handleJavaScriptDialog', { accept: true }, other));
  const released = [await reply(), await reply(), await reply()];
  assert.deepEqual(released.find(m => m.selector === 20).body, { value: 1 });
  assert.deepEqual(released.flatMap(m => m.id ? [m.id] : []).sort(), [19, 25]);

  const temp = await cdp('Target.createTarget', { url: 'about:blank' });
  const closing = await cdp('Target.attachToTarget', { targetId: temp.targetId, flatten: true });
  await hold(closing.sessionId, 26);
  assert.deepEqual(await locate(27, other, count('Käufer')), { value: 1 });
  // The pending-call cap applies while this page cannot run any queries.
  const pending = new Set(Array.from({ length: 4096 }, (_, i) => 100 + i));
  write([...pending, 27].map(id => native(id, closing.sessionId, {})).join(''));
  assert.equal((await result(27)).error.code, -32000);
  write(command(28, 'Target.closeTarget', { targetId: temp.targetId }));
  assert.equal((await reply()).id, 28);
  while (pending.size) {
    const m = await reply();
    assert.ok(pending.delete(m.selector), JSON.stringify(m));
    assert.equal(m.body.error.code, -32000);
  }
  assert.equal((await locate(27, closing.sessionId)).error.code, -32001);

  write(command(22, 'Page.crash', {}, other) + native(23, other));
  const failures = [await reply(), await reply()];
  assert.equal(failures.find(m => m.selector === 23).body.error.code, -32000);
  assert.equal(failures.find(m => m.id === 22).error.code, -32000);
  assert.equal((await locate(24, other)).error.code, -32000);
  assert.equal((await cdp('Browser.getVersion')).selectorPipe, 1);
});
console.log('selector pipe: standalone, multiplexing, framing, isolation, detach and crash passed');
