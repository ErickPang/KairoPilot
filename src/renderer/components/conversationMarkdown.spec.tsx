import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown, { type Components } from 'react-markdown';
import { describe, expect, it } from 'vitest';
import type { Processor } from 'unified';
import { createHistoryPlugins, markdownPlugins } from './conversationMarkdown';

type Tree = ReturnType<NonNullable<Processor['parser']>>;

function fixture(extraSize = 0) {
  const trees: Tree[] = [];
  let parses = 0;
  function count(this: Processor) {
    const parse = this.parser!;
    this.parser = (text, file) => {
      parses++;
      const tree = parse(text, file);
      if (extraSize) Object.assign(tree, { extra: 'x'.repeat(extraSize) });
      return tree;
    };
  }
  function observe(this: Processor) {
    const parse = this.parser!;
    this.parser = (text, file) => {
      const tree = parse(text, file);
      trees.push(tree);
      return tree;
    };
  }
  const plugins = [count, ...createHistoryPlugins(), observe];
  return {
    render: (text: string, components?: Components) =>
      renderToStaticMarkup(<ReactMarkdown components={components} remarkPlugins={plugins}>{text}</ReactMarkdown>),
    trees, parses: () => parses
  };
}

const base = '## 报告\n\n- [x] done\n- [ ] next\n\n|Key|Value|\n|---|---|\n|task|42|\n\n' +
  '~~old~~ **new** [label][ref]\n\n![image](https://example.org/a.png)\n\n<script>alert(1)</script>\n\n';

describe('conversation markdown history', () => {
  it('skips parsing on subsequent revisits while preserving Markdown and GFM output', () => {
    const session = fixture();
    const cases = [base, base + '[ref]: https://example.org', base + '[ref]: javascript:alert(1)',
      base + '```ts\nconst x = 1;', base + 'note[^1]\n\n[^1]: detail', base + '文😀\r\n> 引用'];
    for (const text of cases) {
      const original = renderToStaticMarkup(<ReactMarkdown remarkPlugins={markdownPlugins}>{text}</ReactMarkdown>);
      for (let i = 0; i < 5; i++) expect(session.render(text)).toBe(original);
    }
    expect(session.parses()).toBe(2 * cases.length);
    expect(session.render(base)).not.toContain('<a href=');
    expect(session.render(base + '[ref]: https://example.org')).toContain('<a href=');
  });

  it('uses current image and link renderers on hits and isolates sessions', () => {
    const a = fixture();
    const text = base + '[ref]: https://example.org';
    a.render(text);
    a.render(text);
    expect(a.render(text, { img: () => <i>preview</i>, a: () => <b>open</b> })).toContain('<i>preview</i>');
    expect(a.render(text, { a: () => <b>open</b> })).toContain('<b>open</b>');
    expect(a.render(text)).toContain('<img src=');
    expect(a.parses()).toBe(2);
    const b = fixture();
    b.render(text);
    expect(b.parses()).toBe(1);
  });

  it('isolates writes to both the original and reconstructed trees', () => {
    const { render, trees, parses } = fixture();
    const text = base + '[ref]: https://example.org';
    const initial = render(text);
    expect(render(text)).toBe(initial);
    for (const i of [1, 2]) {
      trees[i].position!.start.line = 999;
      Reflect.set(Reflect.get(trees[i], 'children'), 0, null);
      expect(render(text)).toBe(initial);
      expect(trees[i + 1].position!.start.line).toBe(1);
    }
    expect(parses()).toBe(2);
  });

  it('renders but never retains a single oversized tree', () => {
    const { render, parses } = fixture(524288);
    const html = render(base);
    expect(render(base)).toBe(html);
    expect(render(base)).toBe(html);
    expect(parses()).toBe(3);
  });

  it('evicts by aggregate tree cost even when both texts are small', () => {
    const { render, parses } = fixture(262144);
    for (const text of [base, base + 'changed']) {
      render(text);
      render(text);
      render(text);
    }
    expect(parses()).toBe(4);
    render(base);
    expect(parses()).toBe(5);
  });

  it('also evicts long first-time candidates before admission', () => {
    const { render, parses } = fixture();
    const doc = (i: number) => String(i).padEnd(8192, 'x');
    for (let i = 0; i < 9; i++) render(doc(i));
    render(doc(0));
    render(doc(0));
    expect(parses()).toBe(11);
  });

  it.each([127, 128, 8192, 8193])('respects the admission boundary at %i code units', size => {
    const session = fixture();
    for (let i = 0; i < 3; i++) session.render('x'.repeat(size));
    expect(session.parses()).toBe(size === 128 || size === 8192 ? 2 : 3);
  });

  it.each([[64, 128], [8, 8192]])('evicts by recency at the %i document limit for this input', (limit, size) => {
    const session = fixture();
    const doc = (i: number) => String(i).padEnd(size, 'x');
    for (let i = 0; i < limit; i++) {
      session.render(doc(i));
      session.render(doc(i));
    }
    session.render(doc(0));
    session.render(doc(limit));
    session.render(doc(limit));
    session.render(doc(0));
    expect(session.parses()).toBe(2 * limit + 2);
    session.render(doc(1));
    expect(session.parses()).toBe(2 * limit + 3);
  });
});
