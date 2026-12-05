import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const sourceRoot = path.join(root, 'src');
const fontRoot = path.join(sourceRoot, 'assets', 'fonts');
const manifest = readFileSync(path.join(fontRoot, 'LXGWWenKai-Web.codepoints.txt'), 'utf8');
const codepoints = new Set(manifest.trim().split('\n').map((value) => Number.parseInt(value, 16)));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : [file];
  }).filter((file) => /\.(?:css|html|ts|tsx)$/u.test(file));
}

describe('production Pages web fonts', () => {
  it('covers every non-ASCII UI source character with the small first-load subset', () => {
    const missing: string[] = [];
    for (const file of sourceFiles(sourceRoot)) {
      for (const character of readFileSync(file, 'utf8')) {
        const codepoint = character.codePointAt(0)!;
        if (codepoint > 0x7e && /\p{Letter}|\p{Mark}|\p{Number}|\p{Punctuation}|\p{Symbol}/u.test(character) && !codepoints.has(codepoint)) missing.push(`${path.relative(root, file)}: U+${codepoint.toString(16)} ${character}`);
      }
    }
    expect(missing, 'Regenerate with PYFTSUBSET=pyftsubset node scripts/build-font-subset.mjs').toEqual([]);
    expect(statSync(path.join(fontRoot, 'LXGWWenKai-Web.woff2')).size).toBeLessThan(400_000);
    expect(statSync(path.join(fontRoot, 'LXGWWenKai-CJK.woff2')).size).toBeLessThan(7_300_000);
    expect(statSync(path.join(fontRoot, 'LXGWWenKai-Other.woff2')).size).toBeLessThan(600_000);
  });

  it('keeps a complete font behind the UI subset and publishes its OFL', () => {
    const stylesheet = readFileSync(path.join(root, 'pages-fonts.css'), 'utf8');
    expect(stylesheet).toContain('LXGWWenKai-CJK.woff2');
    expect(stylesheet).toContain('LXGWWenKai-Other.woff2');
    expect(stylesheet).toContain('__SELBSTLAUF_UI_CODEPOINTS__');
    expect(stylesheet.match(/font-family: 'LXGW WenKai'/gu)).toHaveLength(3);
    expect(stylesheet.match(/font-family: 'Selbstlauf Mono'/gu)).toHaveLength(4);
    expect(stylesheet).toContain("'LXGW WenKai', 'LXGW Latin'");
    expect(existsSync(path.join(fontRoot, 'LXGWWenKai-Regular.ttf'))).toBe(true);
    const license = readFileSync(path.join(root, 'public', 'LXGWWenKai-OFL.txt'), 'utf8');
    expect(license).toContain('Copyright 2021-2026 LXGW');
    expect(license).toContain('Copyright 2020 The Klee Project Authors');
    expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(readFileSync(path.join(fontRoot, 'OFL.txt'), 'utf8')).toBe(license);
  });
});
