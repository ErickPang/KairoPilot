import remarkGfm from 'remark-gfm';
import type { Processor } from 'unified';

type ParseTree = ReturnType<NonNullable<Processor['parser']>>;
export const markdownPlugins = [remarkGfm];

const MAX_DOCUMENTS = 64;
const MAX_CHARACTERS = 65536;
const MAX_SERIALIZED = 524288;

// Keep only serialized GFM data across renders. Every transformation gets an
// independent tree, and V8 doesn't have to trace each retained node and point.
export function createHistoryPlugins() {
  const recent = new Set<string>();
  const cache = new Map<string, string>();
  let recentCharacters = 0;
  let characters = 0;
  let serialized = 0;
  function cacheParser(this: Processor) {
    const parse = this.parser;
    if (!parse) return;
    this.parser = (text, file) => {
      if (text.length < 128 || text.length > 8192) return parse(text, file);
      const hit = cache.get(text);
      if (hit) {
        cache.delete(text);
        cache.set(text, hit);
        return JSON.parse(hit) as ParseTree;
      }
      const tree = parse(text, file);
      if (!recent.delete(text)) {
        while (recent.size >= MAX_DOCUMENTS || recentCharacters + text.length > MAX_CHARACTERS) {
          const oldest = recent.values().next().value;
          if (oldest === undefined) break;
          recent.delete(oldest);
          recentCharacters -= oldest.length;
        }
        recent.add(text);
        recentCharacters += text.length;
        return tree;
      }
      recentCharacters -= text.length;
      let encoded: string;
      try {
        encoded = JSON.stringify(tree);
      } catch {
        return tree;
      }
      if (encoded.length > MAX_SERIALIZED) return tree;
      while (cache.size >= MAX_DOCUMENTS || characters + text.length > MAX_CHARACTERS || serialized + encoded.length > MAX_SERIALIZED) {
        const oldest = cache.entries().next().value;
        if (!oldest) break;
        cache.delete(oldest[0]);
        characters -= oldest[0].length;
        serialized -= oldest[1].length;
      }
      cache.set(text, encoded);
      characters += text.length;
      serialized += encoded.length;
      return tree;
    };
  }
  return [remarkGfm, cacheParser];
}
