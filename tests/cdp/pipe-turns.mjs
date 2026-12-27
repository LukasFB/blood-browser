// node tests/cdp/pipe-turns.mjs BIN
// One pipe write should not postpone a due timer or animation frame until
// the last evaluation. Test progress by command order, not a latency limit.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

const child = spawn(process.argv[2], ['--remote-debugging-pipe', '--no-startup-window'],
  {stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe']});
const exited = once(child, 'exit');
const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
const input = child.stdio[3];
async function* messages() {
  let partial = '';
  for await (const chunk of child.stdio[4].setEncoding('utf8')) {
    const parts = (partial + chunk).split('\0');
    partial = parts.pop();
    for (const text of parts) yield JSON.parse(text);
  }
  assert.fail('Unexpected end of CDP pipe');
}
const replies = messages();
const command = (id, method, params, sessionId) => JSON.stringify({id, method, params, sessionId}) + '\0';
async function reply() {
  for (;;) {
    const {value: message} = await replies.next();
    if (message.id === undefined) continue;
    assert.ifError(message.error);
    assert.ifError(message.result.exceptionDetails);
    return message;
  }
}

try {
  // A delimiter followed by a partial command, then its tail and a burst.
  const create = command(2, 'Target.createTarget', {url:'about:blank'});
  input.write(command(1, 'Browser.getVersion', {}) + create.slice(0, 15));
  assert.equal((await reply()).id, 1);
  input.write(create.slice(15));
  const {targetId} = (await reply()).result;
  input.write(command(3, 'Target.attachToTarget', {targetId, flatten:true}));
  const {sessionId} = (await reply()).result;
  const evaluate = (id, expression) => command(id, 'Runtime.evaluate',
    {expression, awaitPromise:true, returnByValue:true}, sessionId);
  input.write(evaluate(4, `window.count = 0;
    window.step = () => {
      const start = performance.now();
      while (performance.now() - start < 1) {}
      return ++count;
    }; true`));
  assert.equal((await reply()).id, 4);

  const n = 36;
  const steps = Array.from({length:n}, (_, i) => evaluate(i + 7, 'step()'));
  input.write(evaluate(5, 'new Promise(r => setTimeout(() => r(count), 3))') +
    evaluate(6, 'new Promise(r => requestAnimationFrame(() => r(count)))') + steps.join(''));
  const progress = new Map();
  let completed = 0;
  for (let i = 0; i < n + 2; i++) {
    const m = await reply();
    assert.equal(m.sessionId, sessionId);
    const value = m.result.result.value;
    if (m.id === 5 || m.id === 6) {
      assert.equal(value, completed);
      progress.set(m.id, value);
    } else {
      assert.equal(m.id, 7 + completed);
      assert.equal(value, ++completed);
    }
  }
  assert.equal(completed, n);
  console.log('Commands completed at timer and frame delivery', progress.get(5), progress.get(6), 'of', n);
  assert.ok(progress.get(5) < n, 'timer starved during the command burst');
  assert.ok(progress.get(6) < n, 'animation frame starved during the command burst');
} finally {
  input.end();
  await exited;
  clearTimeout(timeout);
}
