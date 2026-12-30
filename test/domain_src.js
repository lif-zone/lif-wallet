import assert from 'node:assert/strict';
import {mock} from 'node:test';

describe('domain source', ()=>{
  const webapp = 'github:lif-zone/lif@br_lif';
  const root = '/.lif/git/github.com/lif-zone/lif@br_lif/';
  let src_parse, src_check, src_val, src_warn;
  before(async()=>{
    // lif_fetch uses fetch in a page booted by LIF.
    let lif = globalThis.$lif;
    try {
      globalThis.$lif = {boot: {}};
      ({src_parse, src_check, src_val, src_warn} = await import('../domain_src.js'));
    } finally {
      if (lif===undefined)
        delete globalThis.$lif;
      else
        globalThis.$lif = lif;
    }
  });
  afterEach(()=>mock.reset());
  it('looks up the same branch with @ and #', async()=>{
    let urls = [];
    let entry = 'pkg/www/lif/main.jsx';
    let repo = 'https://github.com/lif-zone/lif';
    mock.method(globalThis, 'fetch', async url=>{
      urls.push(url);
      return url.endsWith('/package.json') ?
        Response.json({version: '0.1.0', lif: {webapp: './'+entry}}) : new Response('');
    });
    let t = async text=>{
      let src = src_parse(text);
      let check = await src_check(src.check);
      assert.equal(check.ok, 'repository');
      assert.deepEqual(check.repo, {text: repo+'@br_lif', url: repo+'/tree/br_lif'});
      assert.deepEqual(check.file, {text: entry, url: repo+'/blob/br_lif/'+entry});
      assert.deepEqual(urls.splice(0), [root+'package.json', root+entry]);
      assert.deepEqual(src_val(src, check), {webapp: text});
      assert.equal(src_warn(text, src, check), undefined);
    };
    await t(webapp);
    await t('github:lif-zone/lif#br_lif');
  });
  it('shows parse errors and warns on lookup failures', async()=>{
    let bad = 'github:lif-zone/lif@main#dev';
    assert.ok(src_parse(bad).error);
    assert.ok((await src_check(bad)).warn);
    let src = src_parse(webapp);
    let t = async(fetch, error)=>{
      let stub = mock.method(globalThis, 'fetch', fetch);
      let check = await src_check(webapp);
      stub.mock.restore();
      assert.match(check.warn, error);
      assert.ok(src_warn(webapp, src, check));
      assert.deepEqual(src_val(src, check), {webapp});
    };
    await t(async()=>{ throw Error('offline'); }, /offline/);
    await t(async()=>{ throw 'unavailable'; }, /unavailable/);
    await t(async()=>new Response('assert FAIL', {status: 500}), /500.*assert FAIL/);
    await t(async()=>Response.json({lif: {webapp: {}}}), /Invalid webapp/);
    await t(async url=>url.endsWith('/package.json') ?
      Response.json({webapp: 'main.js'}) :
      new Response('assert FAIL', {status: 500}), /500.*assert FAIL/);
  });
  it('links to package.json on the selected branch', async()=>{
    mock.method(globalThis, 'fetch', async()=>new Response('invalid JSON'));
    let check = await src_check(webapp);
    assert.match(check.warn, /Invalid package.json/);
    assert.equal(check.link, 'https://github.com/lif-zone/lif/blob/br_lif/package.json');
  });
});
