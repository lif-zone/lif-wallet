// wallet.jsx - bright wallet - BTC, LIF, multi-wallet support
import React, {useState, useEffect, useMemo, useRef, createContext,
  useContext, useCallback, useSyncExternalStore,
} from 'react';
import {createPortal} from 'react-dom';
import * as bitcoin from 'bitcoinjs-lib';
import * as bip39 from 'bip39';
import etask from 'lif-kernel/etask';
import {OE, OV, OA, ewait, esleep, CE, CEL, json, assert, str}
  from 'lif-kernel/util';
import {ipc_postmessage} from 'lif-kernel/rpc';
const {split_ws} = str;
import {settings_get, settings_save, settings_cs_fetch,
  wallet_db_init, wallet_fetch, wallet_subscribe,
  wallet_add, wallet_del, wallet_update, wallets_get, wallet_get,
  wallets_ver, wallets_on_change,
  hd_wallet, hd_path_def, hd_root, hd_xpub, hd_addr, addr_valid,
  _el, tx_send, tx_send_unsigned, psbt_sign, psbt_finalize, wallet_tx_send,
  wallet_mempool_del,
  kv_tx_send, kv_tx_edit, kv_tx_add,
  wallet_cache_clear, wallet_bal, wallet_locate_addr, wallet_locate_txid,
  kv_is_dns, LIF_SERVER_DEF, lif_server_get, lif_server_set,
  buf_to_hex, db_clear_all, parse_xpub, parse_xkey, xpub_derive_addr,
  sign_message, verify_message,
} from './wallet_db.js';
import {src_parse, src_check, src_val, src_warn} from './domain_src.js';
import {domain_name_valid} from './domain_name.js';
import {login_message, login_parse, wallet_response_url} from './login.js';
import {mine_stats_calc, mine_stats_calc_default} from './mine.js';
import {mine_solo, mine_instant, mine_instant_pool, mine_slave_set,
  } from './mine_pool.js';

await wallet_db_init();
const settings = settings_get();
settings_cs_fetch(); // async in background
mine_slave_set(settings.ls.mine_slave||'');

const LIF_DOMAINS = ['pub.site', 'lif.site', 'bright.life'];
// Amount display mode
const Amount_context = createContext(null);
function Amount_provider({children}){
  const [mode, setMode] = useState(()=>settings.ls.amount||'usd');
  const set_mode = m=>{
    settings.ls.amount = m;
    settings_save();
    setMode(m);
  };
  return (
    <Amount_context.Provider value={{mode, set_mode}}>
      {children}
    </Amount_context.Provider>
  );
}

// Modal
const Modal_context = createContext(null);
function Modal_provider({children}){
  const [modal, setModal] = useState(null);
  const alert = useCallback(async(msg)=>{
    let wait = ewait();
    setModal({msg, resolve: ()=>wait.return()});
    await wait;
  }, []);
  // an unexpected throw (a bug) of a critical action: shown
  const error = err=>alert(<>Unexpected error.
    <div className="mt8 small muted">Details: {err.message}</div></>);
  // a question: true when answered with the ok button
  const confirm = useCallback(async(msg, ok_text)=>{
    let wait = ewait();
    setModal({msg, ok_text, resolve: ok=>wait.return(ok)});
    return await wait;
  }, []);
  const close = ok=>{ modal?.resolve(ok===true); setModal(null); };
  return (
    <Modal_context.Provider value={{alert, error, confirm}}>
      {children}
      {modal && (
        <div onClick={close}
          className="modal_back">
          <div onClick={e=>e.stopPropagation()}
            className="modal_box">
            <button onClick={close}
              className="modal_close">
              ✕
            </button>
            <div className="modal_msg">{modal.msg}</div>
            {modal.ok_text ?
              <div className="row mt16">
                <button onClick={close}>Cancel</button>
                <button onClick={()=>close(true)} className="btn_main">
                  {modal.ok_text}
                </button>
              </div> :
              <button onClick={close} className="mt16 btn_main">OK</button>}
          </div>
        </div>
      )}
    </Modal_context.Provider>
  );
}
function useModal(){ return useContext(Modal_context); }

// Ensure at least one LIF wallet exists
// a wallet without keys: it cannot sign
const wallet_is_watch = w=>w.ls.type=='watch' || w.ls.type=='zpub';

function ensure_lif_wallet(){
  const all = OV(wallets_get());
  if (all.some(w=>w.ls.network=='lif' && !wallet_is_watch(w)))
    return;
  const mnemonic = bip39.generateMnemonic();
  const id = Date.now().toString();
  wallet_add({id, name: 'My first LIF wallet', network: 'lif', mnemonic,
    passphrase: '', derivPath: null});
}

// Select the best LIF wallet (highest balance)
function select_lif_wallet(){
  const lif = OV(wallets_get()).filter(w=>w.ls.network=='lif' &&
    !wallet_is_watch(w));
  if (lif.length<=1)
    return lif[0]?.ls.id;
  let best = lif.reduce((a, b)=>
    (b.c.confirmed||0)>(a.c.confirmed||0) ? b : a);
  if ((best.c.confirmed||0)>0)
    return best.ls.id;
  best = lif.reduce((a, b)=>
    (b.c.unconfirmed||0)>(a.c.unconfirmed||0) ? b : a);
  if ((best.c.unconfirmed||0)>0)
    return best.ls.id;
  return lif[0].ls.id;
}

// Mining Context
const Mining_ctx = createContext(null);
function useMining(){
  const [state, setState] = useState({});
  const handles = useRef({});
  const [pool_state, setPoolState] = useState({});
  const pool_handles = useRef({});
  const pool_toggle = (wallet)=>{
    const id = wallet.ls.id;
    const h = pool_handles.current[id];
    if (h?.runningRef.current){
      h.runningRef.current = false;
      h.et?.return();
      clearInterval(h.intervalId);
      delete pool_handles.current[id];
      setPoolState(s=>{
        OA(s[id], {on: false, status: null});
        return {...s};
      });
      return;
    }
    const runningRef = {current: true};
    const blockStart = Date.now();
    const intervalId = setInterval(()=>{
      setPoolState(s=>{
        if (!s[id]?.on)
          return s;
        s[id].elapsed = Math.floor((Date.now()-blockStart)/1000);
        return {...s};
      });
    }, 1000);
    pool_handles.current[id] = {runningRef, blockStart, intervalId};
    const reward_share = 0.5;
    let cur_stats = {};
    setPoolState(s=>{
      OA(s[id], {on: true, stats: cur_stats, elapsed: 0, status: null});
      return {...s};
    });
    const target = target_get();
    const et = etask(function*(){
      while (runningRef.current){
        const mine_et = mine_instant_pool({wallet, reward_share, target});
        mine_et.on('status', status=>{
          setPoolState(s=>{
            mine_status_set(s[id], status);
            return {...s};
          });
        });
        mine_et.on('update', up=>{
          let st = {...cur_stats, ...up, ...mine_stats_calc(up)};
          st.earn_hour = Math.floor((st.earn_hour||0)*(1-reward_share));
          cur_stats = st;
          setPoolState(s=>{ s[id].stats = {...cur_stats}; return {...s}; });
        });
        mine_et.on('pay', pay=>{ console.log('payout', pay); });
        mine_et.on('win', win=>{
          console.log('win', win);
          if (win.height)
            cur_stats = {...cur_stats, win_n: (cur_stats.win_n||0)+1};
          setPoolState(s=>{ s[id].stats = {...cur_stats}; return {...s}; });
        });
        try {
          yield mine_et;
        } catch(err){ CEL(err); }
        yield esleep(1000);
      }
      clearInterval(pool_handles.current[id]?.intervalId);
      delete pool_handles.current[id];
      setPoolState(s=>{ s[id].on = false; return {...s}; });
    });
    pool_handles.current[id].et = et;
  };
  const toggle = (wallet, mode='instant')=>{
    const id = wallet.ls.id;
    const h = handles.current[id];
    if (h?.runningRef.current){
      h.runningRef.current = false;
      h.et?.return();
      clearInterval(h.intervalId);
      delete handles.current[id];
      setState(s=>{
        OA(s[id], {on: false, status: null});
        return {...s};
      });
      return;
    }
    const runningRef = {current: true};
    const blockStart = Date.now();
    const intervalId = setInterval(()=>{
      setState(s=>{
        if (!s[id]?.on)
          return s;
        s[id].elapsed = Math.floor((Date.now()-blockStart)/1000);
        return {...s};
      });
    }, 1000);
    handles.current[id] = {runningRef, blockStart, intervalId};
    let prev = state[id] || {};
    let cur_stats = prev.stats_by_mode?.[mode] || {win_n: 0, win_v: 0};
    setState(s=>{
      s[id] = {...prev, on: true, mode, stats: cur_stats, elapsed: 0,
        stats_by_mode: {...(prev.stats_by_mode||{}), [mode]: cur_stats}};
      return {...s};
    });
    const {netconf} = wallet;
    const target = target_get();
    const et = etask(function*(){
      while (runningRef.current){
        let saddr = wallet.c.receiveAddress;
        let mine_et;
        if (mode=='instant')
          mine_et = mine_instant({wallet, saddr, target});
        else
          mine_et = mine_solo({netconf, saddr, target});
        mine_et.on('status', status=>{
          setState(s=>{
            mine_status_set(s[id], status);
            return {...s};
          });
        });
        function save_stats(){
          setState(s=>{
            s[id].stats = {...cur_stats};
            s[id].stats_by_mode = {...(s[id].stats_by_mode||{}),
              [mode]: {...cur_stats}};
            return {...s};
          });
        }
        mine_et.on('update', up=>{
          cur_stats = {...cur_stats, ...up, ...mine_stats_calc(up)};
          save_stats();
        });
        let ret;
        try {
          ret = yield mine_et;
        } catch(err){ CEL(err);
          ret = {error: ''+err};
        }
        if (mode=='instant' && ret.tx){
          cur_stats.win_n++;
          cur_stats.win_v += ret.reward_net;
        }
        if (mode=='solo' && ret?.height){
          cur_stats.win_n++;
          cur_stats.win_v += ret.reward;
        }
        // a win used the address: update the wallet in the background, so
        // the next rounds mine to a fresh one. The round right after the
        // win may still start on the same address.
        if (ret?.tx || ret?.height){
          (async()=>{
            try {
              await wallet_fetch(wallet, true);
            } catch(e){
              console.error('wallet update after a win failed: '+e);
            }
          })();
        }
        save_stats();
        yield esleep(1000);
      }
      clearInterval(handles.current[id]?.intervalId);
      delete handles.current[id];
      setState(s=>{ s[id].on = false; return {...s}; });
    });
    handles.current[id].et = et;
  };
  useEffect(()=>()=>{
    for (const h of OV(handles.current)){
      h.runningRef.current = false;
      h.et?.return();
      clearInterval(h.intervalId);
    }
    for (const h of OV(pool_handles.current)){
      h.runningRef.current = false;
      h.et?.return();
      clearInterval(h.intervalId);
    }
  }, []);
  return {state, toggle, pool_state, pool_toggle};
}

// Main App
// Wallets
// the wallets, read again when one is added, changed or deleted
function useWallets(){
  useSyncExternalStore(wallets_on_change, wallets_ver);
  return wallets_get();
}

function wallet_set(wallet, changes){
  OA(wallet.ls, changes);
  wallet_update(wallet.ls.id);
}

// Navigation
// path: the screens from home to the current one: [{name, args}].
// args.wallet_id, the wallet of a screen, is carried on to the next screen.
// The browser history has one entry per screen of the path, so the Back of
// the browser is the Back of the header.
function path_init(){
  ensure_lif_wallet();
  let path = [{name: 'home', args: {}}];
  let params = new URL(location.href).searchParams;
  // /get_domain?domain=NAME&webapp=SRC and /mine
  let page = location.pathname.split('/').pop();
  let get_domain = page=='get_domain';
  // /login?method=&params=&return=: a request of a site (login.js)
  if (page=='login')
    return [...path, {name: 'login', args: {search: location.search}}];
  let name = params.get('screen'), wallet_id = params.get('wallet');
  if (get_domain || page=='mine'){
    wallet_id = select_lif_wallet();
    name = get_domain ? 'wallet_get_domain' : 'wallet_mine';
  } else if (!screens[name] || screens_args.includes(name) ||
    !wallet_get(wallet_id)==!screens_no_wallet.includes(name) ||
    screens_sign.includes(name) && wallet_is_watch(wallet_get(wallet_id)))
    return path;
  if (wallet_id)
    path.push({name: 'wallet_info', args: {wallet_id}});
  if (name==path[path.length-1].name)
    return path;
  // webapp: the website source the domain is asked for
  path.push({name, args: get_domain ? {wallet_id,
    domain: params.get('domain')||'', webapp: params.get('webapp')||''} :
    {wallet_id}});
  return path;
}

// the url of a path: of its last screen that a url can tell (a screen
// name and a wallet). A screen of a transaction, a coin or a domain has
// the url of its wallet
function path_url(path){
  let {name, args} = path.findLast(p=>p.args.domain!=null ||
    Object.keys(p.args).every(k=>k=='wallet_id'));
  let q = new URLSearchParams();
  // the app is at the path before /get_domain or /mine
  let url = location.pathname.replace(/\/(get_domain|mine|login)$/, '/');
  if (path.at(-1).name=='login')
    return url.replace(/[^\/]*$/, 'login')+path.at(-1).args.search;
  if (args.domain!=null){
    url = url.replace(/[^\/]*$/, 'get_domain');
    if (args.domain)
      q.set('domain', args.domain);
    if (args.webapp)
      q.set('webapp', args.webapp);
  } else if (name!='home'){
    q.set('screen', name);
    if (args.wallet_id)
      q.set('wallet', args.wallet_id);
  }
  q = q.toString();
  return url+(q ? '?'+q : '');
}

// the path of each history entry of this page load, by history.state.nav
const nav_paths = {}, nav_load = Date.now();
let nav_n = 0;
function history_set(fn, path){
  let nav = nav_load+'-'+(++nav_n);
  nav_paths[nav] = path;
  history[fn]({nav}, '', path_url(path));
}

function useNav(){
  const [path, set_path] = useState(path_init);
  const path_ref = useRef(path);
  const show = path=>{
    path_ref.current = path;
    set_path(path);
  };
  useEffect(()=>{
    for (let i=1; i<=path.length; i++)
      history_set(i==1 ? 'replaceState' : 'pushState', path.slice(0, i));
    // Back/Forward of the browser. An entry of before a reload: by its url
    let on_pop = e=>{
      let path = nav_paths[e.state?.nav];
      if (!path)
        history_set('replaceState', path = path_init());
      show(path);
    };
    window.addEventListener('popstate', on_pop);
    return ()=>window.removeEventListener('popstate', on_pop);
  }, []);
  const next = (path, name, args)=>
    [...path, {name, args: {wallet_id: path.at(-1)?.args.wallet_id, ...args}}];
  const nav = useMemo(()=>({
    // open a screen. One that is already on the path: return to it
    go(name, args){
      let path = path_ref.current, i = path.findIndex(p=>p.name==name);
      if (i==path.length-1)
        return;
      if (i>=0)
        return void history.go(i+1-path.length);
      history_set('pushState', path = next(path, name, args));
      show(path);
    },
    // open a screen in place of the current one
    replace(name, args){
      let path = path_ref.current;
      history_set('replaceState',
        path = next(path.slice(0, -1), name, args));
      show(path);
    },
    back(){
      if (path_ref.current.length>1)
        history.back();
    },
    home(){
      nav.go('home');
    },
  }), []);
  return {nav, path};
}

// the buttons of a screen that are shown in the header
const Header_ctx = createContext(null);
function Header_buttons({children}){
  const el = useContext(Header_ctx);
  return el && createPortal(children, el);
}

function BrightWallet(){
  const {nav, path} = useNav();
  const [header_el, set_header_el] = useState(null);
  const mining = useMining();
  useWallets();
  const {name, args} = path[path.length-1];
  const wallet = wallet_get(args.wallet_id);
  const Cur_screen = screens[name];
  return (
    <Mining_ctx.Provider value={mining}>
    <Header_ctx.Provider value={header_el}>
    <div className="app">
      <div className="header">
        <div className="row center">
          {name!='home' &&
            <button onClick={nav.back}>← Back</button>
          }
          <h1 className="title" onClick={nav.home}>
            {wallet
              ? <Coin_icon netconf={wallet.netconf} size={32} />
              : <img src={import.meta.resolve('./bright.ico')}
                  className="icon32" />}
            {wallet ? wallet.ls.name : 'LIF Wallet'}
          </h1>
        </div>
        <div className="row" ref={set_header_el} />
      </div>
      {(wallet || !args.wallet_id) &&
        <Cur_screen key={path.length} nav={nav} wallet={wallet} {...args} />}
    </div>
    </Header_ctx.Provider>
    </Mining_ctx.Provider>
  );
}

// Home Screen
function Home_screen({nav}){
  const wallets = useWallets();
  const [refresh, set_refresh] = useState(0);
  const refresh_all = ()=>{
    for (let w of OV(wallets))
      w._refresh = true;
    set_refresh(t=>t+1);
  };
  return (
    <div>
      <Header_buttons>
        <button onClick={refresh_all} title="Refresh"
          className="btn_round">↻</button>
        <button onClick={()=>nav.go('settings')} title="Settings"
          className="btn_round">⚙</button>
      </Header_buttons>
      <div className="cards mt16">
        {OV(wallets).map(wallet=>(
          <Wallet_card
            key={wallet.ls.id+'-'+refresh}
            wallet={wallet}
            onClick={()=>nav.go('wallet_info', {wallet_id: wallet.ls.id})}
            onMine={()=>nav.go('wallet_mine', {wallet_id: wallet.ls.id})}
            onMinePool={()=>nav.go('wallet_mine_pool',
              {wallet_id: wallet.ls.id})}
          />
        ))}
        <div className="card card_new" onClick={()=>nav.go('wallet_add')}>
          <div>
            <div className="plus">+</div>
            <div className="mt4 small">New Wallet</div>
          </div>
        </div>
      </div>
    </div>
  );
}

// Wallet Card (summary box on home screen)
// Coin Icon
// the round icon of the coin of a network: B for Bitcoin, L for Lifcoin
// (also their testnets)
const coin_icons = {
  btc: import.meta.resolve('./coin_btc.svg'),
  lif: import.meta.resolve('./coin_lif.svg'),
};
function Coin_icon({netconf, size=20}){
  let src = /BTC$/.test(netconf.symbol) ? coin_icons.btc : coin_icons.lif;
  return <img src={src} alt={netconf.symbol}
    className="noshrink" style={{width: size, height: size}} />;
}

function Wallet_card({wallet, onClick, onMine, onMinePool}){
  const {netconf} = wallet;
  const [balance, setBalance] = useState(wallet.c.balance);
  const [txCount, setTxCount] = useState(wallet.c.transactions.length);
  const [keysOwned, setKeysOwned] = useState(wallet.c.ownedKeys.length);
  const [connErr, setConnErr] = useState(false);
  const is_valid = wallet_is_watch(wallet)
    || bip39.validateMnemonic(wallet.ls.mnemonic);

  const fetch_update = ()=>{
    setBalance(wallet.c.balance);
    setTxCount(wallet.c.transactions.length);
    setKeysOwned(wallet.c.ownedKeys.length);
  };
  useEffect(()=>{
    if (!is_valid)
      return;
    (async()=>{
      try {
        await wallet_fetch(wallet);
        fetch_update();
      } catch(e){
        console.error('Wallet_card fetch error:', e);
        setConnErr(true);
      }
    })();
  }, [wallet.ls.id, wallet.ls.network, netconf.electrum]);

  if (!is_valid){
    return (
      <div className="card err" onClick={onClick}>
        <p>Invalid wallet</p>
      </div>
    );
  }

  const symbol = netconf.symbol;
  const label = wallet.ls.name;
  const is_watch = wallet_is_watch(wallet);
  return (
    <div className="card" onClick={onClick}>
      <div className="row center bold">
        <Coin_icon netconf={netconf} />
        <span>
          {label}
          {is_watch && <span className="ml4 small muted">watch-only</span>}
        </span>
      </div>
      <div className="mt8">
        {connErr ? (
          <span className="small err">Connection error</span>
        ) : (
          <>
            <div className="bold">
              <Amount sat={balance} symbol={symbol} signed />
            </div>
            <div className="small muted">
              {txCount ? ''+txCount+' TXs' : 'No transactions'}
            </div>
            {keysOwned > 0 && (
              <div className="small muted">
                {keysOwned} {keysOwned===1?'Name':'Names'}
              </div>
            )}
          </>
        )}
      </div>
      {!is_watch && (
        <div className="row mt8" onClick={e=>e.stopPropagation()}>
          <Mine_on wallet={wallet} onMine={onMine} />
          <Mine_pool_on wallet={wallet} onMinePool={onMinePool} />
        </div>
      )}
    </div>
  );
}

// Add Wallet Screen
// QR scan with the camera: on_code(text) gets the first code found
function useQrScan(on_code){
  const modal = useModal();
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const stop = ()=>{
    streamRef.current?.getTracks().forEach(t=>t.stop());
    streamRef.current = null;
    setScanning(false);
  };
  const start = async()=>{
    if (!window.BarcodeDetector){
      return void await modal.alert(
        'QR scanning not supported in this browser');
    }
    try {
      streamRef.current = await navigator.mediaDevices.getUserMedia(
        {video: {facingMode: 'environment'}});
      setScanning(true);
    } catch(e){
      await modal.alert('Camera not available: '+e.message);
    }
  };
  useEffect(()=>{
    if (!scanning || !videoRef.current)
      return;
    videoRef.current.srcObject = streamRef.current;
    const detector = new window.BarcodeDetector({formats: ['qr_code']});
    let rafId;
    const scan = async()=>{
      try {
        const codes = await detector.detect(videoRef.current);
        if (codes.length){
          stop();
          return void on_code(codes[0].rawValue.trim());
        }
      } catch(e){}
      rafId = requestAnimationFrame(scan);
    };
    videoRef.current.onplay = ()=>{ rafId = requestAnimationFrame(scan); };
    return ()=>{ cancelAnimationFrame(rafId); };
  }, [scanning]);
  const video = scanning && (
    <div className="overlay">
      <video ref={videoRef} autoPlay playsInline className="scan_video" />
      <button onClick={stop} className="btn_overlay">Cancel</button>
    </div>
  );
  return {start, video};
}

function Wallet_add_screen({nav}){
  const wallets = useWallets();
  // the new wallet takes the place of this screen on the path
  const onAdd = w_ls=>{
    wallet_add(w_ls);
    nav.replace('wallet_info', {wallet_id: w_ls.id});
  };
  const [networkKey, setNetworkKey] = useState('lif');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const netconfs = settings.netconf;
  const [derivPath, setDerivPath] = useState(
    ()=>hd_path_def(netconfs['lif']));
  const [mnemonicInput, setMnemonicInput] = useState(bip39.generateMnemonic());
  const [xprivKey, setXprivKey] = useState('');
  const defaultName = (()=>{
    let max = 0;
    for (const w of OV(wallets)){
      const m = w.ls.name && w.ls.name.match(/^Wallet #(\d+)$/);
      if (m)
        max = Math.max(max, parseInt(m[1], 10));
    }
    return 'Wallet #'+(max+1);
  })();
  const [name, setName] = useState(defaultName);
  const [usePassphrase, setUsePassphrase] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const scan = useQrScan(val=>{
    let words = val.split(/\s+/);
    if ((words.length==12||words.length==24)
      && bip39.validateMnemonic(val.toLowerCase()))
    {
      setMnemonicInput(val.toLowerCase());
      setXprivKey('');
      return;
    }
    let xk = parse_xkey(val);
    if (xk){
      let nk = xk.net;
      setNetworkKey(nk);
      setDerivPath(hd_path_def(netconfs[nk]));
      if (xk.is_priv){
        setXprivKey(val);
        setMnemonicInput('');
      } else {
        setMnemonicInput(val);
        setXprivKey('');
      }
      return;
    }
    for (let [nk, nc] of OE(netconfs)){
      if (addr_valid(nc.network, val)){
        setNetworkKey(nk);
        setDerivPath(hd_path_def(nc));
        setMnemonicInput(val);
        setXprivKey('');
        return;
      }
    }
    setError('QR code not recognized');
  });
  const netconf = netconfs[networkKey];
  const bech = netconf.network.bech32 || 'bc';
  const is_lif = networkKey=='lif' || networkKey=='liftest';
  const pub_prefix = is_lif ? 'Lpub' : 'zpub';
  const addr_prefix = bech+'1...';
  const handleAdd = ()=>{
    setError('');
    const network = netconf.network;
    // xpriv wallet (from QR import)
    if (xprivKey){
      let xk = parse_xkey(xprivKey);
      if (!xk || !xk.is_priv)
        return void setError('Invalid extended private key');
      onAdd({id: Date.now().toString(), name: name.trim(),
        network: networkKey, xpriv: xprivKey, derivPath: 'm'});
      return;
    }
    let input = mnemonicInput.trim();
    if (!input)
      return void setError('Enter mnemonic words, XPUB, or address');
    // check if xpub
    let is_xpub = false;
    try {
      let node = parse_xpub(input, network);
      xpub_derive_addr(network, node, 0, 0);
      is_xpub = true;
    } catch(e){}
    if (is_xpub){
      onAdd({id: Date.now().toString(), name: name.trim(),
        network: networkKey, type: 'zpub', zpub: input});
      return;
    }
    // check if address(es)
    let lines = input.split(/[\n,]+/).map(s=>s.trim()).filter(Boolean);
    if (lines.length && lines.every(l=>addr_valid(network, l))){
      onAdd({id: Date.now().toString(), name: name.trim(),
        network: networkKey, type: 'watch', addresses: lines});
      return;
    }
    // HD wallet (mnemonic)
    let cleaned = input.toLowerCase();
    if (!bip39.validateMnemonic(cleaned))
      return void setError('Invalid mnemonic, XPUB, or address');
    let pp = usePassphrase ? passphrase : '';
    let dp = showAdvanced ? derivPath.trim() : null;
    try {
      hd_wallet(cleaned, networkKey, pp, dp);
    } catch(e){
      return void setError('Failed to derive wallet: '+e.message);
    }
    onAdd({id: Date.now().toString(), name: name.trim(), network: networkKey,
      mnemonic: cleaned, passphrase: pp, derivPath: dp});
  };
  return (
    <Screen title="Add Wallet">
      <div className="row">
        <button onClick={scan.start}
          className="row center">
          <img src={import.meta.resolve('./qrcode.svg')}
            className="icon16" />
          Import from QR Code
        </button>
        {!showAdvanced && !xprivKey &&
          <button onClick={()=>setShowAdvanced(true)}>Advanced</button>
        }
      </div>
      <Field label="Name:" value={name} onChange={setName}
        placeholder="My Wallet" />
      <div className="mt16">
        <label>Coin:</label>
        <div className="col mt4">
          {OE(netconfs).filter(([key])=>
            (settings.ls.devtools&&settings.ls.show_testnet) ||
            !netconfs[key].test).map(([key, netconf])=>(
            <label key={key} className="row center pointer">
              <input
                type="radio"
                name="network"
                value={key}
                checked={networkKey==key}
                onChange={()=>{
                  setNetworkKey(key);
                  setDerivPath(hd_path_def(netconf));
                }}
              />
              <Coin_icon netconf={netconf} />
              {netconf.symbol} {netconf.name}
            </label>
          ))}
        </div>
      </div>
      {!xprivKey && <>
        <Field label="Wallet secret 12 words - WRITE THIS DOWN ON PAPER:"
          value={mnemonicInput} onChange={setMnemonicInput} rows={4}
          placeholder={'Enter the 12 or 24 secret words of your wallet\nor enter '+pub_prefix+'... or '+addr_prefix+' for watch-only'} />
        <div className="mt16">
          <label className="row center pointer">
            <input
              type="checkbox"
              checked={usePassphrase}
              onChange={e=>setUsePassphrase(e.target.checked)}
            />
            Passphrase
          </label>
          {usePassphrase && (
            <input
              type="text"
              placeholder="Passphrase"
              value={passphrase}
              onChange={e=>setPassphrase(e.target.value)}
              className="field mt8"
            />
          )}
        </div>
        {showAdvanced && (
          <Field label="Derivation path:" value={derivPath}
            onChange={setDerivPath} mono />
        )}
      </>}
      {xprivKey && (
        <div className="mt16">
          <label>Extended private key (imported from QR):</label>
          <div className="hash_box mt8 small mono break_all">
            {xprivKey}
          </div>
          <button onClick={()=>{
              setXprivKey('');
              setMnemonicInput(bip39.generateMnemonic());
            }}
            className="mt8 small">
            Clear and use mnemonic instead
          </button>
        </div>
      )}
      {scan.video}
      {error && <p className="mt8 err">{error}</p>}
      <div className="row mt16">
        <button className="btn_main" onClick={handleAdd}>Add Wallet</button>
        <button onClick={nav.home}>Cancel</button>
      </div>
    </Screen>
  );
}

// a tx of the wallet's mempool that no server took yet
const tx_unsent = (wallet, tx)=>{
  const entry = wallet.ls.mempool?.[tx.tx_hash];
  return !!entry && !entry.received && !entry.broadcast;
};
// the state of a tx that is not in a block
const Tx_unconf = ({wallet, tx})=>tx_unsent(wallet, tx) ?
  <span className="err">not sent yet</span> :
  <span className="warn">unconfirmed</span>;
const kv_color = kstatus=>kstatus=='confirmed' ? 'var(--ok)' :
  kstatus=='receiving' ? 'var(--warn)' : 'var(--err)';

function Kv_line({kv_key, kv_val, color, fontSize=13, mt=0}){
  return (
    <div className="row" style={{marginTop: mt}}>
      <span className="noshrink mono" style={{fontSize, color}}>{kv_key}</span>
      <span className="kv_val muted" style={{fontSize}}>
        {kv_val}
      </span>
    </div>
  );
}

function transactions_sorted(transactions){
  return [...transactions].sort((a,b)=>!a.timestamp ? -1 :
    !b.timestamp ? 1 :
    b.timestamp-a.timestamp
  );
}

// Wallet Detail Screen
function Wallet_screen({wallet, nav}){
  const [refreshTick, setRefreshTick] = useState(0);
  const onMine = ()=>nav.go('wallet_mine');
  const onMinePool = ()=>nav.go('wallet_mine_pool');
  const modal = useModal();
  const {netconf} = wallet;
  const [balance, setBalance] = useState(wallet.c.balance ?? null);
  const [transactions, setTransactions] = useState(
    wallet.c.transactions ?? []);
  const [ownedKeys, setOwnedKeys] = useState(wallet.c.ownedKeys ?? []);
  const [updating, setUpdating] = useState(false);
  const [connErr, setConnErr] = useState(false);
  const [allAddrs, setAllAddrs] = useState(wallet.c.addrs ?? []);
  const wallet_apply = (wallet)=>{
    setBalance(wallet.c.balance);
    setTransactions(wallet.c.transactions);
    setOwnedKeys(wallet.c.ownedKeys);
    setAllAddrs(wallet.c.addrs);
  };
  const is_watch = wallet_is_watch(wallet);
  const prevRefreshTick = useRef(refreshTick);
  useEffect(()=>{
    if (!is_watch && !wallet.ls.xpriv
      && !bip39.validateMnemonic(wallet.ls.mnemonic))
      return;
    if (prevRefreshTick.current!=refreshTick){
      wallet._refresh = true;
      prevRefreshTick.current = refreshTick;
    }
    wallet._unsub?.();
    wallet._unsub = null;
    (async()=>{
      try {
        setUpdating(true);
        wallet_apply(await wallet_fetch(wallet, true));
        try {
          wallet._unsub = await wallet_subscribe(wallet, wallet_apply);
        } catch(e){
          console.error('wallet_subscribe error:', e);
        }
      } catch(e){
        console.error('Connect error:', e);
        setConnErr(true);
      } finally {
        setUpdating(false);
      }
    })();
    return ()=>{
      wallet._unsub?.();
      wallet._unsub = null;
    };
  }, [wallet.ls.id, wallet.ls.network, refreshTick]);

  const symbol = netconf.symbol;
  return (
    <div>
      <Header_buttons>
        {/* the hourglass: while updating from the network */}
        <button onClick={()=>setRefreshTick(t=>t+1)} disabled={updating}
          title="Refresh" className="btn_round">
          {updating ? '⏳' : '↻'}
        </button>
        <button onClick={()=>nav.go('wallet_settings')} title="Settings"
          className="btn_round">⚙</button>
      </Header_buttons>
      {!is_watch && (
        <div className="row">
          <Mine_on wallet={wallet} onMine={onMine} />
          <Mine_pool_on wallet={wallet} onMinePool={onMinePool} />
        </div>
      )}
      {connErr && (
        <p className="mt8 err">
          Failed to connect to Electrum server ({netconf.electrum})
        </p>
      )}
      <div className="mt8">
        <strong>Balance:</strong>{' '}
        <Amount sat={balance} symbol={symbol} signed />
      </div>
      <div className="row wrap center mt16">
        <button onClick={()=>nav.go('wallet_receive')}>Receive</button>
        {!is_watch &&
          <button onClick={()=>nav.go('wallet_send')}>Send</button>}
        {wallet.ls.type=='zpub' &&
          <button onClick={()=>nav.go('wallet_send')}>Send (PSBT)</button>}
        {!is_watch && netconf.lif_kv &&
          <button onClick={()=>nav.go('wallet_get_domain')}>
            Get Domain Name
          </button>}
        {!is_watch && netconf.lif_kv && settings.ls.advanced &&
          <button onClick={()=>nav.go('wallet_kv_add_raw')}>
            Get Key/Val
          </button>}
        {!is_watch && netconf.lif_kv && <button onClick={onMine}>Mine</button>}
        {!is_watch && netconf.lif_kv && settings.ls.advanced &&
          <button onClick={onMinePool}>Mining pool</button>}
        {!is_watch && netconf.lif_kv && settings.ls.devtools &&
          transactions.some(tx=>!tx.timestamp) && (
          <button onClick={async()=>{
            try {
              let res = await fetch(lif_server_get()+'/mine',
                {method: 'POST'});
              if (!res.ok)
                throw {message: res.statusText};
              setUpdating(true);
              wallet._refresh = true;
              wallet_apply(await wallet_fetch(wallet, true));
            } catch(e){
              await modal.alert(e.message);
            } finally {
              setUpdating(false);
            }
          }}>Mine block</button>
        )}
      </div>
      <div className="mt16">
        {!!ownedKeys.length && (<>
          <h3>Domain Names</h3>
          <ul className="list_plain mt8">
            {ownedKeys.map((k, i)=>(
              <li key={i}
                onClick={()=>nav.go('kv_info', {kv_d: {...k,
                  _tx: transactions.find(t=>t.tx_hash==k.tx),
                  _walletAddrs: new Set(allAddrs.map(a=>a.address))}})}
                className="tx_row mt4"
              >
                <Kv_line kv_key={k.key} kv_val={json(k.val)}
                  color={kv_color(k._kstatus)} />
              </li>
            ))}
          </ul>
        </>)}
        <h3>Transactions{updating
          ? <span className="small normal muted"> updating…</span>
          : ''}</h3>
        {!transactions.length ? (
          <div>
            <p>No transactions in wallet.</p>
            {netconf.lif_kv &&
              <button className="btn_main" onClick={()=>onMine()}>
                Mine and earn $LIF
              </button>
            }
          </div>
        ) : (
          <ul className="list_plain mt8">
            {transactions_sorted(transactions).map((tx, i)=>{
              const addrSet = new Set(allAddrs.map(a=>a.address));
              const kvReceived = netconf.lif_kv
                ? ownedKeys.filter(k=>k.tx==tx.tx_hash)
                : [];
              const kvSent = netconf.lif_kv
                ? (tx._vtx?.vout||[]).flatMap(v=>{
                    const saddr = v.scriptPubKey?.address ||
                      v.scriptPubKey?.addresses?.[0];
                    return (v.lif_kv && !addrSet.has(saddr)) ? v.lif_kv : [];
                  })
                : [];
              return (
                <li key={i}
                  onClick={()=>nav.go('tx_info', {tx, walletAddrs: addrSet})}
                  className="tx_row mt4 small"
                >
                  <div className="flex between">
                    <span>
                      {tx.timestamp
                        ? new Date(tx.timestamp*1000).toLocaleString()
                        : tx.height>0 ? 'confirmed'
                        : <Tx_unconf wallet={wallet} tx={tx} />
                      }
                    </span>
                    <Amount sat={tx.amount} symbol={symbol} signed />
                  </div>
                  {kvReceived.map((k, j)=>(
                    <Kv_line key={j} kv_key={k.key} kv_val={json(k.val)}
                      color={kv_color(k._kstatus)} fontSize={11} mt={2} />
                  ))}
                  {kvSent.map((kv, j)=>(
                    <Kv_line key={'s'+j} kv_key={kv.key} kv_val={json(kv.val)}
                      color="#c00" fontSize={11} mt={2} />
                  ))}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

// Wallet Delete
function Wallet_delete({onDelete, onCancel}){
  const [input, setInput] = useState('');
  const confirmed = input.trim().toLowerCase()=='yes delete';
  return (
    <div className="box box_err mt16">
      <div className="mb8">Are you sure you want to delete this wallet?
        Write <strong>yes delete</strong> to confirm:</div>
      <input
        value={input}
        onChange={e=>setInput(e.target.value)}
        placeholder="yes delete"
        className="field"
        autoFocus
      />
      <div className="row mt8">
        <button
          onClick={onDelete}
          disabled={!confirmed}
          className={confirmed ? 'btn_danger' : 'btn_danger_off'}
        >Delete</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

// Wallet Settings Subscreen
function Xpub_export({xpub}){
  const [copied, setCopied] = useState(false);
  const canvasRef = useRef(null);
  const handleCopy = async()=>{
    navigator.clipboard.writeText(xpub);
    setCopied(true);
    await esleep(2000);
    setCopied(false);
  };
  useEffect(()=>{
    (async()=>{
      const QRCode = (await import('qrcode')).default;
      if (canvasRef.current && xpub)
        QRCode.toCanvas(canvasRef.current, xpub, {width: 220, margin: 2});
    })();
  }, [xpub]);
  return (
    <div className="mt16">
      <div
        onClick={handleCopy}
        className="code_box small"
      >
        {xpub}
      </div>
      {copied && (
        <div className="mt8 small ok">Copied to clipboard</div>
      )}
      {xpub && <canvas ref={canvasRef} className="block mt16" />}
    </div>
  );
}

function Wallet_settings_subscreen({wallet, nav}){
  const onDelete = ()=>{
    wallet_del(wallet.ls.id);
    nav.home();
  };
  const {netconf} = wallet;
  const [name, setName] = useState(wallet.ls.name);
  const [showBackup, setShowBackup] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [showXpub, setShowXpub] = useState(false);
  const [advanced, setAdvanced] = useState(!!settings.ls.advanced);
  const toggle_advanced = ()=>{
    settings.ls.advanced = !settings.ls.advanced;
    settings_save();
    setAdvanced(!!settings.ls.advanced);
  };
  const is_watch = wallet_is_watch(wallet);
  const hasPassphrase = !!wallet.ls.passphrase;
  const derivPath = wallet.ls.derivPath || hd_path_def(netconf);
  const xpub_str = useMemo(()=>{
    if (wallet.ls.type=='zpub')
      return wallet.ls.zpub;
    if (wallet.ls.type=='watch')
      return (wallet.ls.addresses||[]).join('\n');
    if (wallet.ls.xpriv){
      try {
        let xk = parse_xkey(wallet.ls.xpriv);
        return xk ? xk.node.neutered().toBase58() : null;
      } catch(e){
        return null;
      }
    }
    if (!wallet.ls.mnemonic)
      return null;
    try {
      return hd_xpub(wallet.ls.mnemonic, netconf.network,
        wallet.ls.passphrase||'', derivPath);
    } catch(e){
      return null;
    }
  }, [wallet.ls.mnemonic, wallet.ls.passphrase, derivPath,
    wallet.ls.type, wallet.ls.zpub, wallet.ls.xpriv]);
  return (
    <Screen title="Wallet Settings">
      {showDelete && (
        <Wallet_delete onDelete={onDelete}
          onCancel={()=>setShowDelete(false)} />
      )}
      {showXpub && xpub_str && (
        <Xpub_export xpub={xpub_str} />
      )}
      {showBackup && (
        <Wallet_backup
          wallet={wallet}
          onCancel={()=>setShowBackup(false)}
          force
        />
      )}
      <Field label="Name" value={name} onChange={setName}
        onBlur={()=>wallet_set(wallet, {name: name.trim()})} />
      <table className="w100 mt16">
        <tbody>
          <Row label="Type">
            {
              wallet.ls.type=='watch' ? 'Watch-only (Addresses)'
              : wallet.ls.type=='zpub' ? 'Watch-only (XPUB)'
              : 'HD Wallet'
            }
          </Row>
          <Row label="Network">{netconf.name}</Row>
          {!is_watch && <>
            <Row label="Derivation path" mono>{derivPath}</Row>
            <Row label="Passphrase">{hasPassphrase ? 'Yes' : 'No'}</Row>
          </>}
          {wallet.ls.type=='watch' && (
            <Row label="Addresses" mono>
              {(wallet.ls.addresses||[]).join(', ')}
            </Row>
          )}
        </tbody>
      </table>
      <div className="col mt16">
        <button onClick={toggle_advanced}>
          Advanced: {advanced ? 'On' : 'Off'}
        </button>
        {!is_watch && wallet.ls.mnemonic &&
          <button onClick={()=>setShowBackup(true)}>
            Export/Backup Wallet
          </button>
        }
        {xpub_str &&
          <button onClick={()=>setShowXpub(!showXpub)}>
            Export read-only wallet
          </button>
        }
        {!is_watch &&
          <button onClick={()=>nav.go('wallet_sign_message')}>
            Sign Message
          </button>
        }
        {!is_watch &&
          <button onClick={()=>nav.go('wallet_sign_psbt')}>Sign PSBT</button>
        }
        <button
          onClick={()=>setShowDelete(true)}
          className="btn_danger"
        >Delete Wallet</button>
      </div>
    </Screen>
  );
}

// Receive Screen
function Receive_screen({wallet}){
  const {netconf} = wallet, {symbol} = netconf;
  const address = wallet.c.receiveAddress;
  const [copied, setCopied] = useState(false);
  const canvasRef = useRef(null);
  const handleCopy = async()=>{
    navigator.clipboard.writeText(address);
    setCopied(true);
    await esleep(2000);
    setCopied(false);
  };
  useEffect(()=>{
    (async()=>{
      const QRCode = (await import('qrcode')).default;
      if (canvasRef.current && address)
        QRCode.toCanvas(canvasRef.current, address, {width: 220, margin: 2});
    })();
  }, [address]);
  return (
    <Screen title={'Receive '+symbol}>
      <p className="mt4 small muted">
        Fresh address — a new one will appear after it receives funds.
      </p>
      <div
        onClick={handleCopy}
        className="code_box mt8"
      >
        {address}
      </div>
      {copied && (
        <div className="mt8 small ok">Copied to clipboard</div>
      )}
      {address && <canvas ref={canvasRef} className="block mt16" />}
    </Screen>
  );
}

// Sign/Verify Message
function Sign_message_screen({wallet}){
  const [mode, setMode] = useState('sign');
  const [signAddr, setSignAddr] = useState('');
  const [message, setMessage] = useState('');
  const [signature, setSig] = useState('');
  const [verifyAddr, setVerifyAddr] = useState('');
  const [verifyMsg, setVerifyMsg] = useState('');
  const [verifySig, setVerifySig] = useState('');
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState(false);
  const {netconf, network} = wallet;
  const addrs = wallet.c.addrs||[];
  // an edit: the signature and its result are not of the fields any more
  useEffect(()=>{
    setSig('');
    setResult(null);
  }, [signAddr, message]);
  const handleSign = ()=>{
    setSig('');
    setResult(null);
    if (!signAddr.trim())
      return void setResult({ok: false, msg: 'Enter an address'});
    if (!message.trim())
      return void setResult({ok: false, msg: 'Enter a message'});
    let addr_info = addrs.find(a=>a.address==signAddr.trim());
    if (!addr_info){
      return void setResult({ok: false,
        msg: 'Address not found in this wallet'});
    }
    if (!addr_info.keyPair){
      return void setResult({ok: false,
        msg: 'No signing key for this address'});
    }
    try {
      let sig = sign_message(message, addr_info.keyPair, network);
      setSig(sig);
      setResult({ok: true, msg: 'Message signed'});
    } catch(e){
      setResult({ok: false, msg: 'Signing failed: '+e.message});
    }
  };
  const handleVerify = ()=>{
    setResult(null);
    if (!verifyMsg.trim()||!verifyAddr.trim()||!verifySig.trim())
      return void setResult({ok: false, msg: 'Fill in all fields'});
    let ok = verify_message(verifyMsg, verifyAddr.trim(), verifySig.trim(),
      network);
    setResult(ok
      ? {ok: true, msg: 'Signature is valid'}
      : {ok: false, msg: 'Signature is invalid'});
  };
  const handleCopy = async(text)=>{
    navigator.clipboard.writeText(text);
    setCopied(true);
    await esleep(2000);
    setCopied(false);
  };
  return (
    <Screen title="Sign / Verify Message">
      <div className="row mt16">
        <button onClick={()=>{ setMode('sign'); setResult(null); }}
          style={{fontWeight: mode=='sign' ? 'bold' : 'normal'}}>
          Sign
        </button>
        <button onClick={()=>{ setMode('verify'); setResult(null); }}
          style={{fontWeight: mode=='verify' ? 'bold' : 'normal'}}>
          Verify
        </button>
      </div>
      {mode=='sign' && (
        <div>
          <Field label="Address:" value={signAddr} onChange={setSignAddr}
            placeholder={netconf.network.bech32+'1...'} mono />
          <Field label="Message:" value={message} onChange={setMessage}
            rows={4} placeholder="Enter message to sign" />
          <button onClick={handleSign} className="mt8 btn_main">Sign</button>
          {signature && (
            <div className="mt16">
              <label>Signature:</label>
              <div onClick={()=>handleCopy(signature)}
                className="code_box mt4 small">
                {signature}
              </div>
              {copied &&
                <div className="mt4 small ok">
                  Copied to clipboard
                </div>
              }
            </div>
          )}
        </div>
      )}
      {mode=='verify' && (
        <div>
          <Field label="Address:" value={verifyAddr} onChange={setVerifyAddr}
            placeholder={netconf.network.bech32+'1...'} mono />
          <Field label="Message:" value={verifyMsg} onChange={setVerifyMsg}
            rows={4} placeholder="Enter the original message" />
          <Field label="Signature:" value={verifySig} onChange={setVerifySig}
            rows={3} placeholder="Paste base64 signature" mono />
          <button onClick={handleVerify} className="mt8 btn_main">
            Verify
          </button>
        </div>
      )}
      {result && (
        <p className="mt8"
          style={{color: result.ok ? 'var(--ok)' : 'var(--err)'}}>
          {result.msg}
        </p>
      )}
    </Screen>
  );
}

// Sign PSBT Screen
function Sign_psbt_screen({wallet}){
  const modal = useModal();
  const {netconf, network} = wallet;
  const [phase, setPhase] = useState('scan');
  const [signedHex, setSignedHex] = useState('');
  const [copied, setCopied] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const scan = useQrScan(setPasteInput);
  const qrCanvasRef = useRef(null);
  useEffect(()=>{
    if (phase!='show' || !qrCanvasRef.current || !signedHex)
      return;
    (async()=>{
      let QRCode = (await import('qrcode')).default;
      QRCode.toCanvas(qrCanvasRef.current, signedHex,
        {width: 300, margin: 2, errorCorrectionLevel: 'L'});
    })();
  }, [phase, signedHex]);
  const handleCopySigned = async()=>{
    navigator.clipboard.writeText(signedHex);
    setCopied(true);
    await esleep(2000);
    setCopied(false);
  };
  const handleSign = async()=>{
    let hex = pasteInput.trim();
    if (!hex)
      return;
    try {
      let psbt = bitcoin.Psbt.fromHex(hex, {network});
      let signed = psbt_sign(psbt, wallet);
      if (!signed){
        return void await modal.alert(
          'No inputs matched this wallet\'s addresses');
      }
      setSignedHex(psbt.toHex());
      setPhase('show');
    } catch(e){
      await modal.alert('Failed to sign: '+e.message);
    }
  };
  if (phase=='show'){
    return (
      <Screen title="Signed PSBT">
        <p className="small muted">
          Scan this QR with the watch-only wallet to broadcast.
        </p>
        <canvas ref={qrCanvasRef} className="block mt8" />
        <div onClick={handleCopySigned}
          className="code_box code_box_scroll mt8 small">
          {signedHex}
        </div>
        {copied &&
          <div className="mt4 small ok">
            Copied to clipboard
          </div>
        }
      </Screen>
    );
  }
  return (
    <Screen title="Sign PSBT">
      <p className="small muted">
        Scan or paste an unsigned PSBT to sign it with this wallet.
      </p>
      <div className="flex center between">
        <label>Unsigned PSBT:</label>
        <button onClick={scan.start} title="Scan QR code"
          className="btn_icon">
          <img src={import.meta.resolve('./qrcode.svg')}
            className="icon20" />
        </button>
      </div>
      <textarea rows={3} value={pasteInput}
        onChange={e=>setPasteInput(e.target.value)}
        placeholder="Scan or paste unsigned PSBT hex"
        className="field mt4 small mono"
      />
      <div className="mt8">
        <button className="btn_main" onClick={handleSign}
          disabled={!pasteInput.trim()}>
          Sign
        </button>
      </div>
      {scan.video}
    </Screen>
  );
}

function mine_percent({win_h, total_h}){
  let percent = total_h/win_h; // can be >100%
  return 1 - Math.pow(0.5, percent); // limits it to be <100%
}

// Mine Fund
function Mine_fund({wallet, value, start, onEarned}){
  const {netconf} = wallet;
  const {symbol} = netconf;
  const [on, setOn] = useState(false);
  const [stats, setStats] = useState({});
  const [successV, setSuccessV] = useState(null);
  const [info, setInfo] = useState({});
  const runningRef = useRef(false);
  const winVRef = useRef(0);
  useEffect(()=>{
    if (start)
      mine_start();
    return ()=>{
      runningRef.current = false;
      runningRef.et?.return();
      runningRef.et = null;
    };
  }, []);
  const mine_start = ()=>{
    if (runningRef.current)
      return;
    runningRef.current = true;
    winVRef.current = 0;
    setSuccessV(null);
    setOn(true);
    let cur_stats = {};
    runningRef.et = etask(function*(){
      const saddr = wallet.c.receiveAddress;
      const target = target_get();
      while (runningRef.current){
        try {
          const et = mine_instant({wallet, saddr, target});
          et.on('status', status=>setInfo(s=>{
            s = {...s};
            mine_status_set(s, status);
            return s;
          }));
          et.on('update', up=>{
            cur_stats = {...cur_stats, ...up, ...mine_stats_calc(up)};
            setStats({...cur_stats});
          });
          const ret = yield et;
          if (ret.tx){
            winVRef.current += ret.reward_net;
            // the mined coin into the coin list of the wallet: its balance
            // now includes it
            yield wallet_fetch(wallet, true);
            onEarned?.(winVRef.current);
            if (wallet_bal(wallet)>=value){
              runningRef.current = false;
              setSuccessV(winVRef.current);
              setOn(false);
              return;
            }
          }
        } catch(err){ CEL(err); }
        yield esleep(1000);
      }
      setOn(false);
    });
  };
  const mine_stop = ()=>{
    runningRef.current = false;
    runningRef.et?.return();
    runningRef.et = null;
    setOn(false);
  };
  if (!successV && wallet_bal(wallet)>=value)
    return null;
  const successMsg = successV
    ? <>Successfully mined <Amount sat={successV} symbol={symbol} signed />!</>
    : null;
  return (
    <div>
      <Mine_progress on={on} stats={stats} symbol={symbol}
        successMsg={successMsg} mode="instant" status={info.status}
        error={info.error} />
      {!successV && (
        <div className="mt8">
          {!on
            ? <button className="btn_main" onClick={mine_start}>
                ▶ Start mining
              </button>
            : <button onClick={mine_stop}>⏹ Stop mining</button>
          }
        </div>
      )}
    </div>
  );
}

// Mine Screen
function target_get(){
  if (settings.ls.devtools && settings.ls.dev_target)
    return 0x1d00ffff;
}

function fmt_duration(sec){
  if (!isFinite(sec) || sec<0)
    return '—';
  sec = Math.floor(sec);
  const h = Math.floor(sec/3600);
  const m = Math.floor((sec%3600)/60);
  const s = sec%60;
  const mm = (''+m).padStart(2, '0');
  const ss = (''+s).padStart(2, '0');
  return h>0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

const mine_defaults = {
  instant: {reward: 2000000, win_time: 60},
  solo: {reward: 4500000000, win_time: 6*3600},
};

function fmt_mine_time(seconds){
  if (seconds<=60)
    return '1 minute';
  if (seconds<=3600)
    return ''+Math.ceil(seconds/60)+' minutes';
  return ''+Math.ceil(seconds/3600)+' hours';
}

// The status of a mining task (mine_pool.js) is the phase it is in. In these
// it is past its setup: mining, or serving as a pool.
const mine_status_active = status=>status=='mining' ||
  status=='starting mining pool';

// status: an event of a mining task, {status} or {error}. An error keeps the
// phase it happened in, and stays until the task is past its setup again.
function mine_status_set(info, status){
  if (status.error)
    return void(info.error = status.error);
  if (mine_status_active(status.status))
    info.error = null;
  info.status = status.status;
}

function Mine_progress({on, stats, symbol, successMsg, mode, status,
  error})
{
  const progress = successMsg ? 100 : (on ? mine_percent(stats)*100 : 0);
  const def = mode && mine_defaults[mode] || {};
  const reward = stats.reward || def.reward || 0;
  const win_time = stats.win_time || def.win_time || 0;
  return (
    <div className="box mt16">
      <div className="rel">
        <div className="progress">
          <div className="progress_bar" style={{width: progress+'%'}} />
        </div>
        {!successMsg && reward>0 && (
          <div className="progress_text">
            {fmt_mine_time(win_time)} = <Amount sat={reward} symbol={symbol} />
          </div>
        )}
      </div>
      {successMsg
        ? <div className="mt8 small ok">{successMsg}</div>
        : on && (
          <div className="mt8 small muted">
            {mine_status_active(status)
              ? <>Mining… {(stats.hps||0).toLocaleString()} H/s</>
              : status}
          </div>
        )
      }
      {error && (
        <div className="mt8 small err">
          Last status: {error}
        </div>
      )}
    </div>
  );
}

// the rows that the tables of the miner and of the pool share.
// mode: for the expected numbers while it is off
function Mine_rows({info, stats, on, mode, symbol}){
  const def_stats = !on && !stats.hps && mine_stats_calc_default(mode);
  const hps = stats.hps || (on ? 0 : def_stats.hps);
  const earn_hour = stats.earn_hour || (on ? 0 : def_stats.earn_hour);
  return (
    <>
      <Row label="Speed Hash/second">
        <strong>{hps.toLocaleString()+' H/s'}</strong>
      </Row>
      <Row label="Mined hashes">
        <strong>
          {(stats.total_h||0).toLocaleString()}
          {' / '}
          {(stats.win_h||0).toLocaleString()}
        </strong>
      </Row>
      <Row label="Elapsed">
        <strong>
          {fmt_duration(info.elapsed||0)}
          {' / '}
          {fmt_duration(stats.win_time)}
        </strong>
      </Row>
      <Row label="Expected earnings">
        <strong>
          <div>
            Hour: <Amount sat={earn_hour} signed symbol={symbol}/>
          </div>
          <div>
            Day: <Amount sat={earn_hour*24} signed symbol={symbol}/>
          </div>
          <div>
            Month: <Amount sat={earn_hour*30*24} signed symbol={symbol}/>
          </div>
        </strong>
      </Row>
    </>
  );
}

function Mine_screen({wallet, start}){
  const {netconf} = wallet;
  const {symbol} = netconf;
  const {state, toggle} = useContext(Mining_ctx);
  const id = wallet.ls.id;
  const info = state[id] ||= {};
  const on = info.on ||= false;
  const [mode, setMode] = useState(info.mode || 'instant');
  const cur_mode = on ? info.mode : mode;
  const stats = (info.stats_by_mode||{})[cur_mode] || {};
  const last_error = info.error ||= null;
  const status = info.status ||= null;
  useEffect(()=>{
    if (start && !on)
      toggle(wallet, mode);
  }, []);
  const mode_shares_blocks = (info.mode||mode)=='instant' ? 'Shares'
    : 'Blocks';
  return (
    <Screen title="Mine for free">
      <button onClick={()=>toggle(wallet, mode)} className="mt8 btn_main">
        {on ? '⏹ Stop mining' : '▶ Start mining'}
      </button>
      <div className="row mt8">
        {['instant', 'solo'].map(m=>(
          <label key={m} className="row center pointer">
            <input type="radio" name="mine_mode" value={m}
              checked={(on ? info.mode : mode)==m}
              onChange={()=>{
                setMode(m);
                if (on){
                  toggle(wallet, mode);
                  toggle(wallet, m);
                }
              }} />
            {m=='solo' ? 'Solo mining' : 'Instant mining'}
          </label>
        ))}
      </div>
      <Mine_progress on={on} stats={stats} symbol={symbol} mode={cur_mode}
        status={status} error={last_error} />
      {wallet.ls.mnemonic &&
        <Wallet_backup wallet={wallet} />
      }
      <table className="mt16">
        <tbody>
          <Row label="Mined">
            <strong>
              <Amount sat={stats.win_v||0} signed symbol={symbol}/>
              {' '}({stats.win_n||0} wins)
            </strong>
          </Row>
          <Mine_rows info={info} stats={stats} on={on} mode={cur_mode}
            symbol={symbol} />
        </tbody>
      </table>
    </Screen>
  );
}

function Mine_pool_screen({wallet}){
  const {netconf} = wallet;
  const {symbol} = netconf;
  const {pool_state, pool_toggle} = useContext(Mining_ctx);
  const id = wallet.ls.id;
  const info = pool_state[id] ||= {};
  const on = info.on ||= false;
  const stats = info.stats ||= {};
  const last_error = info.error ||= null;
  const status = info.status ||= null;
  const balance = wallet.c.balance ?? null;
  const sufficient = balance!==null && balance>=50*1e8;
  const toggle = ()=>pool_toggle(wallet);
  return (
    <Screen title="Mining pool server">
      {!sufficient && (
        <div className="mt8 err">
          Insufficient balance to be a Mine pool server: required minimum
          balance: 50 {symbol}
        </div>
      )}
      <button onClick={toggle} className="mt8 btn_main">
        {on ? '⏹ Stop mining pool' : '▶ Start mining pool'}
      </button>
      <Mine_progress on={on} stats={stats} symbol={symbol} status={status}
        error={last_error} />
      <table className="mt16">
        <tbody>
          <Row label="Blocks mined">
<strong>{!stats.win_n ? '0' : (<>
              {''+stats.win_n} Blocks,{' '}
              <Amount sat={stats.win_v} signed symbol={symbol}/>
            </>)}</strong>
          </Row>
          <Row label="Payouts">
<strong>
              {!stats.pay_n ? '0' : (<>
                {''+stats.pay_n} TXs,{' '}
                <Amount sat={-stats.pay_v} signed symbol={symbol}/>
              </>)}
            </strong>
          </Row>
          <Row label="Errors">
<strong>
              {!stats.submit_err_n ? '0' :
                (<span className="err">
                  {''+stats.submit_err_n} Errors:{' '}{stats.submit_err}
                </span>)
              }
            </strong>
          </Row>
          <Mine_rows info={info} stats={stats} on={on} mode="pool"
            symbol={symbol} />
        </tbody>
      </table>
    </Screen>
  );
}

// Key Detail Screen
function Kv_info_screen({wallet, kv_d, nav}){
  const onEdit = val=>
    nav.go('kv_edit', {kv_d: {...kv_d, _val_orig: kv_d.val, val}});
  const tx = kv_d._tx;
  const date = tx?.timestamp ? new Date(tx.timestamp*1000).toLocaleString()
    : null;
  const statusColor = kv_d._kstatus=='confirmed' ? 'var(--ok)' :
    kv_d._kstatus=='receiving' ? 'var(--warn)' : 'var(--err)';
  const statusLabel = kv_d._kstatus=='confirmed' ? 'Confirmed' :
    kv_d._kstatus=='receiving' ? 'Unconfirmed' : 'Transfered';
  const [editing, setEditing] = useState(false);
  const [editVal, setEditVal] = useState('');
  const startEdit = ()=>{ setEditVal(json(kv_d.val)); setEditing(true); };
  const isSpent = kv_d._kstatus=='spent';
  const dns_name = kv_is_dns(kv_d.key);
  // the domain of the site the user is on, then the other LIF domains
  const cur_domain = domain_ending().slice(1);
  const domains = [cur_domain, ...LIF_DOMAINS.filter(d=>d!=cur_domain)];
  const whois_url = 'https://whois'+domain_ending()+'/?q='+dns_name
    +domain_ending();
  return (
    <Screen wide title={<>Domain Name <span className="mono"
      style={{color: statusColor}}>{kv_d.key}</span></>}>
      {(()=>{ const dns = kv_is_dns(kv_d.key); return dns && (
        <div className="mt8">
          {domains.map(domain=>(
            <div key={domain}>
              <a href={`https://${dns}.${domain}`} target="_blank"
                rel="noreferrer">
                https://{dns}.{domain}
              </a>
            </div>
          ))}
        </div>
      ); })()}
      <div className="mt16">
        <div className="row center">
          <strong>Value:</strong>
          {!editing && !isSpent && !wallet_is_watch(wallet) &&
            <button onClick={startEdit} className="btn_small">Edit</button>}
        </div>
        {editing ? (()=>{
          let jsonErr = null;
          try { JSON.parse(editVal); } catch(e){ jsonErr = e.message; }
          return (<>
            <textarea
              rows={5}
              value={editVal}
              onChange={e=>setEditVal(e.target.value)}
              className="field mt4 small mono"
              style={{borderColor: jsonErr ? 'var(--err)' : undefined}}
            />
            {jsonErr && (
              <div className="mt4 small err">{jsonErr}</div>
            )}
            <div className="row mt8">
              <button className="btn_main" disabled={!!jsonErr}
                onClick={()=>{ onEdit(editVal); setEditing(false); }}>
                Save
              </button>
              <button onClick={()=>setEditing(false)}>Cancel</button>
            </div>
          </>);
        })() : (
          <div className="mt4 mono pre_wrap break_all">{json(kv_d.val)}</div>
        )}
      </div>
      {tx && (<>
        <div className="mt16">
          {date && <strong>Date: {date} </strong>}
          <span className="small" style={{color: statusColor}}>
            {statusLabel}
          </span>
        </div>
        <div className="row mt8">
          {settings.ls.devtools && <button onClick={()=>nav.go('tx_info',
            {tx, walletAddrs: kv_d._walletAddrs})}>
            View Transaction
          </button>}
          {dns_name && <button
            onClick={()=>window.open(whois_url, '_blank', 'noopener')}>
            View WHOIS</button>}
          {!wallet_is_watch(wallet) && <button
            onClick={()=>nav.go('kv_send', {kv_d})} disabled={isSpent}
            className="btn_danger">
            Transfer Domain Name
          </button>}
        </div>
      </>)}
    </Screen>
  );
}

// Coin Detail Screen
function Coin_screen({wallet, coin, nav}){
  const {txHash, voutIndex, value, address} = coin;
  const {ls, netconf} = wallet;
  const allAddrs = wallet.c.addrs||[];
  const utxos = wallet.c.utxos||[];
  const transactions = wallet.c.transactions||[];
  const addrInfo = allAddrs.find(a=>a.address==address);
  const accountPath = ls.derivPath || hd_path_def(netconf);
  const fullPath = addrInfo ?
    `${accountPath}/${addrInfo.chain}/${addrInfo.index}` : null;
  const isSpent = !(utxos||[]).some(u=>
    u.tx_hash==txHash && u.tx_pos==voutIndex);
  let spendingTx = null, spendingInputIdx = null;
  if (isSpent){
    for (const stx of (transactions||[])){
      const vin = stx._vtx?.vin||[];
      for (let i=0; i<vin.length; i++){
        if (vin[i].txid==txHash && vin[i].vout==voutIndex){
          spendingTx = stx.tx_hash;
          spendingInputIdx = i;
          break;
        }
      }
      if (spendingTx)
        break;
    }
  }
  const [showPrivKey, setShowPrivKey] = useState(false);
  let publicKey = null, privateKey = null;
  if (addrInfo){
    const root = hd_root(ls.mnemonic, netconf.network, ls.passphrase||'');
    const info = hd_addr(netconf.network, root, accountPath,
      addrInfo.chain, addrInfo.index);
    publicKey = buf_to_hex(info.keyPair.publicKey);
    if (showPrivKey)
      privateKey = buf_to_hex(info.keyPair.privateKey);
  }
  return (
    <Screen title="Coin Details">
      <table className="w100">
        <tbody>
          <Row label="TX" mono>{txHash}</Row>
          <Row label="Output index" mono>{voutIndex}</Row>
          <Row label="Value" mono>
            <Amount sat={value} symbol={netconf.symbol} />
          </Row>
          <Row label="Status" mono>
            {isSpent ? 'Spent' : <span className="ok">Unspent</span>}
          </Row>
          {isSpent && spendingTx && <>
            <Row label="Spending TX" mono>{spendingTx}</Row>
            <Row label="Spending input" mono>{spendingInputIdx}</Row>
          </>}
          {isSpent && !spendingTx &&
            <Row label="Spending TX" mono>(not in wallet history)</Row>}
          {fullPath && <Row label="Derivation path" mono>{fullPath}</Row>}
          {address && <Row label="Address" mono>{address}</Row>}
          {publicKey && <Row label="Public key" mono>{publicKey}</Row>}
          {privateKey && <Row label="Private key" mono>{privateKey}</Row>}
        </tbody>
      </table>
      <div className="row mt16">
        {!isSpent && !wallet_is_watch(wallet) &&
          <button onClick={()=>nav.go('send_coin', {coin})}>Send</button>}
        {addrInfo && (
          <button onClick={()=>setShowPrivKey(v=>!v)}>
            {showPrivKey ? 'Hide private key' : 'View private key'}
          </button>
        )}
      </div>
    </Screen>
  );
}

// Tx Detail Screen
function Tx_info_screen({tx, wallet, walletAddrs, nav}){
  const date = tx.timestamp ? new Date(tx.timestamp*1000).toLocaleString()
    : null;
  const positive = tx.amount>=0;
  const {netconf} = wallet;
  const {symbol} = netconf;
  const voutAddr = (vout)=>vout.scriptPubKey?.address
    || vout.scriptPubKey?.addresses?.[0] || '?';
  const unsent = tx_unsent(wallet, tx);
  const broadcast_error = wallet.ls.mempool?.[tx.tx_hash]?.broadcast_error;
  const discard = async()=>{
    wallet_mempool_del(wallet, tx.tx_hash);
    await wallet_fetch(wallet, true);
    nav.go('wallet_info');
  };
  return (
    <Screen title={wallet.ls.name+' transaction'} wide>
      {(date || tx.height>0) &&
        <div className="mt8"><strong>Date:</strong> {date || 'not known'}</div>
      }
      <div className="mt4">
        <strong>Status:</strong>{' '}
        {!(tx.height>0) ? (unsent ?
          <span className="err">Unconfirmed (not in a mempool)</span> :
          <span className="warn">Unconfirmed (in a mempool)</span>)
        : <>
          {!tx.confirmations ? 'Confirmed' : tx.confirmations==1 ?
            '1 confirmation' : tx.confirmations+' confirmations'}
          {!tx.verified &&
            <span className="err">, not verified independently</span>}
        </>}
      </div>
      {broadcast_error &&
        <div className="mt4">
          <strong>Last broadcast failed:</strong>{' '}
          <span className="err">{broadcast_error}</span>
        </div>
      }
      {unsent &&
        <button onClick={discard} className="mt8 btn_danger">
          Discard this transaction
        </button>
      }
      {tx.height>0 && <>
        <div className="mt4"><strong>Block:</strong> {tx.height}</div>
        {tx.verify_error &&
          <div className="mt4">
            <strong>Not verified:</strong>{' '}
            <span className="err">{tx.verify_error}</span>
          </div>
        }
      </>}
      {tx.amount!==undefined &&
        <div className="mt4">
          <strong>Amount:</strong>{' '}
          <Amount sat={tx.amount} symbol={symbol} signed />
        </div>
      }
      <div className="mt8"><strong>TXID: </strong>
        {netconf.explorer_tx && (
          <a href={netconf.explorer_tx+tx.tx_hash} target="_blank"
            rel="noreferrer">
            View on block explorer
          </a>
        )}
      </div>
      <div className="mt4 small mono break_all">
        {tx.tx_hash}
      </div>
      {tx._vtx && (<>
        <h4 className="mt16">Inputs</h4>
        {(tx._vtx.vin||[]).map((vin, i)=>{
          if (!vin.txid)
            return <div key={i} className="small muted">Coinbase</div>;
          const addr = vin._prevVout ? voutAddr(vin._prevVout) : '?';
          const value = vin._prevVout ?
            Math.round(vin._prevVout.value*1e8) : null;
          const ours = walletAddrs.has(addr);
          const color = ours ? 'var(--err)' : 'inherit';
          return (
            <div key={i} className="mt4">
              <div className="small mono" style={{color}}>
                {addr}{value!==null &&
                  <> <Amount sat={-value} symbol={symbol} signed /></>}
                {ours && ' ← yours'}
              </div>
              {(vin._prevVout?.lif_kv||[]).map((kv, j)=>(
                <Kv_line key={j} kv_key={kv.key} kv_val={json(kv.val)}
                  color={color} fontSize={11} mt={2} />
              ))}
            </div>
          );
        })}
        <h4 className="mt16">Outputs</h4>
        {(tx._vtx.vout||[]).map((vout, i)=>{
          const addr = voutAddr(vout);
          const value = Math.round(vout.value*1e8);
          const ours = walletAddrs.has(addr);
          const color = ours ? 'var(--ok)' : 'inherit';
          return (
            <div key={i} className="mt4">
              <div className="small mono" style={{color}}>
                {addr} <Amount sat={value} symbol={symbol} signed />{ours && (
                  <span
                    className="ml4 link"
                    onClick={()=>nav.go('coin_info', {coin: {
                      txHash: tx.tx_hash, voutIndex: i, value,
                      address: addr}})}
                  > ← yours</span>
                )}
              </div>
              {(vout.lif_kv||[]).map((kv, j)=>(
                <Kv_line key={j} kv_key={kv.key} kv_val={json(kv.val)}
                  color={color} fontSize={11} mt={2} />
              ))}
            </div>
          );
        })}
        {tx.fee>0 && (
          <div className="mt8">
            <strong>Fee:</strong>{' '}
            <Amount sat={-tx.fee} symbol={symbol} signed />
          </div>
        )}
      </>)}
    </Screen>
  );
}

// the address of a fee estimate: the typed one once it is valid, till
// then the wallet's own
const fee_addr = (wallet, addr)=>addr_valid(wallet.network, addr) ? addr :
  wallet.c.changeAddrInfo?.address;

// the values of a form, and whether its fields are valid.
// v: the values. set(name, value). valid: every field is valid.
// field(name): the value, onChange and onValid of one field
function useForm(init){
  const [v, setV] = useState(init);
  const [ok, setOk] = useState({});
  const set_in = (setter, name, val)=>
    setter(o=>o[name]===val ? o : {...o, [name]: val});
  const set = (name, val)=>set_in(setV, name, val);
  const set_valid = (name, val)=>set_in(setOk, name, val);
  const field = name=>({value: v[name], onChange: val=>set(name, val),
    onValid: val=>set_valid(name, val)});
  return {v, set, set_valid, field, valid: OV(ok).every(Boolean)};
}

// Mine On indicator
function Mine_on({wallet, onMine}){
  const {state} = useContext(Mining_ctx);
  if (!state[wallet.ls.id]?.on)
    return null;
  return (
    <span
      onClick={onMine}
      className="toggle"
    >🔴 Mining</span>
  );
}

// Mine Pool On indicator
function Mine_pool_on({wallet, onMinePool}){
  const {pool_state} = useContext(Mining_ctx);
  if (!pool_state[wallet.ls.id]?.on)
    return null;
  return (
    <span
      onClick={onMinePool}
      className="toggle"
    >🔴 Pool Mining</span>
  );
}

const AMOUNT_MODES = ['usd', 'coin'];
// a $ amount as text: rounded up to cents; under a cent: its first two
// digits
function usd_fmt(usd){
  if (usd>=0.01)
    return (Math.ceil(usd*100)/100).toFixed(2);
  if (!usd)
    return '0.00';
  return usd.toFixed(Math.max(2, -Math.floor(Math.log10(usd))+1));
}
function Amount({sat, symbol, signed, cost}){
  const {mode, set_mode} = useContext(Amount_context);
  const sign = !signed ? null : sat>0 ? '' : sat<0 ? '-' : '';
  const color = cost ? 'var(--err)' :
    !signed ? null : sat>0 ? 'var(--ok)' : sat<0 ? 'var(--err)' : null;
  const next_mode = e=>{
    e.stopPropagation();
    set_mode(AMOUNT_MODES[(AMOUNT_MODES.indexOf(mode)+1)%AMOUNT_MODES.length]);
  };
  const sym = symbol ? ' '+symbol : '';
  let content;
  if (mode=='usd'){
    const usd_price = OV(settings.netconf).find(nc=>nc.symbol==symbol)?.usd||0;
    const usd_str = usd_fmt(Math.abs(sat)/1e8*usd_price);
    content = <>{sign}${usd_str}{sym}</>;
  } else {
    const [int, dec] = (Math.abs(sat)/1e8).toFixed(8).split('.');
    const sig = dec.replace(/0+$/, '');
    const zeros = dec.slice(sig.length);
    content = <>{sign}{int}{!sig.length
      ? <span className="muted">.{zeros}</span>
      : <>.{sig}{zeros && <span className="muted">{zeros}</span>}</>
    }{sym}</>;
  }
  return (
    <span onClick={next_mode}
      className="mono pointer" style={{...(color&&{color})}}>
      {content}
    </span>
  );
}

function Balance_available({bal, symbol, cost}){
  const insufficient = cost!=null && bal<cost;
  return (
    <div className="mt4 small muted">
      Balance: <Amount sat={bal} symbol={symbol} signed />
      {insufficient &&
        <div className="mt4 small err">
          Insufficient balance
        </div>
      }
    </div>
  );
}

function Balance_and_mine({wallet, cost, onSufficient}){
  const symbol = wallet.netconf.symbol;
  // a win updates the wallet: setEarned only renders its new balance
  const [earned, setEarned] = useState(0);
  const bal = wallet_bal(wallet);
  const insufficient = bal < cost;
  useEffect(()=>{ onSufficient?.(!insufficient); }, [insufficient]);
  return (
    <div className="mt4 small muted">
      Balance: <Amount sat={bal} symbol={symbol} signed />
      {insufficient &&
        <div className="mt4 small err">
          Insufficient balance
        </div>
      }
      <Mine_fund wallet={wallet} value={cost} onEarned={setEarned} />
    </div>
  );
}

function Fee_field({value, onChange, netconf}){
  const symbol = netconf.symbol;
  const [editing, setEditing] = useState(false);
  return (
    <div className="row center mt8 small">
      <span className="muted">Fee:</span>
      {editing ? (
        <Amount_field value={value} onChange={onChange} symbol={symbol}
          min={1} autoFocus
          onBlur={()=>setEditing(false)} />
      ) : (
        <>
          <Amount sat={value} symbol={symbol} cost />
          <button onClick={()=>setEditing(true)} className="btn_small">
            ✎
          </button>
        </>
      )}
    </div>
  );
}

function Addr_field({value, onChange, netconf, onValid,
  placeholder='Recipient address'})
{
  const valid = addr_valid(netconf.network, value);
  const err = value && !valid ? 'Invalid address' : '';
  const scan = useQrScan(onChange);
  useEffect(()=>{ onValid?.(valid); }, [valid]);
  return (
    <div>
      <div className="row mt8">
        <input
          placeholder={placeholder}
          value={value}
          onChange={e=>onChange(e.target.value.trim())}
          className="flex1" style={{...(err && {borderColor: 'var(--err)'})}}
        />
        <button onClick={scan.start} title="Scan QR code"
          className="btn_icon noshrink">
          <img src={import.meta.resolve('./qrcode.svg')} className="icon20" />
        </button>
      </div>
      {err && <div className="mt4 small err">{err}</div>}
      {scan.video}
    </div>
  );
}

function Amount_field({value, onChange, symbol, onValid, onBlur, min=0,
  autoFocus})
{
  const {mode, set_mode} = useContext(Amount_context);
  const usd_price = OV(settings.netconf).find(nc=>nc.symbol==symbol)?.usd||0;
  const sat_to_str = (sat, m)=>{
    sat = sat||0;
    if (m=='usd') return usd_fmt(sat/1e8*usd_price);
    if (m=='sat') return ''+Math.round(sat);
    return (sat/1e8).toFixed(8);
  };
  const str_to_sat = (s, m)=>{
    const n = parseFloat(s)||0;
    if (m=='usd') return usd_price ? Math.round(n/usd_price*1e8) : 0;
    if (m=='sat') return Math.round(n);
    return Math.round(n*1e8);
  };
  // the typed text, while it is the value. Else the value as text: when
  // it was set from outside (it stays exact), or the unit changed
  const [typed, set_typed] = useState({});
  const str = typed.mode==mode && str_to_sat(typed.str, mode)==value
    ? typed.str : sat_to_str(value, mode);
  const valid = (value||0)>=min;
  useEffect(()=>{ onValid?.(valid); }, [valid]);
  const handle_change = v=>{
    set_typed({str: v, mode});
    onChange(str_to_sat(v, mode));
  };
  const unit_label = mode=='usd' ? '$ '+symbol : mode=='sat' ? 'sat '+symbol
    : symbol;
  const placeholder = mode=='usd' ? '0.00' : mode=='sat' ? '0' : '0.00000000';
  const next_mode = e=>{
    e.stopPropagation();
    set_mode(AMOUNT_MODES[(AMOUNT_MODES.indexOf(mode)+1)%AMOUNT_MODES.length]);
  };
  return (
    <div className="mt8">
      <div className="row center">
        <input
          type="text"
          placeholder={placeholder}
          value={str}
          onChange={e=>handle_change(e.target.value)}
          onBlur={onBlur}
          autoFocus={autoFocus}
          className="flex1"
          style={{...(!valid && str && {borderColor: 'var(--err)'})}}
        />
        <span onClick={next_mode}
          className="toggle amount_mode small mono nowrap">
          {unit_label}
        </span>
      </div>
      {!valid && str && <div className="mt4 small err">Invalid amount</div>}
    </div>
  );
}

// Send Screen
function Send_screen({wallet, nav}){
  const modal = useModal();
  const {netconf, network, c: {utxos=[]}} = wallet;
  const is_watch = wallet_is_watch(wallet);
  const form = useForm({to: '', amount: 0});
  const {to: toAddress, amount: amountSat} = form.v;
  const {sending, send} = useSend(wallet, nav);
  const [fee, setFee] = useState(0);
  const [psbtHex, setPsbtHex] = useState('');
  const [psbtPhase, setPsbtPhase] = useState(null);
  const [copied, setCopied] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const qrCanvasRef = useRef(null);
  const scan = useQrScan(setPasteInput);
  const bal = wallet_bal(wallet);
  const isValid = form.valid && amountSat+fee<=bal;
  useEffect(()=>{
    const value = amountSat || 1;
    const saddr_to = fee_addr(wallet, toAddress);
    if (!saddr_to)
      return;
    let r = is_watch
      ? tx_send_unsigned({wallet, saddr_to, value})
      : tx_send({wallet, saddr_to, value});
    setFee(r.fee||0);
  }, [amountSat, utxos]);
  const handleSendAll = ()=>form.set('amount', Math.max(1, bal - fee));
  const handleSend = async()=>{
    await send(()=>tx_send({wallet,
      saddr_to: toAddress, value: amountSat, fee}),
      'Transaction sent!');
  };
  const handleCreatePsbt = ()=>{
    let r = tx_send_unsigned({wallet, saddr_to: toAddress, value: amountSat,
      fee});
    if (r.error)
      return void modal.alert(r.error);
    let hex = r.psbt.toHex();
    setPsbtHex(hex);
    setPsbtPhase('show');
  };
  useEffect(()=>{
    if (psbtPhase!='show' || !qrCanvasRef.current || !psbtHex)
      return;
    (async()=>{
      let QRCode = (await import('qrcode')).default;
      QRCode.toCanvas(qrCanvasRef.current, psbtHex,
        {width: 300, margin: 2, errorCorrectionLevel: 'L'});
    })();
  }, [psbtPhase, psbtHex]);
  const symbol = netconf.symbol;
  const handleCopyPsbt = async()=>{
    navigator.clipboard.writeText(psbtHex);
    setCopied(true);
    await esleep(2000);
    setCopied(false);
  };
  const handleBroadcast = ()=>{
    let hex = pasteInput.trim();
    if (!hex)
      return;
    send(()=>{
      let tx = psbt_finalize(hex, network);
      return tx.error ? {error: 'Broadcast failed: '+tx.error} : {tx};
    }, 'Transaction broadcast!');
  };
  if (psbtPhase=='show'){
    return (
      <Screen title="Unsigned PSBT">
        <p className="small muted">
          Scan this QR with a signing wallet, then scan the signed PSBT back.
        </p>
        <canvas ref={qrCanvasRef} className="block mt8" />
        <div onClick={handleCopyPsbt}
          className="code_box code_box_scroll mt8 small">
          {psbtHex}
        </div>
        {copied &&
          <div className="mt4 small ok">
            Copied to clipboard
          </div>
        }
        <div className="mt16">
          <div className="flex center between">
            <label>Signed PSBT:</label>
            <button onClick={scan.start} title="Scan QR code"
              className="btn_icon">
              <img src={import.meta.resolve('./qrcode.svg')}
                className="icon20" />
            </button>
          </div>
          <textarea rows={3} value={pasteInput}
            onChange={e=>setPasteInput(e.target.value)}
            placeholder="Scan or paste signed PSBT hex"
            className="field mt4 small mono"
          />
          <div className="row mt8">
            <Send_button onClick={handleBroadcast} sending={sending}
              disabled={!pasteInput.trim()} text="Broadcast"
              busy="Broadcasting…" />
            <button onClick={()=>setPsbtPhase(null)}>Back</button>
          </div>
        </div>
        {scan.video}
      </Screen>
    );
  }
  return (
    <Screen title={'Send '+symbol+(is_watch ? ' (PSBT)' : '')}>
      <div className="row center">
        <Balance_available bal={bal} symbol={symbol} cost={amountSat+fee} />
        <button onClick={handleSendAll} className="btn_small nowrap">
          Send all funds
        </button>
      </div>
      <Addr_field {...form.field('to')} netconf={netconf} />
      <Amount_field {...form.field('amount')} symbol={symbol} min={1} />
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      {is_watch
        ? <button onClick={handleCreatePsbt} disabled={sending||!isValid}
            className="mt8 btn_main">
            Create PSBT
          </button>
        : <Send_button onClick={handleSend} sending={sending}
          disabled={!isValid}
          text="Send" busy="Sending…" />
      }
    </Screen>
  );
}

// Send Coin Screen (fund from single specific coin only)
function Send_coin_screen({wallet, coin, nav}){
  const {netconf, c: {changeAddrInfo}} = wallet;
  const coinWallet = useMemo(()=>{
    const coinUtxo = (wallet.c.utxos||[]).find(u=>
      u.tx_hash==coin.txHash && u.tx_pos==coin.voutIndex);
    return {...wallet, c: {...wallet.c, utxos: coinUtxo ? [coinUtxo] : []}};
  }, []);
  const [fee, setFee] = useState(()=>{
    const r = tx_send({wallet: coinWallet,
      saddr_to: changeAddrInfo.address, value: 1});
    return r.fee || 0;
  });
  const form = useForm({to: '', amount: Math.max(1, coin.value - fee)});
  const {to: toAddress, amount: amountSat} = form.v;
  const {sending, send} = useSend(wallet, nav);
  const coinOk = amountSat + fee <= coin.value;
  const isValid = form.valid && coinOk;
  useEffect(()=>{
    const value = amountSat || 1;
    const saddr_to = fee_addr(wallet, toAddress);
    setFee(tx_send({wallet: coinWallet, saddr_to, value}).fee || 0);
  }, [amountSat]);
  const handleSend = async()=>{
    await send(()=>tx_send({wallet: coinWallet,
      saddr_to: toAddress, value: amountSat, fee}),
      'Transaction sent!');
  };
  const symbol = netconf.symbol;
  return (
    <Screen title={'Send '+symbol}>
      <div className="mt4 small muted">
        Coin value: <Amount sat={coin.value} symbol={symbol} />
        {!coinOk && (
          <div className="mt4 small err">Insufficient coin value</div>
        )}
      </div>
      <Addr_field {...form.field('to')} netconf={netconf} />
      <Amount_field {...form.field('amount')} symbol={symbol} min={1} />
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      <Send_button onClick={handleSend} sending={sending} disabled={!isValid}
        text="Send" busy="Sending…" />
    </Screen>
  );
}

function mnemonic_norm(mn){
  return split_ws(mn.toLowerCase()).join(' ');
}

// a wallet whose seed words the user wrote down (or that has none)
function wallet_backed_up(wallet){
  return !wallet.ls.mnemonic || !!wallet.ls.backup_date;
}

// Wallet Backup Validate
function Wallet_backup({wallet, onCancel, force}){
  const [phase, setPhase] = useState('show');
  const [input, setInput] = useState('');
  const [done, setDone] = useState(false);
  if (done || (!force && wallet.ls.backup_date))
    return null;
  const mnemonic = wallet.ls.mnemonic;
  const hidden = mnemonic.replace(/[^\s]/g, '*');
  const words_match = mnemonic_norm(input)==mnemonic_norm(mnemonic);
  const handle_continue = ()=>{
    wallet_set(wallet, {backup_date: Date.now()});
    setDone(true);
    onCancel?.();
  };
  const handle_forgot = ()=>{ setPhase('show'); setInput(''); };
  return (
    <div className="box box_warn mt16">
      <div className="mb8 bold">Export/Backup your wallet seed words:</div>
      <textarea
        rows={4}
        readOnly
        value={phase=='show' ? mnemonic : hidden}
        className="field small mono"
      />
      {!!wallet.ls.passphrase && (
        <div className="mt8">
          <div className="mb8 bold">Passphrase:</div>
          <input
            type="text"
            readOnly
            value={wallet.ls.passphrase}
            className="field small mono"
          />
        </div>
      )}
      {phase=='show' && (
        <div className="row mt8">
          <button onClick={()=>setPhase('verify')}>
            I wrote it down on paper
          </button>
          {onCancel && <button onClick={onCancel}>Cancel</button>}
        </div>
      )}
      {phase=='verify' && (
        <>
          <div className="row mt8">
            <button onClick={handle_forgot}>I forgot the seed words</button>
            {onCancel && <button onClick={onCancel}>Cancel</button>}
          </div>
          <Field label="Re-enter your seed words from your backup:"
            value={input} onChange={setInput} rows={4}
            placeholder="Type your seed words here" mono />
          <button className="mt8 btn_main" disabled={!words_match}
            onClick={handle_continue}>
            Continue
          </button>
        </>
      )}
    </div>
  );
}

// the status of a key by the answer of lif_kv_get(): the node answers a
// missing key with {not_found: true}, and a failure with {error: ...}
function kv_status_str(kv){
  return !kv || kv.error ? 'error' :
    kv.not_found ? 'available' : 'taken';
}

// The answer of check(key), asked 500ms after the last change of the key.
// {checking: true} while waiting, {} with no key. An answer for an older
// key is dropped.
function useCheck(key, check){
  const [res, setRes] = useState({});
  useEffect(()=>{
    let cancelled = false;
    (async()=>{
      if (!key)
        return void setRes({});
      setRes({checking: true});
      await esleep(500);
      if (cancelled)
        return;
      let r = await check(key);
      if (!cancelled)
        setRes(r);
    })();
    return ()=>{ cancelled = true; };
  }, [key]);
  return res;
}

// Whether a key is taken. Returns {status, error}: status is undefined (no
// key), 'checking', 'available', 'taken' or 'error'.
function useKvStatus(netconf, key){
  const res = useCheck(key, async()=>{
    let kv;
    try {
      kv = await _el(netconf).lif_kv_get(key);
    } catch(e){
      kv = {error: e.message||e};
    }
    return {status: kv_status_str(kv), error: ''+(kv?.error||'no answer')};
  });
  return res.checking ? {status: 'checking'} : res;
}

// the ending of a domain: the one of the site the user is on, '.pub.site'
// on localhost or an IP address
function domain_ending(){
  let h = location.hostname.split('.');
  let last = h.at(-1);
  if (last=='localhost' || last==+last || h.length==1)
    return '.pub.site';
  return '.'+h.slice(-2).join('.');
}

// The domain name field of Register Domain and Get Domain: the name between
// 'https://' and the ending, and below it whether the name is valid and
// available. valid: a name that is not invalid and not taken.
function Domain_name_field({netconf, value: name, onChange, onValid}){
  const name_valid = domain_name_valid(name);
  const kv = useKvStatus(netconf, name_valid ? 'dns/'+name : '');
  const status = name && !name_valid ? 'invalid' : kv.status;
  const error = kv.error;
  const valid = !!name && status!='taken' && status!='invalid';
  useEffect(()=>{ onValid(valid); }, [valid]);
  const msg = (color, text)=>
    <div className="mt4 small" style={{color}}>{text}</div>;
  return (
    <div className="mt16">
      <label>Domain name:</label>
      <div className="row center mt4 mono">
        <span>https://</span>
        <input
          placeholder="your-domain"
          value={name}
          onChange={e=>onChange(e.target.value.trim().toLowerCase())}
          className="flex1 small mono"
        />
        <span>{domain_ending()}</span>
      </div>
      {status=='invalid' && msg('var(--err)', 'Invalid domain name')}
      {status=='checking' && msg('var(--muted)', 'Checking availability...')}
      {status=='available' && msg('var(--ok)', 'Domain is available')}
      {status=='taken' && msg('var(--err)', <>Domain is taken - <a
        href={'https://whois'+domain_ending()+'/?q='+name+domain_ending()}
        target="_blank" rel="noopener">who holds it?</a></>)}
      {status=='error' && msg('var(--err)', 'Cannot check the domain: '+error)}
    </div>
  );
}

// The website source field of Get Domain: shows what domain_src.js says
// of the text. src: its src_parse(). check: its src_check()
function Webapp_src_field({value, onChange, onValid, src, check}){
  const [focus, setFocus] = useState(false);
  const valid = !!src.val && !check.checking;
  useEffect(()=>{ onValid(valid); }, [valid]);
  const msg = (cls, text)=>text &&
    <div className={'mt4 small '+cls}>{text}</div>;
  return (
    <Field label="Website source code (npm, github, gitlab):" value={value}
      onChange={v=>onChange(v[0]=='{' ? v : v.trim())}
      onFocus={()=>setFocus(true)} onBlur={()=>setFocus(false)}
      rows={value.split('\n').length} spellCheck={false}
      placeholder="git://github.com/lif-zone/lif-basic or npm:lif-basic" mono>
      {msg('err', src.error)}
      {msg('err', src.warn)}
      {focus && src.hints?.map(k=>(
        <div key={k.prefix} className="mt4 small mono muted">
          <b>{k.example.slice(0, src.typed)}</b>{k.example.slice(src.typed)}
        </div>
      ))}
      {msg('muted', src.info)}
      {msg('warn', src.note)}
      {(focus || !src.hints) && src.suggest && msg('', <a
        href={src.suggest.url||'#'} target="_blank" rel="noopener"
        onMouseDown={e=>e.preventDefault()} onClick={e=>{
          if (!src.suggest.url)
            e.preventDefault();
          onChange(src.suggest.value);
        }}>{src.suggest.text}</a>)}
      {msg('muted', check.checking && 'Checking…')}
      {msg('ok', check.ok)}
      {msg('err', check.warn && <>{check.warn}{check.link && <> (<a
        href={check.link} target="_blank" rel="noopener">package.json</a>)
        </>}</>)}
    </Field>
  );
}

// Raw KV add screen (devtools)
function Kv_add_raw_screen({wallet, nav}){
  const {netconf} = wallet;
  const form = useForm({key: '', val: ''});
  const {key: kv_key, val: kv_val} = form.v;
  const {status: nameStatus, error: nameError} = useKvStatus(netconf,
    kv_key.trim());
  const [valError, setValError] = useState(false);
  return (
    <Tx_form wallet={wallet} nav={nav} form={form} title="Write Key/Value"
      build={fee=>kv_tx_add({wallet, key: kv_key.trim(), val: kv_val.trim(),
        fee})}
      valid={!!kv_key.trim() && !!kv_val.trim() && nameStatus!='taken' &&
        !valError}
      sent="Key/value sent!" text="Send" busy="Sending…">
      <Field label="Key:" value={kv_key}
        onChange={v=>form.set('key', v.trim())}
        placeholder="e.g. dns/myname" mono>
        {nameStatus=='checking' &&
          <div className="mt4 small muted">Checking…</div>}
        {nameStatus=='available' &&
          <div className="mt4 small ok">Key is available</div>}
        {nameStatus=='taken' &&
          <div className="mt4 small err">Key is taken</div>}
        {nameStatus=='error' &&
          <div className="mt4 small err">
            Cannot check the key: {nameError}
          </div>}
      </Field>
      <Field label="Value:" value={kv_val}
        onChange={v=>{
          form.set('val', v);
          try {
            JSON.parse(v);
            setValError(false);
          } catch { setValError(true); }
        }}
        rows={5} placeholder={'{"webapp": "lif:git/..."}'} mono>
        {valError && <div className="mt4 small err">Invalid JSON</div>}
      </Field>
    </Tx_form>
  );
}

// KV Name Transfer Screen
function Kv_send_screen({wallet, kv_d, nav}){
  const form = useForm({to: ''});
  const saddr_to = fee_addr(wallet, form.v.to);
  return (
    <Tx_form wallet={wallet} nav={nav} form={form} title="Transfer Name"
      build={fee=>kv_tx_send({wallet, kv_d, saddr_to, fee})}
      sent="Name transferred!" text="Transfer" busy="Transferring…">
      <div className="mt8 small muted">
        Transferring: <span className="mono">{kv_d.key}</span>
      </div>
      <Addr_field {...form.field('to')} netconf={wallet.netconf} />
    </Tx_form>
  );
}

// KV Name Edit Screen
function Kv_edit_screen({wallet, kv_d, nav}){
  return (
    <Tx_form wallet={wallet} nav={nav} title="Edit Domain Name"
      build={fee=>kv_tx_edit({wallet, kv_d, fee})}
      sent="Name updated!" text="Save" busy="Saving…">
      <div className="mt8 small muted">
        Name: <span className="mono">{kv_d.key}</span>
      </div>
      <div className="mt8 small muted">
        New value: <span className="mono">{kv_d.val}</span>
      </div>
    </Tx_form>
  );
}

function sub_dns(hostname){
  let v;
  let h = hostname.split('.').reverse();
  let sub_idx;
  if (h.length==1)
    sub_idx = 0; // LIF-DOMAIN
  else if (h[0]=='localhost')
    sub_idx = 1; // LIF-DOMAIN.localhost
  else
    sub_idx = 2; // LIF-DOMAIN.lif.zone
  return h.slice(sub_idx).reverse().join('.');
}

// the domain registration screen: key dns/NAME, value {webapp: SRC}.
// domain, webapp: of a /get_domain link
function Get_domain_screen({wallet, nav, domain='', webapp: _webapp=''}){
  const modal = useModal();
  const form = useForm({name: sub_dns(domain).toLowerCase(), webapp: _webapp});
  const {name, webapp} = form.v;
  const host = (name||'my-domain')+domain_ending();
  const src = src_parse(webapp, host);
  // the key: a source typed as it is can be a static website, in JSON not
  const check = useCheck(src.check && (src.json ? 'json ' : '')+src.check,
    ()=>src_check(src.check, src.json));
  const val = JSON.stringify(src_val(src, check)||{webapp});
  // a source with a problem is registered only after a question
  const confirm = async()=>{
    let warn = src_warn(webapp, src, check);
    return !warn || await modal.confirm(warn+' Register anyway?', 'Register');
  };
  return (
    <Tx_form wallet={wallet} nav={nav} form={form} title="Get Domain Name"
      valid={wallet_backed_up(wallet)} confirm={confirm}
      build={fee=>kv_tx_add({wallet, key: 'dns/'+name, val, fee})}
      fee_dep={val}
      sent="Domain registration sent!" text="Register" busy="Registering…">
      <Domain_name_field {...form.field('name')} netconf={wallet.netconf} />
      <Webapp_src_field {...form.field('webapp')} src={src} check={check} />
      {wallet.ls.mnemonic &&
        <Wallet_backup wallet={wallet} />
      }
    </Tx_form>
  );
}

// Login: a site asks the wallet to approve a request (login.js), and the
// wallet returns to the site with the answer.
// search: the query of the /login url: method, params (JSON), return (the
// url to return to: its origin is the site that asks)
function login_req(search){
  let q = new URLSearchParams(search), req = {method: q.get('method')};
  try {
    req.params = JSON.parse(q.get('params'));
    let url = new URL(req.return = q.get('return'));
    if (!['https:', 'http:'].includes(url.protocol))
      return {error: 'Invalid request'};
    req.origin = url.origin;
  } catch(e){
    return {error: 'Invalid request'};
  }
  if (req.method!='login' || !req.params)
    return {error: 'Unknown request: '+req.method};
  return req;
}

// the wallet that holds a key, and its address that holds it
async function kv_owner(key){
  for (let wallet of OV(wallets_get())){
    if (wallet.ls.network!='lif' || wallet_is_watch(wallet))
      continue;
    await wallet_fetch(wallet);
    let k = wallet.c.ownedKeys.find(k=>k.key==key && k._kstatus!='spent');
    if (!k)
      continue;
    let {scriptPubKey: spk} = wallet.c.transactions
      .find(t=>t.tx_hash==k.tx)._vtx.vout[k.vout];
    let address = spk.address || spk.addresses?.[0];
    let addr = wallet.c.addrs.find(a=>a.address==address);
    if (addr?.keyPair)
      return {wallet, addr};
  }
}

function Login_screen({search}){
  const req = useMemo(()=>login_req(search), [search]);
  // undefined: looking for the owner. null: no wallet holds the name
  const [owner, set_owner] = useState();
  const [error, set_error] = useState(req.error);
  const {name, text, key, expires} = req.params||{};
  useEffect(()=>{
    (async()=>{
      if (req.error)
        return;
      try {
        set_owner(await kv_owner('dns/'+name)||null);
      } catch(e){
        set_error('Cannot check your wallets: '+(e.message||e));
      }
    })();
  }, []);
  const message = useMemo(()=>owner && login_message({origin: req.origin,
    name, text, address: owner.addr.address, key,
    issued: new Date().toISOString(), expires}), [owner]);
  const valid = message && login_parse(message) && Date.parse(expires);
  const answer = res=>location.assign(wallet_response_url(req.return,
    {method: 'login', ...res}));
  const approve = ()=>answer({result: {address: owner.addr.address, message,
    signature: sign_message(message, owner.addr.keyPair,
    owner.wallet.network)}});
  const host = req.origin && new URL(req.origin).host;
  if (error)
    return <Screen title="Log in"><p className="err">{error}</p></Screen>;
  return (
    <Screen title="Log in">
      <p><b>{host}</b> asks you to log in as the owner of <b>{name}</b>.</p>
      {owner===undefined &&
        <p className="muted">Looking for {name} in your wallets…</p>}
      {owner===null &&
        <p className="err">None of your wallets holds {name}.</p>}
      {owner && !valid && <p className="err">Invalid request</p>}
      {valid && <>
        <p className="small">Wallet: {owner.wallet.ls.name}. Valid until{' '}
          {new Date(expires).toLocaleString()}. You sign this text:</p>
        <pre className="pre_box mt8">{message}</pre>
      </>}
      <div className="row mt16">
        <button onClick={()=>answer({error: 'rejected'})}>
          Back to {host}
        </button>
        {valid &&
          <button onClick={approve} className="btn_main">Log in</button>}
      </div>
    </Screen>
  );
}

// Settings Screen
function Settings_screen({nav}){
  // the wallet of an address, or one transaction of it
  const onLocateAddr = (wallet_id, tx, walletAddrs)=>{
    nav.go('wallet_info', {wallet_id});
    if (tx)
      nav.go('tx_info', {tx, walletAddrs});
  };
  const modal = useModal();
  const {ls, netconf: netconfs} = settings;
  const [electrum, set_electrum] = useState(()=>{
    const s = {};
    for (const key in netconfs)
      s[key] = settings.netconf[key].electrum;
    return s;
  });
  const handleSave = async()=>{
    for (const key in netconfs){
      const v = electrum[key].trim();
      ls.netconf[key].electrum = v || settings.netconf_def[key].electrum;
    }
    settings_save();
    await modal.alert('Settings saved');
  };
  const handleReset = (key)=>{
    set_electrum(v=>({...v, [key]: settings.netconf_def[key].electrum}));
  };
  const [spv, set_spv] = useState(()=>settings.ls.spv);
  const on_spv_change = v=>{
    set_spv(v);
    settings.ls.spv = v;
    settings_save();
  };
  const [devtools, set_devtools] = useState(()=>!!settings.ls.devtools);
  const onDevToolsToggle = v=>{
    set_devtools(v);
    settings.ls.devtools = !!v;
    settings_save();
  };
  const [locateAddr, setLocateAddr] = useState('');
  const [locateResult, setLocateResult] = useState(null);
  const handleLocate = ()=>{
    const q = locateAddr.trim();
    if (!q)
      return;
    const is_txid = /^[0-9a-f]{64}$/i.test(q);
    const result = is_txid ? wallet_locate_txid(q) : wallet_locate_addr(q);
    setLocateResult(result||'not_found');
  };
  return (
    <Screen title="Settings">
      <h3 className="mt16">ElectrumX Servers</h3>
      <p className="mt4 small muted">
        Configure the ElectrumX server URL for each network.
      </p>
      {OE(netconfs).filter(([key])=>
        (devtools&&settings.ls.show_testnet) || !netconfs[key]?.test)
        .map(([key, nc])=>(
        <div key={key} className="mt16">
          <label className="bold">{nc.name}:</label>
          <div className="row mt4">
            <input
              value={electrum[key]}
              onChange={e=>set_electrum(v=>({...v, [key]: e.target.value}))}
              className="flex1 small mono"
            />
            <button className="btn_round" onClick={()=>handleReset(key)}
              title="Reset to default">↺</button>
          </div>
        </div>
      ))}
      <button onClick={handleSave} className="mt24 btn_main">
        Save Settings
      </button>
      <h3 className="mt24">Locate Address</h3>
      <div className="row mt4">
        <input
          value={locateAddr}
          onChange={e=>{
            setLocateAddr(e.target.value);
            setLocateResult(null);
          }}
          onKeyDown={e=>e.key=='Enter' && handleLocate()}
          placeholder="bc1… lif1… or txid"
          className="flex1 small mono"
        />
        <button onClick={handleLocate}>Find</button>
      </div>
      {locateResult=='not_found' && (
        <div className="mt8 err">Not found</div>
      )}
      {locateResult && locateResult!='not_found' && (
        <div className="mt8">
          {locateResult.txs.length ? 'Found in' : 'Belongs to'}{' '}
          <span
            onClick={()=>onLocateAddr(locateResult.wallet.ls.id, null,
              locateResult.walletAddrs)}
            className="link"
          >
            {locateResult.wallet.ls.name}
          </span>
          {!locateResult.txs.length && ' — no transactions yet'}
          {locateResult.addrInfo && (
            <div className="mt4 small mono muted">
              {(()=>{
                const {wallet, addrInfo} = locateResult;
                const ap = wallet.ls.derivPath || hd_path_def(wallet.netconf);
                return `${ap}/${addrInfo.chain}/${addrInfo.index}`;
              })()}
            </div>
          )}
          {locateResult.txs.map((tx, i)=>(
            <div key={i} className="mt4">
              <span
                onClick={()=>onLocateAddr(locateResult.wallet.ls.id, tx,
                  locateResult.walletAddrs)}
                className="link small mono"
              >
                {tx.tx_hash}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="mt24">
        {[['full', 'Full SPV'], ['medium', 'Medium SPV'],
          ['light', 'Light SPV']].map(([v, label])=>
          <label key={v} className="row center mt4 pointer">
            <input
              type="radio"
              name="spv_mode"
              checked={spv==v}
              onChange={()=>on_spv_change(v)}
            />
            {label}
          </label>)}
      </div>
      <div className="mt16">
        <button onClick={async()=>{
          await db_clear_all();
          location.reload();
        }}>Clear cache - force refresh</button>
      </div>
      <div className="mt16">
        <label className="row center pointer">
          <input
            type="checkbox"
            checked={devtools}
            onChange={e=>onDevToolsToggle(e.target.checked)}
          />
          Enable Developer Tools
        </label>
        {devtools && (
          <button onClick={()=>nav.go('devtools')} className="mt8">
            Developer Tools
          </button>
        )}
      </div>
    </Screen>
  );
}

// Developer Tools Screen
function Devtools_screen(){
  const [lifServer, setLifServer] = useState(lif_server_get);
  const [lifnode_cmd, set_lifnode_cmd] = useState(null);
  const [lifnode_res, set_lifnode_res] = useState(null);
  const [dev_target, set_dev_target] = useState(()=>!!settings.ls.dev_target);
  const [show_testnet, set_show_testnet] = useState(()=>
    !!settings.ls.show_testnet);
  const [mine_slave, set_mine_slave] = useState(()=>
    settings.ls.mine_slave||'');
  const on_dev_target_toggle = v=>{
    settings.ls.dev_target = !!v;
    set_dev_target(v);
    settings_save();
  };
  const on_show_testnet_toggle = v=>{
    settings.ls.show_testnet = !!v;
    set_show_testnet(v);
    settings_save();
  };
  const on_mine_slave_toggle = v=>{
    settings.ls.mine_slave = v;
    mine_slave_set(v);
    set_mine_slave(v);
    settings_save();
  };
  const handleServerChange = (val)=>{
    setLifServer(val);
    lif_server_set(val);
  };
  const handle_lifnode_post = async(uri)=>{
    const url = `${lifServer}${uri}`;
    set_lifnode_cmd(`curl -X POST ${url}`);
    set_lifnode_res(null);
    try {
      const res = await fetch(url, {method: 'POST'});
      if (!res.ok)
        throw {message: res.statusText};
      set_lifnode_res(await res.json());
    } catch(e){
      set_lifnode_res({error: e.message});
    }
  };
  const handle_reset_mempool = async()=>handle_lifnode_post('/reset_mempool');
  const handle_mine_block = async()=>handle_lifnode_post('/mine');
  return (
    <Screen title="Developer Tools">
      <div className="mt16">
        <button onClick={wallet_cache_clear}>Clear Cache</button>
        <p className="mt8 small muted">
          Clears all cached wallet data and re-fetches from Electrum.
        </p>
      </div>
      <div className="mt24">
        <label className="row center pointer">
          <input
            type="checkbox"
            checked={show_testnet}
            onChange={e=>on_show_testnet_toggle(e.target.checked)}
          />
          Enable tLIF tBTC testnet
        </label>
      </div>
      <div className="mt24">
        <label className="row center pointer">
          <input
            type="checkbox"
            checked={dev_target}
            onChange={e=>on_dev_target_toggle(e.target.checked)}
          />
          Test real world target (10min hashing at 6.6M H/s)
        </label>
      </div>
      <Field label="Slave test options (slave alt:xx remote):"
        value={mine_slave} onChange={on_mine_slave_toggle} placeholder="" />
      <div className="mt24">
        <label className="bold">Lifcoin Server:</label>
        <div className="row mt4">
          <input
            value={lifServer}
            onChange={e=>handleServerChange(e.target.value)}
            placeholder={LIF_SERVER_DEF}
            className="flex1 small mono"
          />
          <button className="btn_round"
            onClick={()=>handleServerChange(LIF_SERVER_DEF)}
            title="Reset to default">↺</button>
        </div>
      </div>
      <div className="row mt16">
        <button onClick={handle_reset_mempool}>Reset lifcoin mempool</button>
        <button onClick={handle_mine_block}>Mine lifcoin block</button>
      </div>
      {lifnode_cmd && (
        <pre className="pre_box mt8">
          {lifnode_cmd}{'\n'}
          {lifnode_res ? JSON.stringify(lifnode_res, null, 2) : 'Fetching...'}
        </pre>
      )}
    </Screen>
  );
}

// Shared components
// the title and the width of a screen
function Screen({title, wide, children}){
  return (
    <div className={wide ? 'form_wide' : 'form'}>
      <h3>{title}</h3>
      {children}
    </div>
  );
}

// a label and its input (rows: a textarea). children: the lines below it
function Field({label, value, onChange, mono, children, ...props}){
  const Input = props.rows ? 'textarea' : 'input';
  return (
    <div className="mt16">
      <label>{label}</label>
      <Input value={value} onChange={e=>onChange(e.target.value)}
        className={'field mt4'+(mono ? ' small mono' : '')} {...props} />
      {children}
    </div>
  );
}

// the button that sends a form: off while sending or when not valid
function Send_button({onClick, sending, disabled, text, busy}){
  return (
    <button onClick={onClick} disabled={sending||disabled}
      className="mt16 btn_main">{sending ? busy : text}</button>
  );
}

// a row of a table: a label and its value
function Row({label, mono, children}){
  return (
    <tr>
      <td className="td_key">{label}</td>
      <td className={mono ? 'small mono break_all' : undefined}>{children}</td>
    </tr>
  );
}

// Send
// sends a transaction: builds it, broadcasts it, shows its txid, and
// returns to the wallet
function useSend(wallet, nav){
  const modal = useModal();
  const [sending, setSending] = useState(false);
  const {explorer_tx} = wallet.netconf;
  const send = async(build, msg)=>{
    setSending(true);
    try {
      const {error, tx} = build();
      if (error)
        return await modal.alert(error);
      const txid = tx.getId();
      const ret = await wallet_tx_send(wallet, tx);
      if (ret.error){
        await modal.alert(<>{ret.rejected ?
          'The server rejected the transaction.' :
          'No connection to the server.'} It is kept in the wallet, and
          will be tried again.
          <div className="mt8 small muted">Details: {ret.error}</div></>);
      } else {
        await modal.alert(<>{msg}<br/>TXID: {txid}{explorer_tx && <><br/>
          <a href={explorer_tx+txid} target="_blank"
            rel="noopener noreferrer">View in block explorer</a></>}</>);
      }
      nav.go('wallet_info');
    } catch(err){
      await modal.error(err);
    } finally {
      setSending(false);
    }
  };
  return {sending, send};
}

// a screen that sends a transaction: its fields (children), then the fee,
// the balance and the send button.
// build(fee): builds the transaction; without a fee: for its fee.
// form: its useForm(), when it has fields. valid: what else must hold.
// confirm(): asked before sending; false cancels. fee_dep: what else, when
// it changes, changes the fee
function Tx_form({wallet, nav, form, title, build, valid=true, confirm,
  fee_dep, sent, text, busy, children})
{
  const {sending, send} = useSend(wallet, nav);
  const [fee, setFee] = useState(()=>build().fee);
  const [bal_ok, set_bal_ok] = useState(true);
  useEffect(()=>{ setFee(build().fee); }, [form?.v, fee_dep]);
  return (
    <Screen title={title}>
      {children}
      <Fee_field value={fee} onChange={setFee} netconf={wallet.netconf} />
      <Balance_and_mine wallet={wallet} cost={fee} onSufficient={set_bal_ok} />
      <Send_button sending={sending}
        onClick={async()=>{
          if (!confirm || await confirm())
            send(()=>build(fee), sent);
        }}
        disabled={!valid||form?.valid===false||!bal_ok} text={text}
        busy={busy} />
    </Screen>
  );
}

// Screens
const screens = {
  home: Home_screen,
  wallet_add: Wallet_add_screen,
  wallet_info: Wallet_screen,
  wallet_send: Send_screen,
  wallet_receive: Receive_screen,
  wallet_settings: Wallet_settings_subscreen,
  wallet_sign_message: Sign_message_screen,
  wallet_sign_psbt: Sign_psbt_screen,
  wallet_get_domain: Get_domain_screen,
  wallet_kv_add_raw: Kv_add_raw_screen,
  wallet_mine: Mine_screen,
  wallet_mine_pool: Mine_pool_screen,
  tx_info: Tx_info_screen,
  coin_info: Coin_screen,
  send_coin: Send_coin_screen,
  kv_info: Kv_info_screen,
  kv_send: Kv_send_screen,
  kv_edit: Kv_edit_screen,
  settings: Settings_screen,
  devtools: Devtools_screen,
  login: Login_screen,
};

// the screens that have no wallet, and those a url cannot open: they show
// a transaction, a coin or a domain that the screen before gave them
const screens_no_wallet = ['home', 'wallet_add', 'settings', 'devtools'];
// the screens a url can open that sign: not for a wallet without keys
const screens_sign = ['wallet_get_domain', 'wallet_kv_add_raw'];
const screens_args = ['tx_info', 'coin_info', 'send_coin', 'kv_info',
  'kv_send', 'kv_edit'];

function App(){
  return (
    <Amount_provider><Modal_provider>
      <BrightWallet />
    </Modal_provider></Amount_provider>
  );
}
export default App;
