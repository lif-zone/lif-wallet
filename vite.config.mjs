// vite.config.mjs - the wallet under vite (npm run dev), without the lif
// kernel
// What vite does not know is rewritten to what it does:
// - import.meta.resolve('./file'): vite build does not follow it. Becomes
//   the new URL() form, which it does follow (and bundles a worker)
// - import x from './file.css' with {type: 'css'}: becomes the css as text
//   (?inline) put in a style sheet, so x is a style sheet as it should be
// Quotes may be ' " or `, spaces and line breaks are free, and the file
// name must be written out.
const sp = '\\s*';
const resolve_re = new RegExp('import\\.meta\\.resolve\\('+sp
  +'([\'"`])(\\.[^\'"`$]+)\\1'+sp+'\\)', 'g');
const worker_re = new RegExp('new\\s+Worker\\('+sp
  +'import\\.meta\\.resolve\\([^)]*\\)', 'g');
const css_re = new RegExp('import\\s+([\\w$]+)\\s+from'+sp
  +'([\'"])([^\'"]+\\.css)\\2'+sp+'with'+sp+'\\{'+sp+'([\'"]?)type\\4'+sp+':'
  +sp+'([\'"])css\\5'+sp+',?'+sp+'\\}'+sp+';?', 'g');
const url = file=>'new URL('+JSON.stringify(file)+', import.meta.url)';
const lif_transform = code=>code
  .replace(worker_re, m=>m.replace(resolve_re, (m, _q, file)=>url(file)))
  .replace(resolve_re, (m, _q, file)=>url(file)+'.href')
  .replace(css_re, (m, name, _q, file)=>'import '+name+'_css from '
    +JSON.stringify(file+'?inline')+'; const '+name+' = new CSSStyleSheet(); '
    +name+'.replaceSync('+name+'_css);');
const lif_plugin = {
  name: 'lif',
  enforce: 'pre',
  transform(code){
    if (/import\.meta\.resolve\(|\.css['"]\s*with\s*\{/.test(code))
      return lif_transform(code);
  },
};
export default {
  plugins: [lif_plugin],
  // node modules that the kernel gives by itself
  resolve: {alias: {events: 'lif-kernel/events'}},
  // keepNames: lif-kernel code breaks when its class names are shortened
  build: {target: 'esnext', rolldownOptions: {output: {keepNames: true}}},
  worker: {format: 'es'},
};
