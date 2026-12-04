import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = process.cwd();
const INDEX_CSS = resolve(WEB_ROOT, 'src/styles/index.css');
const FONTS_CSS = resolve(WEB_ROOT, 'src/styles/fonts.css');

function withoutComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, '');
}

function monoFamilies(): string[] {
  const declaration = withoutComments(readFileSync(INDEX_CSS, 'utf8')).match(/--mono\s*:\s*([\s\S]*?);/u);
  if (declaration === null) throw new Error('--mono is not declared in index.css');

  return declaration[1]!.split(',').map((family) => family.trim().replace(/^(['"])(.*)\1$/u, '$2'));
}

describe('monospace CJK fallback', () => {
  it('keeps the Latin stack first and reaches a bundled CJK font before generic monospace', () => {
    const families = monoFamilies();
    const position = new Map(families.map((family, index) => [family, index]));
    const positions = (names: readonly string[]): number[] => names.map((name) => {
      const index = position.get(name);
      expect(index, `${name} must be present in --mono`).toBeDefined();
      return index!;
    });

    expect(families[0]).toBe('Selbstlauf Mono');
    const latin = positions(['Cascadia Mono', 'Cascadia Code', 'Consolas', 'DejaVu Sans Mono']);
    expect(latin).toEqual([...latin].sort((left, right) => left - right));

    const cjk = positions([
      'Noto Sans Mono CJK SC',
      'Noto Sans CJK SC',
      'Microsoft YaHei UI',
      'Microsoft YaHei',
      'PingFang SC',
      'LXGW WenKai',
    ]);
    expect(Math.min(...cjk)).toBeGreaterThan(Math.max(...latin));
    expect(position.get('monospace')).toBe(families.length - 1);
    expect(position.get('monospace')!).toBeGreaterThan(Math.max(...cjk));

    const fontFace = withoutComments(readFileSync(FONTS_CSS, 'utf8')).match(/@font-face\s*\{([\s\S]*?)\}/u);
    if (fontFace === null) throw new Error('fonts.css does not declare a @font-face');
    expect(fontFace[1]).toMatch(/font-family:\s*['"]LXGW WenKai['"]/u);
    const source = fontFace[1].match(/url\(['"]?([^'")]+)['"]?\)/u)?.[1];
    if (source === undefined) throw new Error('LXGW WenKai @font-face has no source');
    expect(existsSync(resolve(dirname(FONTS_CSS), source)), `${source} must be packaged with the web app`).toBe(true);
  });

  it('splits the first mono family into local Latin and bundled CJK faces', () => {
    const css = withoutComments(readFileSync(FONTS_CSS, 'utf8'));
    const faces = [...css.matchAll(/@font-face\s*\{([\s\S]*?)\}/gu)]
      .map((match) => match[1]!)
      .filter((face) => /font-family:\s*['"]Selbstlauf Mono['"]/u.test(face));
    expect(faces).toHaveLength(2);

    const latin = faces.find((face) => /local\(['"]Cascadia Mono['"]\)/u.test(face));
    const cjk = faces.find((face) => /url\(['"]?\.\.\/assets\/fonts\/LXGWWenKai-Regular\.ttf/u.test(face));
    if (latin === undefined || cjk === undefined) throw new Error('the Latin and CJK mono faces are not both declared');

    expect(latin).toMatch(/local\(['"]DejaVu Sans Mono['"]\)/u);
    expect(latin).toMatch(/unicode-range:\s*U\+0000-2E7F/u);
    expect(cjk).toMatch(/unicode-range:[^;]*U\+4E00-9FFF/u);
  });
});
