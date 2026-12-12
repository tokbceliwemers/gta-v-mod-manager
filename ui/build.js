const { copyFileSync } = require('node:fs');
const { buildSync } = require('esbuild');

buildSync({
  entryPoints: ['ui/discover-effects.jsx'],
  bundle: true,
  minify: true,
  jsx: 'automatic',
  target: 'chrome125',
  outfile: 'ui-build/discover-effects.js'
});

const assets = {
  'inter.woff2': '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  'barlow.woff2': '@fontsource/barlow-condensed/files/barlow-condensed-latin-800-italic.woff2',
  'inter-license.txt': '@fontsource-variable/inter/LICENSE',
  'barlow-license.txt': '@fontsource/barlow-condensed/LICENSE',
  'lucide-license.txt': 'lucide/LICENSE'
};
for (const [name, source] of Object.entries(assets)) {
  copyFileSync('node_modules/' + source, 'ui-build/' + name);
}
