# Selector pipe

Have a launcher start `blood-browser --selector-pipe URL` to query a page
locally. The launcher must supply both descriptors when starting the
process. The browser reads file descriptor 3 and writes file
descriptor 4. Closing the input shuts the browser down. No listener opens
unless you also request a port. Use the pipe only with a trusted launcher
because it also accepts [DevTools commands](CDP.md).

The selector channel is opt-in. You can combine `--selector-pipe` with
`--remote-debugging-pipe` on the same pair of descriptors. On that connection
`Browser.getVersion` reports `"selectorPipe":1`. WebSockets and ordinary
DevTools pipes do not advertise or accept the channel.

The page uses the same [locator steps, operations and result envelopes](LOCATORS.md)
as `Blood.locate`. Clients can switch transports without changing a query.

## One page without a CDP client

Save this example as `count.mjs`, then run
`node count.mjs PATH_TO_BROWSER URL`. It keeps one request in flight, so
each complete reply can safely reuse ID 1. See
`blood-browser --selector-pipe --help` for the launch options.

```js
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const browser = spawn(process.argv[2], ['--selector-pipe', process.argv[3]], {
  stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'], timeout: 10_000,
});
const prefix = '\x1e1 1 ';
const query = { steps: [{ kind: 'role', role: 'button', name: 'Buy', exact: true }], operation: 'count' };
const send = () => browser.stdio[3].write(prefix + '. ' + JSON.stringify(query) + '\0');
async function count() {
  send();
  let record = '';
  for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
    record += chunk;
    if (!record.endsWith('\0')) continue;
    if (!record.startsWith(prefix)) throw new Error('Unexpected reply');
    const result = JSON.parse(record.slice(prefix.length, -1));
    if (result.error?.code !== -32002) return result;
    record = '';
    await delay(10);
    send();
  }
  throw new Error('Selector pipe closed');
}
try { console.log(await count()); }
finally { browser.stdio[3].end(); }
```

## Frames

Each request and reply is one NUL-terminated UTF-8 record. Its first byte
is ASCII record separator (`0x1e`). Fields in the header use one ASCII
space (`0x20`). The version is the ASCII digit `1`. Here `<RS>` and `<NUL>`
represent individual bytes.

```text
<RS>1 17 . {"steps":[{"kind":"role","role":"button","name":"Buy","exact":true}],"operation":"count"}<NUL>
<RS>1 17 {"value":1}<NUL>
```

The request carries the version, a request ID, a page session and a JSON
object. The reply carries the version, the same request ID and the JSON
result. The request object is the `params` of `Blood.locate`. The result is
its `result`, including `{"unsupported":true}` for unimplemented features.
The page process decodes the selector once and runs the same locator engine
as `Blood.locate`. The front process only reads the address. It sends a
dedicated frame to the page, on the same ordered queue as CDP commands.
Events caused by a page command precede its answer.

- Use positive decimal IDs from 1 through 9007199254740991, without leading
  zeroes. An ID must be unique among outstanding selector requests across
  the pipe. CDP has its own ID space.
- The session `.` addresses only the initial page opened at launch. Until
  its load event, calls return error `-32002`. Retry after a short delay
  with a deadline. A failed navigation returns `-32000`. If there was no
  initial page or it closed, `.` returns `-32001` and will never select a
  replacement page.
- To query other pages, use a flattened page or iframe `sessionId` attached
  on this pipe. These sessions query the current document immediately.
  Wait for the desired navigation through CDP. Target IDs, worker sessions
  and sessions attached by other clients are invalid.
- Split records only at NUL. Reads may contain partial records or many
  records, and a multibyte character may straddle reads. Dispatch records
  starting with `0x1e` to the selector client and ordinary JSON records to
  the CDP client. One reader must own the stream. Match replies by ID
  because different pages and front-process errors may answer out of order.

## Errors and bounds

```text
<RS>1 18 {"error":{"code":-32002,"message":"Page loading"}}<NUL>
```

Malformed or duplicate IDs get ID 0 and code `-32600`. The original call
with a duplicate ID remains active. Malformed JSON returns `-32700` and
invalid parameters return `-32602`. A detached or crashed page fails
outstanding requests. The browser discards their late replies, even if an
ID is reused. On pipe EOF clients should reject all outstanding requests.

Requests are limited to 1 MiB per record excluding NUL, with at most
4096 requests and 16 MiB of request data outstanding on this channel.
Oversized input is discarded through the next NUL. A client hitting
the in-flight limit receives `-32000` and should let earlier requests finish
before sending more.

Run `node tests/cdp/selector-pipe.mjs PATH_TO_BROWSER` for a working client
and protocol tests.

## Measure queries

Install the [CDP test dependencies](CDP.md#tests), then run
`node tests/cdp/locator-bench.mjs out/blood-browser 500 60`. The two
numbers set the row count and measured rounds per path. An optional final
argument names another browser executable for Playwright. The script
rotates the order of the paths, checks every result and prints median and
p95 times in milliseconds. A separate section measures the elapsed time
for batches of 32 concurrent requests. It excludes browser startup,
document setup, locator construction and action waits.
