import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sourceRoot = path.join(root, 'src');
const fontRoot = path.join(sourceRoot, 'assets', 'fonts');
const sourceFont = path.join(fontRoot, 'LXGWWenKai-Regular.ttf');
const subsetFont = path.join(fontRoot, 'LXGWWenKai-Web.woff2');
const cjkFont = path.join(fontRoot, 'LXGWWenKai-CJK.woff2');
const otherFont = path.join(fontRoot, 'LXGWWenKai-Other.woff2');
const sourceManifest = path.join(fontRoot, 'LXGWWenKai-Web.source.txt');
const subsetManifest = path.join(fontRoot, 'LXGWWenKai-Web.codepoints.txt');
const subsetRanges = path.join(fontRoot, 'LXGWWenKai-Web.ranges.css');
const cjkRanges = path.join(fontRoot, 'LXGWWenKai-CJK.ranges.css');
const otherRanges = path.join(fontRoot, 'LXGWWenKai-Other.ranges.css');
const sourceCmap = JSON.parse(readFileSync(path.join(fontRoot, 'LXGWWenKai-CMap.json'), 'utf8'));
const generator = process.env.PYFTSUBSET || 'pyftsubset';
const inspector = process.env.FONTTOOLS_PYTHON || 'python3';
const fontVersion = '1.522';
const sourceSha256 = '151210456c0e832ea63f17b463b838b783da0d37678bd16b27836c9a9b05d0e3';
const commonOptions = [
  '--flavor=woff2',
  '--layout-features=*',
  '--glyph-names',
  '--symbol-cmap',
  '--legacy-cmap',
  '--notdef-glyph',
  '--notdef-outline',
  '--recommended-glyphs',
  '--name-IDs=*',
  '--name-legacy',
  '--name-languages=*',
];

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : [file];
  }).filter((file) => /\.(?:css|html|ts|tsx)$/u.test(file));
}

const actualSourceSha256 = createHash('sha256').update(readFileSync(sourceFont)).digest('hex');
if (actualSourceSha256 !== sourceSha256) {
  throw new Error(`Expected LXGW WenKai v${fontVersion} (${sourceSha256}), received ${actualSourceSha256}.`);
}

const codepoints = new Set();
for (let codepoint = 0x20; codepoint <= 0x7e; codepoint += 1) codepoints.add(codepoint);
for (const codepoint of [0xa0, 0x200b, 0x200c, 0x200d, 0x2028, 0x2029, 0x2060, 0x3000, 0xfeff, 0xfffd]) codepoints.add(codepoint);
for (const file of sourceFiles(sourceRoot)) {
  for (const character of readFileSync(file, 'utf8')) {
    const codepoint = character.codePointAt(0);
    if (codepoint > 0x7e && /\p{Letter}|\p{Mark}|\p{Number}|\p{Punctuation}|\p{Symbol}/u.test(character)) codepoints.add(codepoint);
  }
}
const unicodes = [...codepoints].sort((left, right) => left - right);
function ranges(codepoints) {
  const result = [];
  let first = codepoints[0];
  let previous = first;
  for (const codepoint of codepoints.slice(1)) {
    if (codepoint !== previous + 1) {
      result.push([first, previous]);
      first = codepoint;
    }
    previous = codepoint;
  }
  result.push([first, previous]);
  return result.map(([left, right]) => left === right ? `U+${left.toString(16).toUpperCase()}` : `U+${left.toString(16).toUpperCase()}-${right.toString(16).toUpperCase()}`).join(', ');
}

const sourceSet = new Set(sourceCmap);
const supportedUi = unicodes.filter((codepoint) => sourceSet.has(codepoint));
const supportedSet = new Set(supportedUi);
const cjk = sourceCmap.filter((codepoint) => !supportedSet.has(codepoint) && (
  (codepoint >= 0x2e80 && codepoint <= 0x9fff) || (codepoint >= 0xf900 && codepoint <= 0xfaff)
  || (codepoint >= 0x20000 && codepoint <= 0x2fa1f) || (codepoint >= 0x3000 && codepoint <= 0x303f)
  || (codepoint >= 0xff00 && codepoint <= 0xffef)
));
const cjkSet = new Set(cjk);
const other = sourceCmap.filter((codepoint) => !supportedSet.has(codepoint) && !cjkSet.has(codepoint));
const groups = [
  [subsetFont, subsetRanges, supportedUi],
  [cjkFont, cjkRanges, cjk],
  [otherFont, otherRanges, other],
];
for (const [output, rangeFile, codepoints] of groups) {
  const unicodeRanges = ranges(codepoints);
  if (output !== null) {
    execFileSync(generator, [sourceFont, `--unicodes=${unicodeRanges}`, `--output-file=${output}`, ...commonOptions], { stdio: 'inherit' });
    console.log(`Generated ${path.basename(output)}: ${codepoints.length} codepoints, ${statSync(output).size} bytes.`);
  }
  writeFileSync(rangeFile, `${unicodeRanges}\n`);
}
if (supportedUi.length + cjk.length + other.length !== sourceCmap.length || new Set([...supportedUi, ...cjk, ...other]).size !== sourceCmap.length) {
  throw new Error('Font partitions must cover the source cmap exactly once.');
}
const inspectorScript = `
import json
from fontTools.ttLib import TTFont
source = set(TTFont(${JSON.stringify(sourceFont)}).getBestCmap())
seen = set()
for filename in ${JSON.stringify([subsetFont, cjkFont, otherFont])}:
    font = TTFont(filename)
    codepoints = set(font.getBestCmap())
    if seen & codepoints:
        raise RuntimeError(f'Overlapping font partition: {filename}')
    seen |= codepoints
if seen != source:
    raise RuntimeError(f'Font cmap mismatch: missing={len(source-seen)}, extra={len(seen-source)}')
print(f'Validated {len(source)} source codepoints across three disjoint WOFF2 partitions.')
`;
execFileSync(inspector, ['-c', inspectorScript], { stdio: 'inherit' });
writeFileSync(subsetManifest, supportedUi.map((codepoint) => codepoint.toString(16).toUpperCase()).join('\n') + '\n');
console.log(`Generated ${path.basename(subsetFont)}: ${supportedUi.length} codepoints, ${statSync(subsetFont).size} bytes.`);
console.log('Regenerate after changing UI text. fonttools and brotli are the only generator dependencies.');
