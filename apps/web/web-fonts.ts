import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));
const sourceStylesheet = path.join(root, 'src', 'styles', 'fonts.css');
const pagesStylesheet = path.join(root, 'pages-fonts.css');
const ranges = Object.fromEntries(['Web', 'CJK', 'Other'].map((name) => [name, path.join(root, 'src', 'assets', 'fonts', `LXGWWenKai-${name}.ranges.css`)]));

/** Pages loads a small UI subset, with disjoint CJK and Other fallback partitions. */
export function pagesWebFonts(staticDemo: boolean): Plugin {
  const stylesheet = Object.entries(ranges).reduce((text, [name, file]) => text.replaceAll(`__SELBSTLAUF_${name === 'Web' ? 'UI' : name.toUpperCase()}_CODEPOINTS__`, readFileSync(file, 'utf8').trim()), readFileSync(pagesStylesheet, 'utf8'));
  return {
    name: 'selbstlauf-pages-web-fonts',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!staticDemo || importer === undefined) return undefined;
      const resolved = path.resolve(path.dirname(importer), source.split('?')[0]!);
      return resolved === sourceStylesheet ? '\0selbstlauf-pages-web-fonts.css' : undefined;
    },
    load(id) {
      return id === '\0selbstlauf-pages-web-fonts.css' ? stylesheet : undefined;
    },
  };
}
