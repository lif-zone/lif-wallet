// domain_src.js - the website source of a domain (Get Domain Name): from
// what the user types to the hints, the checks, the messages and the value
// that is stored. No UI here.
import {T_npm_parse} from 'lif-kernel/lpm';
import {lif_fetch} from 'lif-kernel/lif_fetch';

// The kinds of source that have a hint and checks. A source of another kind
// that the parser accepts is stored as it is, with no check.
// git: its rest is user/project. redirect: stored as a redirect.
export const src_kinds = [
  {prefix: 'npm:', example: 'npm:my-package'},
  {prefix: 'git://github.com/', git: true,
    example: 'git://github.com/my-user/my-project'},
  {prefix: 'git://gitlab.com/', git: true,
    example: 'git://gitlab.com/my-user/my-project'},
  {prefix: 'github:', git: true, example: 'github:my-user/my-project'},
  {prefix: 'gitlab:', git: true, example: 'gitlab:my-user/my-project'},
  {prefix: 'https://', redirect: true, example: 'https://my-website.com'},
  {prefix: 'http://', redirect: true, hidden: true},
];
// a repository with no website exists when one of these files is found
const repo_files = ['README.md', 'index.js'];
// the example webapp, offered while a git prefix is typed
const example = {text: 'See example webapp lif-basic',
  value: 'github:lif-zone/lif-basic',
  url: 'https://github.com/lif-zone/lif-basic'};
// the file types the kernel runs as an app
const app_exts = ['html', 'js', 'jsx', 'ts', 'tsx'];

// the kind of a source: its prefix and at least one more letter
const src_kind = text=>src_kinds.find(k=>
  text.startsWith(k.prefix) && text!=k.prefix);

// A source by the parser. {error}: refused. {check}: accepted, and its
// package can be looked up with src_check().
function webapp_parse(webapp){
  let kind = src_kind(webapp);
  let rest = kind && webapp.slice(kind.prefix.length);
  if (kind?.git && !/^[^\/]+\/[^\/]/.test(rest))
    return {error: 'Missing repository name'};
  if (!/^[^\/]*:/.test(webapp))
    return {error: 'Missing prefix, such as npm:'};
  try {
    T_npm_parse(webapp);
  } catch(e){
    return {error: e?.message || ''+e};
  }
  return {check: kind && !kind.redirect ? webapp : undefined};
}

const redirect_info = (host, to)=>'Redirect https://'+host+' -> '+to;

// a redirect to the page of a repository: its webapp may be what was meant
function repo_suggest(text){
  let m = text.match(/^https:\/\/(github|gitlab)\.com\/([^\/]+\/[^\/?#]+?)\/?$/);
  if (!m)
    return;
  let value = m[1]+':'+m[2];
  return {text: 'Did you mean '+value+' webapp?', value};
}

// text starting with '{': the value itself, as JSON
function src_parse_json(text, host){
  let val;
  try {
    val = JSON.parse(text);
  } catch(e){
    return {json: true, error: 'Invalid JSON: '+e.message};
  }
  let src = {json: true, val};
  if (val.redirect)
    return {...src, info: redirect_info(host, val.redirect)};
  if (!val.webapp && val.message)
    return {...src, info: 'https://'+host+' shows: '+val.message};
  if (!val.webapp)
    return {...src, warn: 'Missing "webapp", "redirect" or "message"'};
  if (typeof val.webapp!='string')
    return src;
  let {error, check} = webapp_parse(val.webapp);
  return {...src, warn: error, check};
}

// What the user typed, with no network. host: the domain being registered.
// Returns:
// hints, typed: the kinds that still fit the text, and how many of their
//   letters were typed
// json: the text is the value itself
// val: the value to store. Missing: the text cannot be registered
// error: why it cannot be registered
// info: what the domain will do
// note: a suggestion
// suggest: {text, value, url}: a line to click, that changes the text to
//   value, and opens url if it has one
// warn: registered only after a question
// check: the source to look up with src_check()
export function src_parse(text, host){
  let all = src_kinds.filter(k=>!k.hidden);
  if (!text)
    return {hints: all, typed: 0};
  if (text[0]=='{')
    return src_parse_json(text, host);
  let kind = src_kind(text);
  let hints = all.filter(k=>k.prefix.startsWith(text));
  if (!kind && hints.length)
    return {hints, typed: text.length,
      suggest: hints.every(k=>k.git) && example};
  let {error, check} = webapp_parse(text);
  if (error)
    return {error};
  if (kind?.redirect){
    return {val: {redirect: text}, info: redirect_info(host, text),
      note: text.startsWith('http:') &&
      'We suggest https:// instead of http://',
      suggest: repo_suggest(text)};
  }
  return {val: {webapp: text}, check};
}

// Only a 404 means the file is missing.
async function lfile_get(lfile){
  let res = await lif_fetch('/.lif/'+lfile);
  if (res.status==404)
    return;
  if (!res.ok){
    let text = (await res.text()).slice(0, 100);
    throw Error('HTTP '+res.status+' for '+lfile+': '+text);
  }
  return res;
}

// whether a repository exists
async function repo_exists(lmod){
  let found = await Promise.all(repo_files.map(file=>
    lfile_get(lmod+'/'+file)));
  return found.some(Boolean);
}

// The value of a static website: a source with an index.html and no webapp
// in its package.json. The patch gives it a package.json that runs
// index.html and serves its files from the root of the domain.
function static_val(webapp, lmod){
  return {webapp: {lif: {webapp, patches: {['lif:'+lmod]: {'./package.json':
    {json: {lif: {webapp: './index.html', web_exports: {'./*': './*'}}}},
  }}}}};
}

function git_links(l, file){
  let url = 'https://'+l.host+'/'+l.name;
  let base = url+(l.host=='gitlab.com' ? '/-' : '');
  let dir = l.submod.slice(0, -1);
  let path = (l.ver.slice(1)||'HEAD')+dir;
  return {
    repo: {text: url+l.ver+dir, url: l.ver||dir ? base+'/tree/'+path : url},
    file: {text: file, url: base+'/blob/'+path+'/'+file},
  };
}

// Looks up a source, with the lookup of the kernel itself. What it is:
// - a file given in it, or the webapp of its package.json: an app
// - else its index.html: a static website (not when no_static)
// - else: no website. The main of a package is a module, not a website.
// Returns {ok: text} with repo and file links for Git, or val for a static
// website. On failure: {warn: text, link: its package.json}.
export async function src_check(webapp, no_static){
  try {
    return await src_lookup(webapp, no_static);
  } catch(e){
    return {warn: 'Cannot check '+webapp+': '+(e?.message || ''+e)};
  }
}

async function src_lookup(webapp, no_static){
  let l = T_npm_parse(webapp);
  let id = l.lmod.slice(4);
  let name = l.reg=='npm' ? 'npm package '+id : 'repository '+id;
  let pkg, link;
  let res = await lfile_get(l.lmod+'/package.json');
  if (res){
    let text = await res.text();
    // the page of its package.json
    let ver = l.reg=='npm' && !id.slice(1).includes('@') &&
      text.match(/"version":\s*"([^"]+)"/)?.[1];
    link = l.reg=='npm' ? 'https://app.unpkg.com/'+id+(ver ? '@'+ver : '')
      +'/files/package.json' : git_links(l, 'package.json').file.url;
    try {
      pkg = JSON.parse(text);
    } catch(e){
      return {warn: 'Invalid package.json of '+name, link};
    }
  } else if (l.reg=='npm')
    return {warn: name+' not found'};
  let entry = l.path.slice(1) || pkg?.lif?.webapp || pkg?.webapp;
  if (entry){
    if (typeof entry!='string')
      return {warn: 'Invalid webapp in package.json of '+name, link};
    entry = entry.replace(/^(\.\/)+/, '');
    if (!app_exts.includes(entry.split('.').pop())){
      return {warn: name+': '+entry+' is not one of '+app_exts.join(', '),
        link};
    }
    if (!await lfile_get(l.lmod+'/'+entry))
      return {warn: name+': '+entry+' not found', link};
    if (l.reg=='git')
      return {ok: 'repository', ...git_links(l, entry)};
    return {ok: name+(pkg?.version ? ' '+pkg.version : '')+': '+entry};
  }
  if (await lfile_get(l.lmod+'/index.html')){
    if (no_static)
      return {warn: 'No webapp in package.json of '+name, link};
    return {ok: 'Static website: index.html of '+name,
      val: static_val(webapp, l.lmod)};
  }
  if (pkg || await repo_exists(l.lmod)){
    return {warn: 'No webapp in package.json and no index.html in '+name,
      link};
  }
  return {warn: name+' not found'};
}

// The value to store. src: the src_parse() of the text. check: the
// src_check() of src.check, when it has one.
export function src_val(src, check){
  return check?.val || src.val;
}

// The problem to ask about before registering a source that can be
// registered, if it has one.
export function src_warn(text, src, check){
  let warn = src.warn || check?.warn;
  return warn && 'Website source error: '+text+': '+warn+'.';
}
