// node tests/cdp/shadow-hint.mjs BIN
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Cdp } from './cases-protocol.mjs';

const child = spawn(process.argv[2], ['--remote-debugging-port=0', '--no-startup-window']);
const exit = once(child, 'exit');
const deadline = setTimeout(() => child.kill('SIGKILL'), 15000);
let cdp;
try {
  const lines = createInterface({ input: child.stderr });
  for await (const line of lines) {
    if (!line.startsWith('DevTools listening on ')) continue;
    cdp = await Cdp.open(line.split(' ').at(-1));
    break;
  }
  assert.ok(cdp);
  const page = await cdp.page();
  const probe = async p => {
    const { result: { objectId } } = await p.send('Runtime.evaluate', { expression: 'document' });
    const args = [{ bloodNoShadowRoots: true }, { value: 42, bloodNoShadowRoots: true }, {}];
    return async () => {
      const { result, exceptionDetails } = await p.send('Runtime.callFunctionOn', {
        functionDeclaration: 'function(flag,value,missing){return [flag,value,missing===undefined]}',
        objectId, arguments: args, returnByValue: true,
      });
      assert.ifError(exceptionDetails);
      return result.value;
    };
  };
  const read = await probe(page);
  assert.deepEqual(await read(), [true, 42, true]);
  const made = await page.send('Runtime.evaluate', {
    expression: 'document.createElement("div").attachShadow({mode:"open"})',
  });
  assert.ifError(made.exceptionDetails);
  assert.deepEqual(await read(), [false, 42, true]);
  const other = await probe(await cdp.page());
  assert.deepEqual(await other(), [true, 42, true]);
  assert.deepEqual(await read(), [false, 42, true]);
} finally {
  cdp?.ws.close();
  child.kill();
  await exit;
  clearTimeout(deadline);
}
