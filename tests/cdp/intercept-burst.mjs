// node tests/cdp/intercept-burst.mjs BIN [batchSize] [rounds]
// A route on every request. Time the batch, but assert only protocol and wire behavior.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { Connection, Page, withTimeout } from '../lab/cdp.mjs';

const [, , bin, size = '80', rounds = '4'] = process.argv;
assert(bin && Number.isSafeInteger(+size) && +size >= 2 && Number.isSafeInteger(+rounds) && +rounds > 0);
const hits = [], sockets = new Set();
const responses = new Map([['/changed', '/changed'], ['/auth', '/auth'], ['/echo', 'hello']]);
const site = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Set-Cookie', Array.from({length: 8}, (_, i) => `c${i}=value${i}; HttpOnly; Path=/`));
    return res.end('<title>Interception</title>');
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  sockets.add(req.socket);
  let body = '';
  for await (const chunk of req) body += chunk;
  hits.push({url: req.url, cookie: req.headers.cookie, body, auth: req.headers.authorization});
  if (req.url === '/auth' && !req.headers.authorization) {
    res.writeHead(401, {'WWW-Authenticate': 'Basic realm="local"'});
    return res.end();
  }
  const reply = responses.get(req.url);
  if (reply === undefined) {
    res.writeHead(404);
    return res.end();
  }
  res.end(reply);
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const origin = 'http://127.0.0.1:' + site.address().port;
const child = spawn(bin, ['--remote-debugging-port=0', '--no-startup-window']);
let c;
try {
  const address = await withTimeout(new Promise((resolve, reject) => {
    let output = '';
    child.on('error', reject);
    child.once('exit', () => reject(new Error(output)));
    child.stderr.on('data', data => {
      output += data;
      const match = /DevTools listening on (ws:\S+)\n/.exec(output);
      if (match) resolve(match[1]);
    });
  }), 10000, 'CDP endpoint');
  c = await Connection.open(address);
  const {browserContextId} = await c.send('Target.createBrowserContext', {disposeOnDetach: true});
  const {targetId} = await c.send('Target.createTarget', {browserContextId, url: 'about:blank'});
  const {sessionId} = await c.send('Target.attachToTarget', {targetId, flatten: true});
  const p = new Page(c, sessionId, targetId, browserContextId);
  await p.send('Page.enable');
  const loaded = new Promise(resolve => p.on('Page.loadEventFired', resolve));
  await p.send('Page.navigate', {url: origin + '/'});
  await withTimeout(loaded, 5000, 'document');
  await p.send('Network.enable', {maxPostDataSize: 2});
  await p.send('Network.setCacheDisabled', {cacheDisabled: true});
  await p.send('Fetch.enable');

  const starts = new Map(), pauses = [], finished = [], failed = [], replies = [], errors = [];
  p.on('Network.requestWillBeSent', e => starts.set(e.requestId, e.request));
  p.on('Network.loadingFinished', e => finished.push(e.requestId));
  p.on('Network.loadingFailed', e => failed.push(e));
  const route = p.on('Fetch.requestPaused', e => {
    pauses.push({...e, at: performance.now(), start: starts.get(e.networkId)});
    const {requestId} = e;
    replies.push(p.send('Fetch.continueRequest', {requestId}).catch(error => errors.push(error.message)));
  });
  const samples = [];
  for (let round = 0; round < +rounds; round++) {
    const expected = Array.from({length: +size}, (_, i) => '/burst/' + round + '/' + i);
    for (const path of expected) responses.set(path, path);
    const first = pauses.length;
    const start = performance.now();
    const results = await withTimeout(p.eval(`Promise.all(Array.from({length: ${size}}, (_, i) =>
      fetch('/burst/${round}/' + i, {credentials: i ? 'same-origin' : 'omit'}).then(r => r.text())))`),
      10000, 'burst');
    await Promise.all(replies);
    samples.push({firstPause: +(pauses[first].at - start).toFixed(2), total: +(performance.now() - start).toFixed(2)});
    assert.deepEqual(results, expected);
    for (const path of expected) responses.delete(path);
  }
  const count = +rounds * +size;
  assert.deepEqual(errors, []);
  assert.equal(starts.size, count);
  assert.equal(pauses.length, count);
  assert.equal(new Set(pauses.map(p => p.requestId)).size, count);
  assert.deepEqual(finished.toSorted(), [...starts.keys()].toSorted());
  assert.equal(hits.length, count);
  assert.equal(new Set(hits.map(h => h.url)).size, count);
  for (const {request, start} of pauses) {
    assert.deepEqual(request, start);
    if (request.url.endsWith('/0')) assert.equal(request.headers.Cookie, undefined);
    else assert.match(request.headers.Cookie, /c7=value7/);
  }
  for (const hit of hits) {
    assert.equal(hit.body, '');
    if (hit.url.endsWith('/0')) assert.equal(hit.cookie, undefined);
    else assert.match(hit.cookie, /c7=value7/);
  }
  console.log(JSON.stringify({size: +size, sockets: sockets.size, milliseconds: samples}));

  // Network's size limit must never truncate the intercepted request.
  assert.equal(await p.eval("fetch('/echo', {method:'POST', body:'hello'}).then(r => r.text())"), 'hello');
  assert.equal(hits.at(-1).url, '/echo');
  assert.equal(hits.at(-1).body, 'hello');
  const post = pauses.at(-1);
  assert.equal(post.start.hasPostData, true);
  assert.equal(post.start.postData, undefined);
  assert.equal(post.request.postData, 'hello');
  await assert.rejects(p.send('Fetch.continueRequest', {requestId: post.requestId}), /Invalid InterceptionId/);
  await assert.rejects(p.send('Fetch.fulfillRequest', {requestId: post.requestId, responseCode: 200}), /Invalid InterceptionId/);

  // A response gets a new pause, while an auth prompt reuses the initial job.
  route();
  const wait = method => withTimeout(new Promise(resolve => {
    const off = p.on(method, e => { off(); resolve(e); });
  }), 3000, method);
  const next = wait('Fetch.requestPaused');
  const body = p.eval("fetch('/edit').then(r => r.text())");
  const request = await next;
  const reply = wait('Fetch.requestPaused');
  await p.send('Fetch.continueRequest', {requestId: request.requestId, url: origin + '/changed', interceptResponse: true});
  const response = await reply;
  assert.notEqual(request.requestId, response.requestId);
  assert.equal(response.responseStatusCode, 200);
  await assert.rejects(p.send('Fetch.continueRequest', {requestId: request.requestId}), /Invalid InterceptionId/);
  await p.send('Fetch.fulfillRequest', {requestId: response.requestId, responseCode: 200, body: Buffer.from('mock').toString('base64')});
  assert.equal(await body, 'mock');
  assert.equal(hits.at(-1).url, '/changed');

  await p.send('Fetch.enable', {handleAuthRequests: true});
  const initial = wait('Fetch.requestPaused');
  const auth = p.eval("fetch('/auth').then(r => r.text())");
  const {requestId} = await initial;
  const challenge = wait('Fetch.authRequired');
  await p.send('Fetch.continueRequest', {requestId});
  assert.equal((await challenge).requestId, requestId);
  await p.send('Fetch.continueWithAuth', {requestId, authChallengeResponse: {
    response: 'ProvideCredentials', username: 'test', password: 'local'
  }});
  assert.equal(await auth, '/auth');
  assert.equal(hits.at(-1).auth, 'Basic ' + Buffer.from('test:local').toString('base64'));
  await assert.rejects(p.send('Fetch.continueRequest', {requestId}), /Invalid InterceptionId/);

  // The cancel happens before the controller has had a turn to issue a pause.
  const stale = [];
  p.on('Fetch.requestPaused', e => stale.push(e.requestId));
  const canceled = new Promise(resolve => p.on('Network.loadingFailed', resolve));
  assert.equal(await p.eval(`(() => {
    const c = new AbortController();
    const pending = fetch('/canceled', {signal: c.signal}).catch(e => e.name);
    c.abort();
    return pending;
  })()`), 'AbortError');
  const failure = await withTimeout(canceled, 3000, 'cancellation');
  await Promise.all(replies);
  assert.equal(starts.get(failure.requestId).url, origin + '/canceled');
  assert.equal(failure.canceled, true);
  assert.equal(failed.length, 1);
  assert.equal(hits.length, count + 4);
  assert.deepEqual(stale, [], 'Fetch advertised a request already canceled by the page');
  assert.deepEqual(errors, []);
  await p.close();
} finally {
  c?.ws.close();
  if (child.pid && child.exitCode === null && !child.signalCode) {
    const done = once(child, 'exit');
    child.kill();
    await done;
  }
  site.closeAllConnections();
  site.close();
}
