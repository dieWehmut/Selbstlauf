# LXGW WenKai web delivery

The application bundles the original **LXGW WenKai v1.522** TTF under the SIL
Open Font License 1.1. `OFL.txt` contains its complete copyright and license.
The public copy is served as `LXGWWenKai-OFL.txt`; it is not the project's MIT
license.

Local Web, Electron and Android continue to use the complete TTF. Only the
static Pages build substitutes `pages-fonts.css`. It uses three disjoint WOFF2
subsets: a small source-derived UI subset, the remaining CJK codepoints, and
all remaining characters. Their union must exactly equal the source cmap, so
rare user text keeps every glyph supplied by the original font.

Regenerate after changing user-visible source text, with a temporary Python
environment (not a runtime dependency):

```sh
python3 -m venv /tmp/selbstlauf-font-tools
/tmp/selbstlauf-font-tools/bin/pip install fonttools==4.61.1 brotli==1.2.0
PYFTSUBSET=/tmp/selbstlauf-font-tools/bin/pyftsubset \
FONTTOOLS_PYTHON=/tmp/selbstlauf-font-tools/bin/python \
node scripts/build-font-subset.mjs
```

The generator verifies the source SHA-256, checks that the three decoded
WOFF2 fonts do not overlap, and compares their cmap union to all 46,467 source
codepoints. The source URL and tool versions are in
`LXGWWenKai-Web.source.txt`; the generated codepoint and CSS range files are
checked in so CI does not need Python or a network download.
