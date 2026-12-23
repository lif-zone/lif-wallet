// vite.config.mjs - the wallet under vite (npm run dev), without the lif
// kernel. The lif network is reached through a lif site.
const proxy = {'/.lif.net': {target: 'https://pub.site', ws: true,
  changeOrigin: true}};
// What vite does not know is rewritten to what it does:
// - import.meta.resolve('./file'): vite build does not follow it. Becomes
//   the new URL() form, which it does follow (and bundles a worker)
// - import x from './file.css' with {type: 'css'}: becomes the css as text
//   (?inline) put in a style sheet, so x is a style sheet as it should be
const lif_plugin = {
  name: 'lif',
  enforce: 'pre',
  transform(code){
    if (!/import\.meta\.resolve\(|with \{type: 'css'\}/.test(code))
      return;
    return code.replace(/new Worker\(import\.meta\.resolve\(('\.[^']+')\)/g,
      'new Worker(new URL($1, import.meta.url)')
    .replace(/import\.meta\.resolve\(('\.[^']+')\)/g,
      'new URL($1, import.meta.url).href')
    .replace(/import (\w+) from '([^']+\.css)' with \{type: 'css'\};/g,
      "import $1_css from '$2?inline'; const $1 = new CSSStyleSheet(); "
      +'$1.replaceSync($1_css);');
  },
};
export default {
  plugins: [lif_plugin],
  // node modules that the kernel gives by itself
  resolve: {alias: {events: 'lif-kernel/events'}},
  // keepNames: lif-kernel code breaks when its class names are shortened
  build: {target: 'esnext', rolldownOptions: {output: {keepNames: true}}},
  worker: {format: 'es'},
  server: {proxy},
  preview: {proxy},
};
