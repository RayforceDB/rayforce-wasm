import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright';

const root = new URL('.', import.meta.url).pathname;
const mimeTypes = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
};

const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const relativePath = pathname === '/' ? 'examples/index.html' : pathname.slice(1);
    const filePath = normalize(join(root, relativePath));
    assert.ok(filePath.startsWith(root), 'request escaped repository root');
    const body = await readFile(filePath);
    response.writeHead(200, { 'content-type': mimeTypes[extname(filePath)] ?? 'application/octet-stream' });
    response.end(body);
  } catch (error) {
    response.writeHead(error?.code === 'ENOENT' ? 404 : 500);
    response.end(String(error));
  }
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'chrome', headless: true });

async function openPage(pathname, { cdnPackage = false } = {}) {
  const page = await browser.newPage();
  const runtimeErrors = [];
  page.on('pageerror', (error) => runtimeErrors.push(error));

  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await page.route('https://unpkg.com/lucide@latest/dist/umd/lucide.min.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'globalThis.lucide = { createIcons() {} };' }),
  );

  if (cdnPackage) {
    await page.route('https://unpkg.com/rayforce-wasm@0.3.0/dist/**', async (route) => {
      const filename = new URL(route.request().url()).pathname.split('/').at(-1);
      const filePath = join(root, 'dist', filename);
      await route.fulfill({
        contentType: mimeTypes[extname(filePath)] ?? 'application/octet-stream',
        body: await readFile(filePath),
      });
    });
  }

  await page.goto(`${origin}${pathname}`);
  return { page, runtimeErrors };
}

try {
  const main = await openPage('/examples/index.html');
  await main.page.waitForFunction(() => globalThis.rf?.version);

  const nativeFrames = JSON.parse(await readFile(join(root, 'test/fixtures/core-v3.5.0-wire.json'), 'utf8'));
  assert.equal(nativeFrames.core, 'v3.5.0/61a56d835f6c0d0b1ffe4dc82e33537b184de9da');
  assert.equal(nativeFrames.wire, 4);
  assert.deepEqual(await main.page.evaluate((frames) => {
    const rf = globalThis.rf;
    const duration = rf.timespan(9007199254740993n);
    const v = rf.vector(16, [1n, -1n, null, 9007199254740993n]);
    const bytes = frames.cases[2].hex.match(/../g).map(x => parseInt(x, 16));
    const wire = rf.eval(`(de (as 'U8 [${bytes.join(' ')}]))`);
    const observed = [duration.value.toString(), v.toJS().map(x => x === null ? null : x.toString()), wire.toJS().toString()];
    duration.drop(); v.drop(); wire.drop();
    return observed;
  }, nativeFrames), ['9007199254740993', ['1', '-1', null, '9007199254740993'], '9007199254740993']);

  assert.deepEqual(await main.page.evaluate((frame) => {
    const rf = globalThis.rf;
    const bytes = frame.hex.match(/../g).map(x => parseInt(x, 16));
    const error = rf.eval(`(de (as 'U8 [${bytes.join(' ')}]))`);
    const result = [error.isError, error.code, error.message]; error.drop();
    const own = rf.eval('(ser 1)'); result.push(own.typedArray[4]); own.drop();
    return result;
  }, nativeFrames.cases[6]), [true, 'domain', 'wire4 exact diagnostic', 4]);

  // Exercise the corrected C index ABI and explicit UTF-8 spans in a real browser.
  assert.deepEqual(await main.page.evaluate(() => {
    const rf = globalThis.rf;
    const list = rf.list([1, 2, 3]);
    let alias;
    const text = rf.string('é\0z');
    const symbol = rf.symbol('ключ');
    try {
      list.set(1, 7);
      alias = list.clone();
      list.push(4);
      rf.set('__browser_abi_text', text);
      const measured = rf.eval('(strlen __browser_abi_text)');
      let length;
      try { if (measured.isError) throw new Error(measured.toString()); length = measured.toJS(); }
      finally { measured.drop(); }
      let rejected = false;
      try { rf.vector(4, 2 ** 32); }
      catch (_) { rejected = true; }
      return [list.toJS(), alias.toJS(), symbol.toJS(), rf._strAtomLen(text.ptr), length, rejected];
    } finally {
      rf.unset('__browser_abi_text');
      if (alias) alias.drop();
      list.drop(); text.drop(); symbol.drop();
    }
  }), [[1, 7, 3, 4], [1, 7, 3], 'ключ', 4, 4, true]);

  const exampleButtons = main.page.locator('.example-btn');
  for (let index = 0; index < (await exampleButtons.count()); index += 1) {
    const before = await main.page.locator('.output-line').count();
    await exampleButtons.nth(index).click();
    const output = main.page.locator('.output-line').nth(before + 1);
    await output.waitFor();
    const classes = (await output.getAttribute('class'))?.split(/\s+/) ?? [];
    assert.ok(!classes.includes('error'), `expression example ${index + 1} failed: ${await output.textContent()}`);
  }

  const demos = [
    ['demoZeroCopy', '#demo-zerocopy-result', 'Zero-copy mutation successful'],
    ['demoTable', '#demo-table-result', 'Table created'],
    ['demoQuery', '#demo-query-result', 'Filtered (score > 90): 2 rows'],
    ['demoPerfTest', '#demo-perf-result', 'Benchmark complete'],
    ['demoTypeConversion', '#demo-typeconv-result', 'Type conversion successful'],
    ['demoAggregations', '#demo-aggr-result', 'sum:'],
  ];
  for (const [functionName, selector, expected] of demos) {
    await main.page.evaluate((name) => globalThis[name](), functionName);
    assert.match(await main.page.locator(selector).textContent(), new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  await main.page.evaluate(() => globalThis.createSampleTable());
  assert.equal(await main.page.locator('#table-display tbody tr').count(), 5);
  await main.page.evaluate(() => globalThis.filterTable());
  assert.match(await main.page.locator('#table-display').textContent(), /Filtered: 4 of 5 rows/);
  await main.page.evaluate(() => globalThis.createSampleTable());
  await main.page.evaluate(() => globalThis.addTableRow());
  assert.equal(await main.page.locator('#table-display tbody tr').count(), 6);
  await main.page.evaluate(() => globalThis.groupByTable());
  assert.match(await main.page.locator('#table-display').textContent(), /Grouped by department: 3 groups/);
  await main.page.evaluate(() => globalThis.aggregateTable());
  assert.match(await main.page.locator('#table-display').textContent(), /Row count:\s*6/);

  assert.deepEqual(main.runtimeErrors, [], `main example page errors: ${main.runtimeErrors.join('\n')}`);
  await main.page.close();

  const minimal = await openPage('/examples/minimal.html', { cdnPackage: true });
  await minimal.page.evaluate(() => globalThis.runDemo());
  const output = minimal.page.locator('#output');
  await minimal.page.waitForFunction(() => document.querySelector('#output')?.textContent.includes('= 49'));
  const minimalText = await output.textContent();
  assert.match(minimalText, /\(sum \[1 2 3 4 5\]\) = 15/);
  assert.match(minimalText, /\(\(fn \[x\] \(\* x x\)\) 7\) = 49/);
  assert.ok(!minimalText.includes('Error:'), minimalText);
  assert.deepEqual(minimal.runtimeErrors, [], `minimal example page errors: ${minimal.runtimeErrors.join('\n')}`);
  await minimal.page.close();

  console.log('RELEASED_350_CORRECTED_ABI_BROWSER_PASS: duration/native4 diagnostic/writer4 plus 15 expressions, 11 demos and local-intercepted CDN');
} finally {
  await browser.close();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}
