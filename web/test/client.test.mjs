import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../public/js/markdown.js';
import { readSSE, interpret } from '../public/js/sse.js';

test('markdown escapes HTML and unsafe links', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert(1)) **b** `<i>`');
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('href="javascript'));
  assert.match(html, /<strong>b<\/strong>/);
  assert.match(html, /<code>&lt;i&gt;<\/code>/);
});

test('markdown links cannot break out of the attribute', () => {
  const html = renderMarkdown('[a](https://x.com/"onmouseover="alert(1))');
  assert.ok(!/href="[^"]*"onmouseover/.test(html));
});

test('markdown lists, code blocks, headings', () => {
  const html = renderMarkdown('# Title\n\n- a\n- b\n\n1. one\n2. two\n\n```js\n<b>x</b>\n```\ntext https://example.com end');
  assert.match(html, /<h3>Title<\/h3>/);
  assert.match(html, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(html, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(html, /<pre><code>&lt;b&gt;x&lt;\/b&gt;<\/code><\/pre>/);
  assert.match(html, /<a href="https:\/\/example.com"/);
});

function streamOf(...parts) {
  return new ReadableStream({ start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); } });
}

test('SSE parser handles split chunks, comments and named events', async () => {
  const body = streamOf(
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n: keepalive\n\nevent: hermes.tool.progress\nda',
    'ta: {"tool":"read_file","label":"read_file a.md","toolCallId":"c1","status":"running"}\n\n',
    'event: approval.request\r\ndata: {"run_id":"r1","choices":["once","deny"]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":null}]}\n\ndata: [DONE]\n\n'
  );
  const evs = [];
  for await (const e of readSSE(body)) evs.push(interpret(e));
  assert.deepEqual(evs.map((e) => e && e.type), ['delta', 'tool', 'approval', 'delta', 'done']);
  assert.equal(evs[0].text + evs[3].text, 'Hello');
  assert.equal(evs[1].tool.label, 'read_file a.md');
  assert.equal(evs[2].req.run_id, 'r1');
});
