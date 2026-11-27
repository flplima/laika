// The PrimJS-safe markdown parser — now SHARED with the web client
// (@laika/client/client-core/markdown), so this file covers both clients'
// parsing even though it runs under mobile-app's vitest. The constraint that
// shaped it stays compatible with older JS engines that reject the `\p{…}` unicode-property
// regexes micromark/remark rely on, which is why it is hand-written.
import { expect, test } from 'vitest';

import { parseInline, parseMarkdown } from '@laika/client/client-core/markdown';

test('parses block structure', () => {
  const blocks = parseMarkdown(
    [
      '## Title',
      '',
      'A paragraph with **bold** and a [link](https://x.dev).',
      '',
      '- one',
      '- two',
      '',
      '1. first',
      '2. second',
      '',
      '```js',
      'const x = 42',
      '```',
      '',
      '> quoted',
      '',
      '---',
    ].join('\n'),
  );

  expect(blocks.map((b) => b.type)).toEqual([
    'heading',
    'paragraph',
    'list',
    'list',
    'code',
    'blockquote',
    'thematicBreak',
  ]);

  const heading = blocks[0] as { depth: number };
  expect(heading.depth).toBe(2);

  const ul = blocks[2] as { ordered: boolean; items: unknown[] };
  expect(ul.ordered).toBe(false);
  expect(ul.items.length).toBe(2);

  const ol = blocks[3] as { ordered: boolean; start: number };
  expect(ol.ordered).toBe(true);
  expect(ol.start).toBe(1);

  const code = blocks[4] as { value: string; lang: string | null };
  expect(code.value).toBe('const x = 42');
  expect(code.lang).toBe('js');
});

test('parses inline emphasis, code, links, breaks', () => {
  const nodes = parseInline(
    'has **bold**, _italic_, `code`, ~~gone~~ and [a link](https://x.dev)\nnew line',
  );
  const types = nodes.map((n) => n.type);
  expect(types).toContain('strong');
  expect(types).toContain('emphasis');
  expect(types).toContain('inlineCode');
  expect(types).toContain('delete');
  expect(types).toContain('link');
  expect(types).toContain('break');

  const link = nodes.find((n) => n.type === 'link') as { url: string };
  expect(link.url).toBe('https://x.dev');
});

test('plain text passes through untouched', () => {
  const blocks = parseMarkdown('just words, no markdown');
  expect(blocks).toEqual([
    {
      type: 'paragraph',
      children: [{ type: 'text', value: 'just words, no markdown' }],
    },
  ]);
});

test('a bare URL is autolinked and its underscores survive', () => {
  // Regression: `?response_type=code&client_id=x` used to parse the run between
  // the underscores as EMPHASIS, deleting both underscores and corrupting the
  // URL. OAuth links are the case that surfaced it.
  const url =
    'https://todoist.com/oauth/authorize?response_type=code&client_id=abc_def';
  const nodes = parseInline(`connect here: ${url} thanks`);

  const link = nodes.find((n) => n.type === 'link');
  expect(link).toBeDefined();
  expect(link).toMatchObject({ type: 'link', url });
  // Nothing was turned into emphasis along the way.
  expect(nodes.some((n) => n.type === 'emphasis')).toBe(false);
});

test('trailing sentence punctuation is not part of an autolinked URL', () => {
  const nodes = parseInline('see https://x.dev.');
  const link = nodes.find((n) => n.type === 'link');
  expect(link).toMatchObject({ url: 'https://x.dev' });
  // The dot survives as text rather than being swallowed by the link.
  expect(
    nodes.map((n) => (n.type === 'text' ? n.value : '')).join(''),
  ).toContain('.');
});

test('an explicit markdown link still wins over the bare-URL rule', () => {
  const nodes = parseInline('[Connect](https://todoist.com/a_b?x=1)');
  expect(nodes).toHaveLength(1);
  expect(nodes[0]).toMatchObject({
    type: 'link',
    url: 'https://todoist.com/a_b?x=1',
  });
  expect(nodes[0]).toMatchObject({
    children: [{ type: 'text', value: 'Connect' }],
  });
});
