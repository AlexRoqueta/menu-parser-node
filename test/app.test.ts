/** Offline tests: the model is always a mock, so no key or network is needed. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import { callOpenAiJson, resolveModel, DEFAULT_MODEL } from '../src/llmClient.js';
import { MENU_SCHEMA } from '../src/schemas.js';
import { sniffUpload } from '../src/security.js';

process.env.RATE_LIMIT_MAX = '1000';
process.env.RATE_LIMIT_GLOBAL_PER_HOUR = '1000';
delete process.env.OPENAI_API_KEY;
delete process.env.MENU_PARSER_MODEL;

const meal = (name: string) => ({
  name, category: 'Entrees', description: null, price: 30, price_tiers: [], is_raw_bar: false
});

type Sent = { body: any; vision: boolean };
function mockModel(reply: (sent: Sent) => Response = () => ok([meal('Roast Chicken')])) {
  const calls: Sent[] = [];
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const sent = { body, vision: Array.isArray(body.messages[1]?.content) };
    calls.push(sent);
    return reply(sent);
  }) as typeof fetch;
  return { calls, llm: { apiKey: 'test', fetchImpl, retryDelayMs: 0 } };
}
const ok = (meals: unknown[]) =>
  Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ meals }) } }] });

/** Minimal PDF: one entry per page; an empty string is a page with no text. */
function makePdf(pages: string[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  pages.forEach((text, i) => {
    const lines = text ? text.split('\n').map((l) => `(${l}) Tj 0 -16 Td`).join('\n') : '';
    const stream = `BT /F1 12 Tf 40 750 Td\n${lines}\nET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  });
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}
const TEXT_PAGE = Array.from({ length: 8 }, (_, i) => `Entree number ${i} with seasonal vegetables 30`).join('\n');

async function withApp(llm: object, run: (base: string) => Promise<void>) {
  const server = createApp({ llm }).listen(0);
  await new Promise((r) => server.once('listening', r));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}
async function upload(url: string, bytes: Buffer, headers: Record<string, string> = {}) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)]), 'menu.pdf');
  const res = await fetch(url, { method: 'POST', body: form, headers });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

test('request uses strict schema, reasoning effort and no temperature', async () => {
  const { calls, llm } = mockModel();
  await callOpenAiJson([{ role: 'user', content: 'x' }], { ...llm, schema: MENU_SCHEMA });
  const { body } = calls[0];
  assert.equal(body.model, 'gpt-6.1-terra');
  assert.equal(body.reasoning_effort, 'medium');
  assert.ok(!('temperature' in body));
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.strict, true);
});

test('a retired model in env is replaced with a warning', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  process.env.MENU_PARSER_MODEL = 'gpt-4o-mini';
  try {
    assert.equal(resolveModel('MENU_PARSER_MODEL'), DEFAULT_MODEL);
    assert.equal(warn.mock.callCount(), 1);
  } finally {
    delete process.env.MENU_PARSER_MODEL;
  }
});

test('retries transient errors and timeouts, without leaking upstream bodies', async () => {
  let n = 0;
  const flaky = mockModel(() => (++n < 3 ? new Response('busy', { status: 503 }) : ok([])));
  await callOpenAiJson([], flaky.llm);
  assert.equal(flaky.calls.length, 3);

  const hanging = (async (_u: unknown, init: RequestInit) =>
    new Promise((_r, reject) => {
      const keepAlive = setTimeout(() => {}, 1000);
      init.signal!.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(init.signal!.reason);
      });
    })) as typeof fetch;
  await assert.rejects(
    callOpenAiJson([], { apiKey: 'test', fetchImpl: hanging, timeoutMs: 10, maxRetries: 1, retryDelayMs: 0 }),
    /timed out/
  );

  const denied = mockModel(() => new Response('secret-upstream-detail', { status: 401 }));
  await withApp(denied.llm, async (base) => {
    const res = await upload(`${base}/parse-menu`, makePdf(['']));
    assert.equal(res.status, 502);
    assert.ok(!JSON.stringify(res.body).includes('secret-upstream-detail'));
    assert.equal(denied.calls.length, 1);
  });
});

test('mixed PDF is routed per page and nothing is invented', async () => {
  const { calls, llm } = mockModel(({ vision }) => ok([meal(vision ? 'Scanned Halibut' : 'Roast Chicken')]));
  await withApp(llm, async (base) => {
    const res = await upload(`${base}/parse-menu`, makePdf([TEXT_PAGE, '']));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.dishes.map((d: any) => d.name).sort(), ['Roast Chicken', 'Scanned Halibut']);
    assert.equal(res.body.pagesTotal, 2);
    assert.equal(res.body.pagesProcessed, 2);
    assert.deepEqual(res.body.warnings, []);
    assert.deepEqual(calls.map((c) => c.vision).sort(), [false, true]);
    assert.ok(!/water grill/i.test(JSON.stringify(calls.map((c) => c.body.messages))));
  });
});

test('a failed page is reported', async () => {
  const { llm } = mockModel(({ vision }) =>
    vision ? new Response('bad', { status: 400 }) : ok([meal('Roast Chicken')])
  );
  await withApp(llm, async (base) => {
    const res = await upload(`${base}/parse-menu`, makePdf([TEXT_PAGE, '']));
    assert.equal(res.status, 200);
    assert.equal(res.body.pagesProcessed, 1);
    assert.match(res.body.warnings.join(' '), /Page 2 could not be read/);
  });
});

test('deterministic fallback is reported', async () => {
  const { llm } = mockModel(() => new Response('down', { status: 500 }));
  await withApp(llm, async (base) => {
    const res = await upload(`${base}/parse-menu`, makePdf([TEXT_PAGE]));
    assert.equal(res.body.engine, 'deterministic-fallback');
    assert.match(res.body.warnings[0], /basic text parser/);
  });
});

test('page limit is applied and reported', async () => {
  process.env.PDF_MAX_PAGES = '2';
  const { calls, llm } = mockModel();
  try {
    await withApp(llm, async (base) => {
      const res = await upload(`${base}/parse-menu`, makePdf(['', '', '']));
      assert.equal(res.body.pagesTotal, 3);
      assert.equal(res.body.pagesProcessed, 2);
      assert.equal(calls.length, 2);
      assert.match(res.body.warnings[0], /only the first 2/);
    });
  } finally {
    delete process.env.PDF_MAX_PAGES;
  }
});

test('uploads are checked by content and size', async () => {
  assert.equal(sniffUpload(Buffer.from('GIF89a...')), 'gif');
  assert.equal(sniffUpload(Buffer.from('II*\0tiff')), null);
  const { calls, llm } = mockModel();
  await withApp(llm, async (base) => {
    const bad = await upload(`${base}/parse-menu`, Buffer.from('not a pdf'));
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Unsupported file/);
    const big = await upload(`${base}/parse-menu`, Buffer.alloc(16 * 1024 * 1024));
    assert.equal(big.status, 413);
    assert.equal(calls.length, 0);
  });
});

test('CORS allowlist', async () => {
  await withApp(mockModel().llm, async (base) => {
    for (const origin of ['https://tablesomm.onrender.com', 'http://localhost:5173', 'null']) {
      const res = await fetch(`${base}/health`, { headers: { Origin: origin } });
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
    }
    const res = await upload(`${base}/parse-menu`, makePdf(['']), { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.equal(typeof res.body.error, 'string');
  });
});

test('rate limit returns 429 and cannot be dodged with X-Forwarded-For on Render', async () => {
  process.env.RATE_LIMIT_MAX = '2';
  process.env.RENDER = 'true';
  try {
    await withApp(mockModel().llm, async (base) => {
      const send = (spoof: string) =>
        upload(`${base}/parse-menu`, Buffer.from('x'), {
          'cf-connecting-ip': '203.0.113.7',
          'x-forwarded-for': spoof
        });
      assert.equal((await send('1.1.1.1')).status, 400);
      assert.equal((await send('2.2.2.2')).status, 400);
      const limited = await send('3.3.3.3');
      assert.equal(limited.status, 429);
      assert.equal(typeof limited.body.error, 'string');
    });
  } finally {
    process.env.RATE_LIMIT_MAX = '1000';
    delete process.env.RENDER;
  }
});
