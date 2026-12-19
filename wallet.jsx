// wallet.jsx - bright wallet - BTC, LIF, multi-wallet support
import React, {useState, useEffect, useMemo, useRef, createContext,
  useContext, useCallback,
} from 'react';
import * as bitcoin from 'bitcoinjs-lib';
import * as bip39 from 'bip39';
import etask from 'lif-kernel/etask';
import {OE, OV, OA, ewait, esleep, CE, CEL, json, assert, str}
  from 'lif-kernel/util';
import {ipc_postmessage} from 'lif-kernel/rpc';
import {npm_parse} from 'lif-kernel/lpm';
const {split_ws} = str;
import {settings_get, settings_save, settings_cs_fetch,
  wallet_db_init, wallet_fetch, wallet_subscribe,
  wallet_add, wallet_del, wallet_update, wallets_get, wallet_get,
  hd_wallet, hd_path_def, hd_root, hd_xpub, hd_addr, addr_valid,
  _el, tx_send, tx_send_unsigned, psbt_sign, psbt_finalize_broadcast,
  kv_tx_send, kv_tx_edit, kv_tx_add, tx_broadcast,
  wallet_cache_clear, wallet_bal, wallet_locate_addr, wallet_locate_txid,
  kv_is_dns, LIF_SERVER_DEF, lif_server_get, lif_server_set,
  buf_to_hex, db_clear_all, parse_xpub, parse_xkey, xpub_derive_addr,
  sign_message, verify_message,
} from './wallet_db.js';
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
  const close = ()=>{ modal?.resolve(); setModal(null); };
  return (
    <Modal_context.Provider value={{alert}}>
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
            <button onClick={close} className="mt16 btn_main">OK</button>
          </div>
        </div>
      )}
    </Modal_context.Provider>
  );
}
function useModal(){ return useContext(Modal_context); }

// Ensure at least one LIF wallet exists
function ensure_lif_wallet(){
  const all = OV(wallets_get());
  if (all.some(w=>w.ls.network=='lif'))
    return;
  const mnemonic = bip39.generateMnemonic();
  const id = Date.now().toString();
  wallet_add({id, name: 'My first LIF wallet', network: 'lif', mnemonic,
    passphrase: '', derivPath: null});
}

// Select the best LIF wallet (highest balance)
function select_lif_wallet(){
  const lif = OV(wallets_get()).filter(w=>w.ls.network=='lif');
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
          mine_et = mine_instant({netconf, saddr, target});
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
          ret = {err: ''+err};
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
function BrightWallet(){
  const [wallets, setWallets] = useState(()=>{ ensure_lif_wallet(); return wallets_get(); });
  const [screen, setScreen] = useState('home');
  const [activeWalletId, setActiveWalletId] = useState(null);
  const [getDomain, setGetDomain] = useState(null);
  const [getDomain_webapp, setGetDomain_webapp] = useState('');
  const [selectedTxData, setSelectedTxData] = useState(null);
  const [selectedKeyData, setSelectedKeyData] = useState(null);
  const [selectedCoinData, setSelectedCoinData] = useState(null);
  const [cacheVer, setCacheVer] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [walletLoading, setWalletLoading] = useState(false);
  const [homeRefreshTick, setHomeRefreshTick] = useState(0);
  const [mineStart, setMineStart] = useState(false);
  const mining = useMining();
  useEffect(()=>{
    let params = new URL(location.href).searchParams;
    let raw = params.get('get_domain');
    if (raw){
      let domain = raw;
      const id = select_lif_wallet();
      setWallets(wallets_get());
      setActiveWalletId(id);
      setGetDomain(domain);
      // ?webapp=: the website source the domain is asked for
      setGetDomain_webapp(params.get('webapp')||'');
      setScreen('wallet_get_domain');
      return;
    }
    if (params.has('mine')){
      const id = select_lif_wallet();
      setWallets(wallets_get());
      setActiveWalletId(id);
      setScreen('wallet_mine');
    }
  }, []);
  const addWallet = (w_ls)=>{
    wallet_add(w_ls);
    setWallets(wallets_get());
  };
  const updateWallet = (id, changes)=>{
    OA(wallet_get(id).ls, changes);
    wallet_update(id);
    setWallets(wallets_get());
  };
  const deleteWallet = (id)=>{
    wallet_del(id);
    setWallets(wallets_get());
    setScreen('home');
    setActiveWalletId(null);
  };
  const wallet = wallet_get(activeWalletId);
  const goHome = ()=>setScreen('home');
  const goBack = ()=>{
    if (screen=='kv_send' || screen=='kv_edit')
      setScreen('kv_info');
    else if (screen=='send_coin')
      setScreen('coin_info');
    else if (screen=='coin_info')
      setScreen('tx_info');
    else if (screen=='tx_info' || screen=='kv_info')
      setScreen('wallet_info');
    else if (screen=='wallet_sign_message' || screen=='wallet_sign_psbt')
      setScreen('wallet_settings');
    else if (screen=='wallet_send' || screen=='wallet_receive' ||
      screen=='wallet_kv_add' || screen=='wallet_kv_add_raw' || screen=='wallet_settings' ||
      screen=='wallet_mine' || screen=='wallet_mine_pool' ||
      screen=='wallet_get_domain')
      setScreen('wallet_info');
    else if (screen=='devtools')
      setScreen('settings');
    else
      goHome();
  };
  return (
    <Mining_ctx.Provider value={mining}>
    <div className="app">
      <div className="header">
        <div className="row center">
          {screen!='home' &&
            <button onClick={goBack}>← Back</button>
          }
          <h1 className="title" onClick={goHome}>
            {wallet
              ? <Coin_icon netconf={wallet.netconf} size={32} />
              : <img src={import.meta.resolve('./bright.ico')} className="icon32" />}
            {wallet ? wallet.ls.name : 'LIF Wallet'}
          </h1>
        </div>
        <div className="row">
          {screen=='home' && <>
            <button onClick={()=>{
              for (let w of OV(wallets))
                w._refresh = true;
              setHomeRefreshTick(t=>t+1);
            }} title="Refresh" className="btn_round">↻</button>
            <button onClick={()=>setScreen('settings')} title="Settings" className="btn_round">⚙</button>
          </>}
          {screen=='wallet_info' && <>
            <button onClick={()=>setRefreshTick(t=>t+1)} disabled={walletLoading} title="Refresh" className="btn_round">
              {walletLoading ? '⏳' : '↻'}
            </button>
            <button onClick={()=>setScreen('wallet_settings')} title="Settings" className="btn_round">⚙</button>
          </>}
        </div>
      </div>
      {screen=='home' && (
        <Home_screen
          key={`${cacheVer}-${homeRefreshTick}`}
          wallets={wallets}
          onSelect={(id)=>{ setActiveWalletId(id); setScreen('wallet_info'); }}
          onAddNew={()=>setScreen('wallet_add')}
          onMine={(id)=>{ setActiveWalletId(id); setScreen('wallet_mine'); }}
          onMinePool={(id)=>{ setActiveWalletId(id); setScreen('wallet_mine_pool'); }}
        />
      )}
      {screen=='wallet_add' && (
        <Wallet_add_screen
          wallets={wallets}
          onAdd={(w_ls)=>{ addWallet(w_ls); setActiveWalletId(w_ls.id); setScreen('wallet_info'); }}
          onCancel={goHome}
        />
      )}
      {screen=='wallet_info' && wallet && (
        <Wallet_screen
          wallet={wallet}
          onDelete={()=>deleteWallet(wallet.ls.id)}
          onUpdate={(changes)=>updateWallet(wallet.ls.id, changes)}
          onSelectTx={(data)=>{ setSelectedTxData(data); setScreen('tx_info'); }}
          onSelectKey={(data)=>{ setSelectedKeyData(data); setScreen('kv_info'); }}
          onSend={()=>setScreen('wallet_send')}
          onReceive={()=>setScreen('wallet_receive')}
          onKvAdd={()=>setScreen('wallet_kv_add')}
          onKvAddRaw={()=>setScreen('wallet_kv_add_raw')}
          onSettings={()=>setScreen('wallet_settings')}
          onMine={()=>{ setScreen('wallet_mine'); }}
          onMinePool={()=>setScreen('wallet_mine_pool')}
          refreshTick={refreshTick}
          setWalletLoading={setWalletLoading}
        />
      )}
      {screen=='wallet_send' && wallet && (
        <Send_screen
          wallet={wallet}
          onSent={()=>setScreen('wallet_info')}
        />
      )}
      {screen=='wallet_receive' && wallet && (
        <Receive_screen
          address={wallet.c.receiveAddress}
          symbol={wallet.netconf.symbol}
          netconf={wallet.netconf}
        />
      )}
      {screen=='wallet_sign_message' && wallet && (
        <Sign_message_screen wallet={wallet} />
      )}
      {screen=='wallet_sign_psbt' && wallet && (
        <Sign_psbt_screen wallet={wallet} />
      )}
      {screen=='wallet_get_domain' && wallet && (
        <Get_domain_screen
          wallet={wallet}
          domain={getDomain}
          webapp={getDomain_webapp}
          onSent={()=>setScreen('wallet_info')}
        />
      )}
      {screen=='wallet_kv_add' && wallet && (
        <Kv_add_screen
          wallet={wallet}
          onSent={()=>setScreen('wallet_info')}
          onUpdate={(changes)=>updateWallet(wallet.ls.id, changes)}
        />
      )}
      {screen=='wallet_kv_add_raw' && wallet && (
        <Kv_add_raw_screen
          wallet={wallet}
          onSent={()=>setScreen('wallet_info')}
        />
      )}
      {screen=='wallet_settings' && wallet && (
        <Wallet_settings_subscreen
          wallet={wallet}
          onUpdate={(changes)=>updateWallet(wallet.ls.id, changes)}
          onDelete={()=>deleteWallet(wallet.ls.id)}
          onSignMessage={()=>setScreen('wallet_sign_message')}
          onSignPsbt={()=>setScreen('wallet_sign_psbt')}
        />
      )}
      {screen=='wallet_mine' && wallet && (
        <Mine_screen
          wallet={wallet}
          start={mineStart}
        />
      )}
      {screen=='wallet_mine_pool' && wallet && (
        <Mine_pool_screen
          wallet={wallet}
        />
      )}
      {screen=='tx_info' && selectedTxData && wallet && (
        <Tx_info_screen
          wallet={wallet}
          tx={selectedTxData.tx}
          walletAddrs={selectedTxData.walletAddrs}
          onViewCoin={(coin)=>{ setSelectedCoinData(coin); setScreen('coin_info'); }}
        />
      )}
      {screen=='coin_info' && selectedCoinData && wallet && (
        <Coin_screen
          wallet={wallet}
          coin={selectedCoinData}
          onSend={()=>setScreen('send_coin')}
        />
      )}
      {screen=='send_coin' && selectedCoinData && wallet && (
        <Send_coin_screen
          wallet={wallet}
          coin={selectedCoinData}
          onSent={()=>setScreen('wallet_info')}
        />
      )}
      {screen=='kv_info' && selectedKeyData && wallet && (
        <Kv_info_screen
          kv_d={selectedKeyData}
          onViewTx={(tx)=>{ setSelectedTxData({tx, netconf: wallet.netconf, walletAddrs: selectedKeyData._walletAddrs}); setScreen('tx_info'); }}
          onTransfer={()=>setScreen('kv_send')}
          onEdit={(newVal)=>{ setSelectedKeyData(d=>({...d, _val_orig: d.val, val: newVal})); setScreen('kv_edit'); }}
        />
      )}
      {screen=='kv_send' && selectedKeyData && wallet && (
        <Kv_send_screen
          wallet={wallet}
          kv_d={selectedKeyData}
          onSent={()=>setScreen('wallet_info')}
        />
      )}
      {screen=='kv_edit' && selectedKeyData && wallet && (
        <Kv_edit_screen
          wallet={wallet}
          kv_d={selectedKeyData}
          onSent={()=>setScreen('wallet_info')}
        />
      )}
      {screen=='settings' && (
        <Settings_screen
          onDevtools={()=>setScreen('devtools')}
          onBack={goHome}
          onLocateAddr={(walletId, tx, walletAddrs)=>{
            setActiveWalletId(walletId);
            if (tx){
              setSelectedTxData({tx, walletAddrs});
              setScreen('tx_info');
            } else
              setScreen('wallet_info');
          }}
        />
      )}
      {screen=='devtools' && (
        <Devtools_screen
          onCacheClear={async()=>{ await wallet_cache_clear(); setCacheVer(v=>v+1); }}
          onBack={()=>setScreen('settings')}
        />
      )}
    </div>
    </Mining_ctx.Provider>
  );
}

// Home Screen
function Home_screen({wallets, onSelect, onAddNew, onMine, onMinePool}){
  return (
    <div>
      <div className="cards mt16">
        {OV(wallets).map(wallet=>(
          <Wallet_card
            key={wallet.ls.id}
            wallet={wallet}
            onClick={()=>onSelect(wallet.ls.id)}
            onMine={()=>onMine(wallet.ls.id)}
            onMinePool={()=>onMinePool(wallet.ls.id)}
          />
        ))}
        <div className="card card_new" onClick={onAddNew}>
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
  const is_valid = wallet.ls.type=='watch' || wallet.ls.type=='zpub'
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
  const is_watch = wallet.ls.type=='watch' || wallet.ls.type=='zpub';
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
function Wallet_add_screen({wallets, onAdd, onCancel}){
  const [networkKey, setNetworkKey] = useState('lif');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const netconfs = settings.netconf;
  const [derivPath, setDerivPath] = useState(
    ()=>hd_path_def(netconfs['lif']));
  const [mnemonicInput, setMnemonicInput] = useState(bip39.generateMnemonic());
  const [xprivKey, setXprivKey] = useState('');
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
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
  const modal = useModal();
  const stopScan = ()=>{
    streamRef.current?.getTracks().forEach(t=>t.stop());
    streamRef.current = null;
    setScanning(false);
  };
  const startScan = async()=>{
    if (!window.BarcodeDetector)
      return await modal.alert('QR scanning not supported in this browser');
    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        {video: {facingMode: 'environment'}});
      streamRef.current = stream;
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
          let val = codes[0].rawValue.trim();
          let words = val.split(/\s+/);
          if ((words.length==12||words.length==24)
            && bip39.validateMnemonic(val.toLowerCase()))
          {
            setMnemonicInput(val.toLowerCase());
            setXprivKey('');
            stopScan();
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
            stopScan();
            return;
          }
          for (let [nk, nc] of OE(netconfs)){
            if (addr_valid(nc.network, val)){
              setNetworkKey(nk);
              setDerivPath(hd_path_def(nc));
              setMnemonicInput(val);
              setXprivKey('');
              stopScan();
              return;
            }
          }
          setError('QR code not recognized');
          stopScan();
          return;
        }
      } catch(e){}
      rafId = requestAnimationFrame(scan);
    };
    videoRef.current.onplay = ()=>{ rafId = requestAnimationFrame(scan); };
    return ()=>{ cancelAnimationFrame(rafId); };
  }, [scanning]);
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
    <div className="narrow">
      <div className="flex center between">
        <h2 className="m0">Add Wallet</h2>
        <div className="row">
          <button onClick={startScan}
            className="row center">
            <img src={import.meta.resolve('./qrcode.svg')}
              className="icon16" />
            Import from QR Code
          </button>
          {!showAdvanced && !xprivKey &&
            <button onClick={()=>setShowAdvanced(true)}>Advanced</button>
          }
        </div>
      </div>
      <div className="mt16">
        <label>Name:</label>
        <input
          value={name}
          onChange={e=>setName(e.target.value)}
          placeholder="My Wallet"
          className="field mt4"
        />
      </div>
      <div className="mt16">
        <label>Coin:</label>
        <div className="col mt4">
          {OE(netconfs).filter(([key])=>(settings.ls.devtools&&settings.ls.show_testnet)||!netconfs[key].test).map(([key, netconf])=>(
            <label key={key} className="row center pointer">
              <input
                type="radio"
                name="network"
                value={key}
                checked={networkKey==key}
                onChange={()=>{ setNetworkKey(key); setDerivPath(hd_path_def(netconf)); }}
              />
              <Coin_icon netconf={netconf} />
              {netconf.symbol} {netconf.name}
            </label>
          ))}
        </div>
      </div>
      {!xprivKey && <>
        <div className="mt16">
          <label>Wallet secret 12 words - WRITE THIS DOWN ON PAPER:</label>
          <textarea
            rows={4}
            placeholder={'Enter the 12 or 24 secret words of your wallet\nor enter '+pub_prefix+'... or '+addr_prefix+' for watch-only'}
            value={mnemonicInput}
            onChange={e=>setMnemonicInput(e.target.value)}
            className="field mt8"
          />
        </div>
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
          <div className="mt16">
            <label>Derivation path:</label>
            <input
              value={derivPath}
              onChange={e=>setDerivPath(e.target.value)}
              className="field mt4 small mono"
            />
          </div>
        )}
      </>}
      {xprivKey && (
        <div className="mt16">
          <label>Extended private key (imported from QR):</label>
          <div className="hash_box mt8 small mono break_all">
            {xprivKey}
          </div>
          <button onClick={()=>{ setXprivKey(''); setMnemonicInput(bip39.generateMnemonic()); }}
            className="mt8 small">
            Clear and use mnemonic instead
          </button>
        </div>
      )}
      {scanning && (
        <div className="overlay">
          <video ref={videoRef} autoPlay playsInline
            className="scan_video" />
          <button onClick={stopScan}
            className="btn_overlay">
            Cancel
          </button>
        </div>
      )}
      {error && <p className="mt8 err">{error}</p>}
      <div className="row mt16">
        <button className="btn_main" onClick={handleAdd}>Add Wallet</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

const kv_color = kstatus=>kstatus=='confirmed'?'var(--ok)':kstatus=='receiving'?'var(--warn)':'var(--err)';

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
function Wallet_screen({wallet, onDelete, onUpdate, onSelectTx,
  onSelectKey, onSend, onReceive, onKvAdd, onKvAddRaw,
  onSettings, onMine, onMinePool, refreshTick, setWalletLoading})
{
  const modal = useModal();
  const {netconf} = wallet;
  const [balance, setBalance] = useState(wallet.c.balance ?? null);
  const [transactions, setTransactions] = useState(wallet.c.transactions ?? []);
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
  // the hourglass of the refresh button: while updating from the network
  useEffect(()=>{ setWalletLoading?.(updating); }, [updating]);

  const is_watch = wallet.ls.type=='watch' || wallet.ls.type=='zpub';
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
        <button onClick={onReceive}>Receive</button>
        {!is_watch && <button onClick={onSend}>Send</button>}
        {wallet.ls.type=='zpub' && <button onClick={onSend}>Send (PSBT)</button>}
        {!is_watch && netconf.lif_kv && <button onClick={onKvAdd}>Get Domain Name</button>}
        {!is_watch && netconf.lif_kv && settings.ls.advanced && <button onClick={onKvAddRaw}>Get Key/Val</button>}
        {!is_watch && netconf.lif_kv && <button onClick={onMine}>Mine</button>}
        {!is_watch && netconf.lif_kv && settings.ls.advanced && <button onClick={onMinePool}>Mining pool</button>}
        {!is_watch && netconf.lif_kv && settings.ls.devtools && transactions.some(tx=>!tx.timestamp) && (
          <button onClick={async()=>{
            try {
              let res = await fetch(lif_server_get()+'/mine', {method: 'POST'});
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
                onClick={()=>onSelectKey({...k, _tx: transactions.find(t=>t.tx_hash==k.tx), _walletAddrs: new Set(allAddrs.map(a=>a.address))})}
                className="tx_row mt4"
              >
                <Kv_line kv_key={k.key} kv_val={json(k.val)} color={kv_color(k._kstatus)} />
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
              <button className="btn_main" onClick={()=>onMine()}>Mine and earn $LIF</button>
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
                    const saddr = v.scriptPubKey?.address||v.scriptPubKey?.addresses?.[0];
                    return (v.lif_kv && !addrSet.has(saddr)) ? v.lif_kv : [];
                  })
                : [];
              return (
                <li key={i}
                  onClick={()=>onSelectTx({tx, netconf, walletAddrs: addrSet})}
                  className="tx_row mt4 small"
                >
                  <div className="flex between">
                    <span>
                      {tx.timestamp
                        ? new Date(tx.timestamp*1000).toLocaleString()
                        : <span className="warn">unconfirmed</span>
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

function Wallet_settings_subscreen({wallet, onUpdate, onDelete, onSignMessage,
  onSignPsbt}){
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
  const is_watch = wallet.ls.type=='watch' || wallet.ls.type=='zpub';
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
    <div className="form">
      <h3 className="m0">Wallet Settings</h3>
      {showDelete && (
        <Wallet_delete onDelete={onDelete} onCancel={()=>setShowDelete(false)} />
      )}
      {showXpub && xpub_str && (
        <Xpub_export xpub={xpub_str} />
      )}
      {showBackup && (
        <Wallet_backup
          wallet={wallet}
          onUpdate={onUpdate}
          onCancel={()=>setShowBackup(false)}
          force
        />
      )}
      <div className="mt16">
        <label className="muted">Name</label>
        <input
          value={name}
          onChange={e=>setName(e.target.value)}
          onBlur={()=>onUpdate({name: name.trim()})}
          className="field mt4"
        />
      </div>
      <table className="w100 mt16">
        <tbody>
          <tr>
            <td className="td_key">Type</td>
            <td>{
              wallet.ls.type=='watch' ? 'Watch-only (Addresses)'
              : wallet.ls.type=='zpub' ? 'Watch-only (XPUB)'
              : 'HD Wallet'
            }</td>
          </tr>
          <tr>
            <td className="td_key">Network</td>
            <td>{netconf.name}</td>
          </tr>
          {!is_watch && <>
            <tr>
              <td className="td_key">Derivation path</td>
              <td className="small mono">{derivPath}</td>
            </tr>
            <tr>
              <td className="td_key">Passphrase</td>
              <td>{hasPassphrase ? 'Yes' : 'No'}</td>
            </tr>
          </>}
          {wallet.ls.type=='watch' && (
            <tr>
              <td className="td_key">Addresses</td>
              <td className="small mono break_all">{(wallet.ls.addresses||[]).join(', ')}</td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="col mt16">
        <button onClick={toggle_advanced}>
          Advanced: {advanced ? 'On' : 'Off'}
        </button>
        {!is_watch && wallet.ls.mnemonic &&
          <button onClick={()=>setShowBackup(true)}>Export/Backup Wallet</button>
        }
        {xpub_str &&
          <button onClick={()=>setShowXpub(!showXpub)}>Export read-only wallet</button>
        }
        {!is_watch &&
          <button onClick={onSignMessage}>Sign Message</button>
        }
        {!is_watch &&
          <button onClick={onSignPsbt}>Sign PSBT</button>
        }
        <button
          onClick={()=>setShowDelete(true)}
          className="btn_danger"
        >Delete Wallet</button>
      </div>
    </div>
  );
}

// Receive Screen
function Receive_screen({address, symbol, netconf}){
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
    <div className="form">
      <h3>Receive {symbol}</h3>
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
    </div>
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
  const handleSign = ()=>{
    setResult(null);
    if (!signAddr.trim())
      return void setResult({ok: false, msg: 'Enter an address'});
    if (!message.trim())
      return void setResult({ok: false, msg: 'Enter a message'});
    let addr_info = addrs.find(a=>a.address==signAddr.trim());
    if (!addr_info)
      return void setResult({ok: false,
        msg: 'Address not found in this wallet'});
    if (!addr_info.keyPair)
      return void setResult({ok: false,
        msg: 'No signing key for this address'});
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
    <div className="form">
      <h3 className="m0">Sign / Verify Message</h3>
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
        <div className="mt16">
          <label>Address:</label>
          <input value={signAddr}
            onChange={e=>setSignAddr(e.target.value)}
            placeholder={netconf.network.bech32+'1...'}
            className="field mt4 small mono"
          />
          <label className="block mt16">Message:</label>
          <textarea rows={4} value={message}
            onChange={e=>setMessage(e.target.value)}
            placeholder="Enter message to sign"
            className="field mt4"
          />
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
        <div className="mt16">
          <label>Address:</label>
          <input value={verifyAddr}
            onChange={e=>setVerifyAddr(e.target.value)}
            placeholder={netconf.network.bech32+'1...'}
            className="field mt4 small mono"
          />
          <label className="block mt16">Message:</label>
          <textarea rows={4} value={verifyMsg}
            onChange={e=>setVerifyMsg(e.target.value)}
            placeholder="Enter the original message"
            className="field mt4"
          />
          <label className="block mt16">Signature:</label>
          <textarea rows={3} value={verifySig}
            onChange={e=>setVerifySig(e.target.value)}
            placeholder="Paste base64 signature"
            className="field mt4 small mono"
          />
          <button onClick={handleVerify} className="mt8 btn_main">Verify</button>
        </div>
      )}
      {result && (
        <p className="mt8" style={{color: result.ok ? 'var(--ok)' : 'var(--err)'}}>{result.msg}</p>
      )}
    </div>
  );
}

// Sign PSBT Screen
function Sign_psbt_screen({wallet}){
  const modal = useModal();
  const {netconf, network} = wallet;
  const [phase, setPhase] = useState('scan');
  const [signedHex, setSignedHex] = useState('');
  const [scanning, setScanning] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const qrCanvasRef = useRef(null);
  const stopScan = ()=>{
    streamRef.current?.getTracks().forEach(t=>t.stop());
    streamRef.current = null;
    setScanning(false);
  };
  const startScan = async()=>{
    if (!window.BarcodeDetector)
      return void await modal.alert('QR scanning not supported');
    try {
      let stream = await navigator.mediaDevices.getUserMedia(
        {video: {facingMode: 'environment'}});
      streamRef.current = stream;
      setScanning(true);
    } catch(e){
      await modal.alert('Camera not available: '+e.message);
    }
  };
  useEffect(()=>{
    if (!scanning || !videoRef.current)
      return;
    videoRef.current.srcObject = streamRef.current;
    let detector = new window.BarcodeDetector({formats: ['qr_code']});
    let rafId;
    let scan = async()=>{
      try {
        let codes = await detector.detect(videoRef.current);
        if (codes.length){
          setPasteInput(codes[0].rawValue.trim());
          stopScan();
          return;
        }
      } catch(e){}
      rafId = requestAnimationFrame(scan);
    };
    videoRef.current.onplay = ()=>{ rafId = requestAnimationFrame(scan); };
    return ()=>{ cancelAnimationFrame(rafId); };
  }, [scanning]);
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
      if (!signed)
        return void await modal.alert(
          'No inputs matched this wallet\'s addresses');
      setSignedHex(psbt.toHex());
      setPhase('show');
    } catch(e){
      await modal.alert('Failed to sign: '+e.message);
    }
  };
  if (phase=='show')
    return (
      <div className="form">
        <h3>Signed PSBT</h3>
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
      </div>
    );
  return (
    <div className="form">
      <h3>Sign PSBT</h3>
      <p className="small muted">
        Scan or paste an unsigned PSBT to sign it with this wallet.
      </p>
      <div className="flex center between">
        <label>Unsigned PSBT:</label>
        <button onClick={startScan} title="Scan QR code"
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
      {scanning && (
        <div className="overlay">
          <video ref={videoRef} autoPlay playsInline
            className="scan_video" />
          <button onClick={stopScan}
            className="btn_overlay">
            Cancel
          </button>
        </div>
      )}
    </div>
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
          const et = mine_instant({netconf, saddr, target});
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
        err={info.err} />
      {!successV && (
        <div className="mt8">
          {!on
            ? <button className="btn_main" onClick={mine_start}>▶ Start mining</button>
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

// status: an event of a mining task, {status} or {err}. An error keeps the
// phase it happened in, and stays until the task is past its setup again.
function mine_status_set(info, status){
  if (status.err)
    return void(info.err = status.err);
  if (mine_status_active(status.status))
    info.err = null;
  info.status = status.status;
}

function Mine_progress({on, stats, symbol, successMsg, mode, status, err}){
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
      {err && (
        <div className="mt8 small err">
          Last status: {err}
        </div>
      )}
    </div>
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
  const def_stats = !on && !stats.hps && mine_stats_calc_default(cur_mode);
  const hps = stats.hps || (on ? 0 : def_stats.hps);
  const earn_hour = stats.earn_hour || (on ? 0 : def_stats.earn_hour);
  const elapsed = info.elapsed ||= 0;
  const last_err = info.err ||= null;
  const status = info.status ||= null;
  useEffect(()=>{
    if (start && !on)
      toggle(wallet, mode);
  }, []);
  const mode_shares_blocks = (info.mode||mode)=='instant' ? 'Shares' : 'Blocks';
  return (
    <div className="form">
      <h3>Mine for free</h3>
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
        status={status} err={last_err} />
      <table className="mt16">
        <tbody>
          <tr>
            <td className="td_key">Mined</td>
            <td><strong>
              <Amount sat={stats.win_v||0} signed symbol={symbol}/>
              {' '}({stats.win_n||0} wins)
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Speed Hash/second</td>
            <td><strong>{hps.toLocaleString()+' H/s'}</strong></td>
          </tr>
          <tr>
            <td className="td_key">Mined hashes</td>
            <td><strong>
              {(stats.total_h||0).toLocaleString()}
              {' / '}
              {(stats.win_h||0).toLocaleString()}
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Elapsed</td>
            <td><strong>
              {fmt_duration(elapsed)}
              {' / '}
              {fmt_duration(stats.win_time)}
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Expected earnings</td>
            <td><strong>
              <div>
                Hour: <Amount sat={earn_hour} signed symbol={symbol}/>
              </div>
              <div>
                Day: <Amount sat={earn_hour*24} signed symbol={symbol}/>
              </div>
              <div>
                Month: <Amount sat={earn_hour*30*24} signed symbol={symbol}/>
              </div>
            </strong></td>
          </tr>
        </tbody>
      </table>
    </div>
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
  const def_stats = !on && !stats.hps && mine_stats_calc_default('pool');
  const hps = stats.hps || (on ? 0 : def_stats.hps);
  const earn_hour = stats.earn_hour || (on ? 0 : def_stats.earn_hour);
  const elapsed = info.elapsed ||= 0;
  const last_err = info.err ||= null;
  const status = info.status ||= null;
  const balance = wallet.c.balance ?? null;
  const sufficient = balance!==null && balance>=50*1e8;
  const toggle = ()=>pool_toggle(wallet);
  return (
    <div className="form">
      <h3>Mining pool server</h3>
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
        err={last_err} />
      <table className="mt16">
        <tbody>
          <tr>
            <td className="td_key">Blocks mined</td>
            <td><strong>{!stats.win_n ? '0' : (<>
              {''+stats.win_n} Blocks,{' '}
              <Amount sat={stats.win_v} signed symbol={symbol}/>
            </>)}</strong></td>
          </tr>
          <tr>
            <td className="td_key">Payouts</td>
            <td><strong>
              {!stats.pay_n ? '0' : (<>
                {''+stats.pay_n} TXs,{' '}
                <Amount sat={-stats.pay_v} signed symbol={symbol}/>
              </>)}
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Errors</td>
            <td><strong>
              {!stats.submit_err_n ? '0' :
                (<span className="err">
                  {''+stats.submit_err_n} Errors:{' '}{stats.submit_err}
                </span>)
              }
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Speed Hash/second</td>
            <td><strong>{hps.toLocaleString()+' H/s'}</strong></td>
          </tr>
          <tr>
            <td className="td_key">Mined hashes</td>
            <td><strong>
              {(stats.total_h||0).toLocaleString()}
              {' / '}
              {(stats.win_h||0).toLocaleString()}
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Elapsed</td>
            <td><strong>
              {fmt_duration(elapsed)}
              {' / '}
              {fmt_duration(stats.win_time)}
            </strong></td>
          </tr>
          <tr>
            <td className="td_key">Expected earnings</td>
            <td><strong>
              <div>
                Hour: <Amount sat={earn_hour} signed symbol={symbol}/>
              </div>
              <div>
                Day: <Amount sat={earn_hour*24} signed symbol={symbol}/>
              </div>
              <div>
                Month: <Amount sat={earn_hour*30*24} signed symbol={symbol}/>
              </div>
            </strong></td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// Key Detail Screen
function Kv_info_screen({kv_d, onViewTx, onTransfer, onEdit}){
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
    <div className="form_wide">
      <h3>Domain Name <span className="mono" style={{color: statusColor}}>{kv_d.key}</span></h3>
      {(()=>{ const dns = kv_is_dns(kv_d.key); return dns && (
        <div className="mt8">
          {domains.map(domain=>(
            <div key={domain}>
              <a href={`https://${dns}.${domain}`} target="_blank" rel="noreferrer">
                https://{dns}.{domain}
              </a>
            </div>
          ))}
        </div>
      ); })()}
      <div className="mt16">
        <div className="row center">
          <strong>Value:</strong>
          {!editing && !isSpent && <button onClick={startEdit} className="btn_small">Edit</button>}
        </div>
        {editing ? (()=>{
          let jsonErr = null;
          try { JSON.parse(editVal); } catch(e){ jsonErr = e.message; }
          return (<>
            <textarea
              rows={5}
              value={editVal}
              onChange={e=>setEditVal(e.target.value)}
              className="field mt4 small mono" style={{borderColor: jsonErr ? 'var(--err)' : undefined}}
            />
            {jsonErr && (
              <div className="mt4 small err">{jsonErr}</div>
            )}
            <div className="row mt8">
              <button className="btn_main" disabled={!!jsonErr}
                onClick={()=>{ onEdit(editVal); setEditing(false); }}>Save</button>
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
          <span className="small" style={{color: statusColor}}>{statusLabel}</span>
        </div>
        <div className="row mt8">
          {settings.ls.devtools && <button onClick={()=>onViewTx(tx)}>View Transaction</button>}
          {dns_name && <button
            onClick={()=>window.open(whois_url, '_blank', 'noopener')}>
            View WHOIS</button>}
          <button onClick={onTransfer} disabled={isSpent}
            className="btn_danger">
            Transfer Domain Name
          </button>
        </div>
      </>)}
    </div>
  );
}

// Coin Detail Screen
function Coin_screen({wallet, coin, onSend}){
  const {txHash, voutIndex, value, address} = coin;
  const {ls, netconf} = wallet;
  const allAddrs = wallet.c.addrs||[];
  const utxos = wallet.c.utxos||[];
  const transactions = wallet.c.transactions||[];
  const addrInfo = allAddrs.find(a=>a.address==address);
  const accountPath = ls.derivPath || hd_path_def(netconf);
  const fullPath = addrInfo ? `${accountPath}/${addrInfo.chain}/${addrInfo.index}` : null;
  const isSpent = !(utxos||[]).some(u=>u.tx_hash==txHash && u.tx_pos==voutIndex);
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
    const info = hd_addr(netconf.network, root, accountPath, addrInfo.chain, addrInfo.index);
    publicKey = buf_to_hex(info.keyPair.publicKey);
    if (showPrivKey)
      privateKey = buf_to_hex(info.keyPair.privateKey);
  }
  const Row = ({label, val})=>(
    <tr>
      <td className="td_key">{label}</td>
      <td className="small mono break_all">{val}</td>
    </tr>
  );
  return (
    <div className="box">
      <h3 className="m0">Coin Details</h3>
      <table className="w100">
        <tbody>
          <Row label="TX" val={txHash} />
          <Row label="Output index" val={voutIndex} />
          <Row label="Value" val={<Amount sat={value} symbol={netconf.symbol} />} />
          <Row label="Status" val={isSpent ? 'Spent' : <span className="ok">Unspent</span>} />
          {isSpent && spendingTx && <>
            <Row label="Spending TX" val={spendingTx} />
            <Row label="Spending input" val={spendingInputIdx} />
          </>}
          {isSpent && !spendingTx && <Row label="Spending TX" val="(not in wallet history)" />}
          {fullPath && <Row label="Derivation path" val={fullPath} />}
          {address && <Row label="Address" val={address} />}
          {publicKey && <Row label="Public key" val={publicKey} />}
          {privateKey && <Row label="Private key" val={privateKey} />}
        </tbody>
      </table>
      <div className="row mt16">
        {!isSpent && <button onClick={onSend}>Send</button>}
        {addrInfo && (
          <button onClick={()=>setShowPrivKey(v=>!v)}>
            {showPrivKey ? 'Hide private key' : 'View private key'}
          </button>
        )}
      </div>
    </div>
  );
}

// Tx Detail Screen
function Tx_info_screen({tx, wallet, walletAddrs, onViewCoin}){
  const date = tx.timestamp ? new Date(tx.timestamp*1000).toLocaleString()
    : null;
  const positive = tx.amount>=0;
  const {netconf} = wallet;
  const {symbol} = netconf;
  const voutAddr = (vout)=>vout.scriptPubKey?.address
    || vout.scriptPubKey?.addresses?.[0] || '?';
  return (
    <div className="form_wide">
      <h3>{wallet.ls.name} transaction</h3>
      <div className="mt8">
        <strong>Date:</strong> {date || <span className="warn">unconfirmed</span>}
      </div>
      {tx.height>0 &&
        <div className="mt4"><strong>Block:</strong> {tx.height}</div>
      }
      {tx.amount!==undefined &&
        <div className="mt4">
          <strong>Amount:</strong>{' '}
          <Amount sat={tx.amount} symbol={symbol} signed />
        </div>
      }
      <div className="mt8"><strong>TXID: </strong>
        {netconf.explorer_tx && (
          <a href={netconf.explorer_tx+tx.tx_hash} target="_blank" rel="noreferrer">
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
          const value = vin._prevVout ? Math.round(vin._prevVout.value*1e8) : null;
          const ours = walletAddrs.has(addr);
          const color = ours ? 'var(--err)' : 'inherit';
          return (
            <div key={i} className="mt4">
              <div className="small mono" style={{color}}>
                {addr}{value!==null && <> <Amount sat={-value} symbol={symbol} signed /></>}{ours && ' ← yours'}
              </div>
              {(vin._prevVout?.lif_kv||[]).map((kv, j)=>(
                <Kv_line key={j} kv_key={kv.key} kv_val={json(kv.val)} color={color} fontSize={11} mt={2} />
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
                    onClick={()=>onViewCoin?.({txHash: tx.tx_hash, voutIndex: i,
                      value, address: addr})}
                  > ← yours</span>
                )}
              </div>
              {(vout.lif_kv||[]).map((kv, j)=>(
                <Kv_line key={j} kv_key={kv.key} kv_val={json(kv.val)} color={color} fontSize={11} mt={2} />
              ))}
            </div>
          );
        })}
        {tx.fee>0 && (
          <div className="mt8">
            <strong>Fee:</strong> <Amount sat={-tx.fee} symbol={symbol} signed />
          </div>
        )}
      </>)}
    </div>
  );
}

function useFormValid(){
  const [states, setStates] = useState({});
  const setValid = (key, valid)=>{
    setStates(s=>s[key]===valid ? s : {...s, [key]: valid});
  };
  const isValid = OV(states).every(Boolean);
  return {setValid, isValid};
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
    const usd_raw = Math.abs(sat)/1e8*usd_price;
    let usd_str;
    if (usd_raw>=0.01)
      usd_str = (Math.ceil(usd_raw*100)/100).toFixed(2);
    else if (usd_raw==0)
      usd_str = '0.00';
    else {
      let digits = Math.max(2, -Math.floor(Math.log10(usd_raw))+1);
      usd_str = usd_raw.toFixed(digits);
    }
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
        <Amount_field value={value} onChange={onChange} symbol={symbol} min={1} autoFocus
          onBlur={()=>setEditing(false)} />
      ) : (
        <>
          <Amount sat={value} symbol={symbol} cost />
          <button onClick={()=>setEditing(true)} className="btn_small">✎</button>
        </>
      )}
    </div>
  );
}

function Addr_field({value, onChange, netconf, onValid, placeholder='Recipient address'}){
  const modal = useModal();
  const valid = addr_valid(netconf.network, value);
  const err = value && !valid ? 'Invalid address' : '';
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  useEffect(()=>{ onValid?.(valid); }, [valid]);
  const stopScan = ()=>{
    streamRef.current?.getTracks().forEach(t=>t.stop());
    streamRef.current = null;
    setScanning(false);
  };
  const startScan = async()=>{
    if (!window.BarcodeDetector)
      return await modal.alert('QR scanning not supported in this browser');
    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        {video: {facingMode: 'environment'}});
      streamRef.current = stream;
      setScanning(true);
    } catch(e){
      await modal.alert('Camera not available: '+e.message);
    }
  };
  useEffect(()=>{
    if (!scanning || !videoRef.current) return;
    videoRef.current.srcObject = streamRef.current;
    const detector = new window.BarcodeDetector({formats: ['qr_code']});
    let rafId;
    const scan = async()=>{
      try {
        const codes = await detector.detect(videoRef.current);
        if (codes.length){
          onChange(codes[0].rawValue.trim());
          stopScan();
          return;
        }
      } catch(e){ /* ignore */ }
      rafId = requestAnimationFrame(scan);
    };
    videoRef.current.onplay = ()=>{ rafId = requestAnimationFrame(scan); };
    return ()=>{ cancelAnimationFrame(rafId); };
  }, [scanning]);
  return (
    <div>
      <div className="row mt8">
        <input
          placeholder={placeholder}
          value={value}
          onChange={e=>onChange(e.target.value.trim())}
          className="flex1" style={{...(err && {borderColor: 'var(--err)'})}}
        />
        <button onClick={startScan} title="Scan QR code"
          className="btn_icon noshrink">
          <img src={import.meta.resolve('./qrcode.svg')} className="icon20" />
        </button>
      </div>
      {err && <div className="mt4 small err">{err}</div>}
      {scanning && (
        <div className="overlay">
          <video ref={videoRef} autoPlay playsInline
            className="scan_video" />
          <button onClick={stopScan}
            className="btn_overlay">
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function Amount_field({value, onChange, symbol, onValid, onBlur, min=0, autoFocus}){
  const {mode, set_mode} = useContext(Amount_context);
  const usd_price = OV(settings.netconf).find(nc=>nc.symbol==symbol)?.usd||0;
  const sat_to_str = (sat, m)=>{
    sat = sat||0;
    if (m=='usd') return (sat/1e8*usd_price).toFixed(2);
    if (m=='sat') return ''+Math.round(sat);
    return (sat/1e8).toFixed(8);
  };
  const str_to_sat = (s, m)=>{
    const n = parseFloat(s)||0;
    if (m=='usd') return usd_price ? Math.round(n/usd_price*1e8) : 0;
    if (m=='sat') return Math.round(n);
    return Math.round(n*1e8);
  };
  const [str, setStr] = useState(()=>sat_to_str(value, mode));
  const strRef = useRef(str);
  strRef.current = str;
  const prev_mode = useRef(mode);
  const lastEmitted = useRef(str_to_sat(sat_to_str(value, mode), mode));
  useEffect(()=>{
    if (prev_mode.current==mode) return;
    const sat = str_to_sat(strRef.current, prev_mode.current);
    setStr(sat_to_str(sat, mode));
    prev_mode.current = mode;
  }, [mode]);
  useEffect(()=>{
    if (value!==lastEmitted.current)
      setStr(sat_to_str(value, mode));
  }, [value]);
  const sat = str_to_sat(str, mode);
  const valid = sat >= min;
  useEffect(()=>{ onValid?.(valid); }, [valid]);
  const handle_change = v=>{
    setStr(v);
    const s = str_to_sat(v, mode);
    lastEmitted.current = s;
    onChange(s);
  };
  const handle_blur = ()=>{
    const s = str_to_sat(str, mode);
    setStr(sat_to_str(s, mode));
    lastEmitted.current = s;
    onChange(s);
    onBlur?.();
  };
  const unit_label = mode=='usd' ? '$ '+symbol : mode=='sat' ? 'sat '+symbol : symbol;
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
          onBlur={handle_blur}
          autoFocus={autoFocus}
          className="flex1" style={{...(!valid && str && {borderColor: 'var(--err)'})}}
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
function Send_screen({wallet, onSent}){
  const modal = useModal();
  const {netconf, network, c: {utxos=[], changeAddrInfo}} = wallet;
  const is_watch = wallet.ls.type=='watch' || wallet.ls.type=='zpub';
  const {setValid, isValid} = useFormValid();
  const [toAddress, setToAddress] = useState('');
  const [amountSat, setAmountSat] = useState(0);
  const [sending, setSending] = useState(false);
  const [fee, setFee] = useState(0);
  const [psbtHex, setPsbtHex] = useState('');
  const [psbtPhase, setPsbtPhase] = useState(null);
  const [copied, setCopied] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const qrCanvasRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const [scanning, setScanning] = useState(false);
  const bal = wallet_bal(wallet);
  const balOk = amountSat + fee <= bal;
  useEffect(()=>{ setValid('bal', balOk); }, [balOk]);
  useEffect(()=>{
    const value = amountSat || 1;
    const saddr_to = toAddress || changeAddrInfo?.address;
    if (!saddr_to)
      return;
    let r = is_watch
      ? tx_send_unsigned({wallet, saddr_to, value})
      : tx_send({wallet, saddr_to, value});
    setFee(r.fee||0);
  }, [amountSat, utxos]);
  const handleSendAll = ()=>setAmountSat(Math.max(1, bal - fee));
  const handleSend = async()=>{
    setSending(true);
    try {
      const {err, fee: _fee, tx} =
        tx_send({wallet, saddr_to: toAddress, value: amountSat, fee});
      if (err)
        throw Error(err);
      const txid = tx.getId();
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      const explorerLink = netconf.explorer_tx ? `\n${netconf.explorer_tx}${txid}` : '';
      await modal.alert(`Transaction sent!\nTXID: ${txid}${explorerLink}`);
      setToAddress('');
      setAmountSat(0);
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };
  const handleCreatePsbt = ()=>{
    let r = tx_send_unsigned({wallet, saddr_to: toAddress, value: amountSat,
      fee});
    if (r.err)
      return void modal.alert(r.err);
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
  const stopScan = ()=>{
    streamRef.current?.getTracks().forEach(t=>t.stop());
    streamRef.current = null;
    setScanning(false);
  };
  const startScanSigned = async()=>{
    if (!window.BarcodeDetector)
      return void await modal.alert('QR scanning not supported');
    try {
      let stream = await navigator.mediaDevices.getUserMedia(
        {video: {facingMode: 'environment'}});
      streamRef.current = stream;
      setScanning(true);
    } catch(e){
      await modal.alert('Camera not available: '+e.message);
    }
  };
  useEffect(()=>{
    if (!scanning || !videoRef.current)
      return;
    videoRef.current.srcObject = streamRef.current;
    let detector = new window.BarcodeDetector({formats: ['qr_code']});
    let rafId;
    let scan = async()=>{
      try {
        let codes = await detector.detect(videoRef.current);
        if (codes.length){
          setPasteInput(codes[0].rawValue.trim());
          stopScan();
          return;
        }
      } catch(e){}
      rafId = requestAnimationFrame(scan);
    };
    videoRef.current.onplay = ()=>{ rafId = requestAnimationFrame(scan); };
    return ()=>{ cancelAnimationFrame(rafId); };
  }, [scanning]);
  const symbol = netconf.symbol;
  const handleCopyPsbt = async()=>{
    navigator.clipboard.writeText(psbtHex);
    setCopied(true);
    await esleep(2000);
    setCopied(false);
  };
  const handleBroadcast = async()=>{
    let hex = pasteInput.trim();
    if (!hex)
      return;
    setSending(true);
    try {
      let txid = await psbt_finalize_broadcast(hex, netconf);
      await modal.alert('Transaction broadcast!\nTXID: '+txid);
      onSent?.();
    } catch(e){
      await modal.alert('Broadcast failed: '+e.message);
    } finally {
      setSending(false);
    }
  };
  if (psbtPhase=='show')
    return (
      <div className="form">
        <h3>Unsigned PSBT</h3>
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
            <button onClick={startScanSigned} title="Scan QR code"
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
            <button className="btn_main" onClick={handleBroadcast}
              disabled={sending||!pasteInput.trim()}>
              {sending ? 'Broadcasting…' : 'Broadcast'}
            </button>
            <button onClick={()=>setPsbtPhase(null)}>Back</button>
          </div>
        </div>
        {scanning && (
          <div className="overlay">
            <video ref={videoRef} autoPlay playsInline
              className="scan_video" />
            <button onClick={stopScan}
              className="btn_overlay">
              Cancel
            </button>
          </div>
        )}
      </div>
    );
  return (
    <div className="form">
      <h3>Send {symbol}{is_watch ? ' (PSBT)' : ''}</h3>
      <div className="row center">
        <Balance_available bal={bal} symbol={symbol} cost={amountSat+fee} />
        <button onClick={handleSendAll} className="btn_small nowrap">Send all funds</button>
      </div>
      <Addr_field value={toAddress} onChange={setToAddress} netconf={netconf} onValid={v=>setValid('addr',v)} />
      <Amount_field value={amountSat} onChange={setAmountSat} symbol={symbol} onValid={v=>setValid('amount',v)} min={1} />
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      {is_watch
        ? <button onClick={handleCreatePsbt} disabled={sending||!isValid}
            className="mt8 btn_main">
            Create PSBT
          </button>
        : <button onClick={handleSend} disabled={sending||!isValid}
            className="mt8 btn_main">
            {sending ? 'Sending…' : 'Send'}
          </button>
      }
      {scanning && (
        <div className="overlay">
          <video ref={videoRef} autoPlay playsInline
            className="scan_video" />
          <button onClick={stopScan}
            className="btn_overlay">
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

// Send Coin Screen (fund from single specific coin only)
function Send_coin_screen({wallet, coin, onSent}){
  const modal = useModal();
  const {netconf, c: {changeAddrInfo}} = wallet;
  const coinWallet = useMemo(()=>{
    const coinUtxo = (wallet.c.utxos||[]).find(u=>u.tx_hash==coin.txHash && u.tx_pos==coin.voutIndex);
    return {...wallet, c: {...wallet.c, utxos: coinUtxo ? [coinUtxo] : []}};
  }, []);
  const {setValid, isValid} = useFormValid();
  const [toAddress, setToAddress] = useState('');
  const [fee, setFee] = useState(()=>{
    const r = tx_send({wallet: coinWallet, saddr_to: changeAddrInfo.address, value: 1});
    return r.fee || 0;
  });
  const [amountSat, setAmountSat] = useState(()=>Math.max(1, coin.value - fee));
  const [sending, setSending] = useState(false);
  const coinOk = amountSat + fee <= coin.value;
  useEffect(()=>{ setValid('bal', coinOk); }, [coinOk]);
  useEffect(()=>{
    const value = amountSat || 1;
    const saddr_to = toAddress || changeAddrInfo.address;
    setFee(tx_send({wallet: coinWallet, saddr_to, value}).fee || 0);
  }, [amountSat]);
  const handleSend = async()=>{
    setSending(true);
    try {
      const {err, fee: _fee, tx} =
        tx_send({wallet: coinWallet, saddr_to: toAddress, value: amountSat, fee});
      if (err)
        throw Error(err);
      const txid = tx.getId();
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      const explorerLink = netconf.explorer_tx ? `\n${netconf.explorer_tx}${txid}` : '';
      await modal.alert(`Transaction sent!\nTXID: ${txid}${explorerLink}`);
      setToAddress('');
      setAmountSat(0);
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };
  const symbol = netconf.symbol;
  return (
    <div className="form">
      <h3>Send {symbol}</h3>
      <div className="mt4 small muted">
        Coin value: <Amount sat={coin.value} symbol={symbol} />
        {!coinOk && (
          <div className="mt4 small err">Insufficient coin value</div>
        )}
      </div>
      <Addr_field value={toAddress} onChange={setToAddress} netconf={netconf} onValid={v=>setValid('addr',v)} />
      <Amount_field value={amountSat} onChange={setAmountSat} symbol={symbol} onValid={v=>setValid('amount',v)} min={1} />
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      <button onClick={handleSend} disabled={sending||!isValid} className="mt8 btn_main">
        {sending ? 'Sending…' : 'Send'}
      </button>
    </div>
  );
}

function mnemonic_norm(mn){
  return split_ws(mn.toLowerCase()).join(' ');
}

// Wallet Backup Validate
function Wallet_backup({wallet, onUpdate, onCancel, force}){
  const [phase, setPhase] = useState('show');
  const [input, setInput] = useState('');
  const [done, setDone] = useState(false);
  if (done || (!force && wallet.ls.backup_date))
    return null;
  const mnemonic = wallet.ls.mnemonic;
  const hidden = mnemonic.replace(/[^\s]/g, '*');
  const words_match = mnemonic_norm(input)==mnemonic_norm(mnemonic);
  const handle_continue = ()=>{ onUpdate({backup_date: Date.now()}); setDone(true); onCancel?.(); };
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
          <button onClick={()=>setPhase('verify')}>I wrote it down on paper</button>
          {onCancel && <button onClick={onCancel}>Cancel</button>}
        </div>
      )}
      {phase=='verify' && (
        <>
          <div className="row mt8">
            <button onClick={handle_forgot}>I forgot the seed words</button>
            {onCancel && <button onClick={onCancel}>Cancel</button>}
          </div>
          <div className="mt16">
            <label>Re-enter your seed words from your backup:</label>
            <textarea
              rows={4}
              value={input}
              onChange={e=>setInput(e.target.value)}
              placeholder="Type your seed words here"
              className="field mt4 small mono"
            />
          </div>
          <button className="mt8 btn_main" disabled={!words_match} onClick={handle_continue}>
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

// a domain name: [a-z0-9-], no '-' at the beginning or the end, no '--'
const domain_name_valid = name=>/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);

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
// available. onStatus gets: null (empty), 'invalid', 'checking',
// 'available', 'taken' or 'error'.
function Domain_name_field({netconf, name, setName, onStatus}){
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  useEffect(()=>{
    let cancelled = false;
    (async()=>{
      if (!name){
        setStatus(null);
        return;
      }
      if (!domain_name_valid(name)){
        setStatus('invalid');
        return;
      }
      setStatus('checking');
      await esleep(500);
      if (cancelled)
        return;
      try {
        const kv = await _el(netconf).lif_kv_get('dns/'+name);
        if (cancelled)
          return;
        setError(''+(kv?.error||'no answer'));
        setStatus(kv_status_str(kv));
      } catch(e){
        if (cancelled)
          return;
        setError(''+(e.message||e));
        setStatus('error');
      }
    })();
    return ()=>{ cancelled = true; };
  }, [name]);
  useEffect(()=>{ onStatus?.(status); }, [status]);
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
          onChange={e=>setName(e.target.value.trim().toLowerCase())}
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

function webapp_valid(webapp){
  return /^[^\/]*:/.test(webapp) && !!npm_parse(webapp);
}

// The website source field of Register Domain and Get Domain
function Webapp_src_field({webapp, set_webapp, onStatus}){
  const status = !webapp ? null : webapp_valid(webapp) ? 'valid' : 'invalid';
  useEffect(()=>{ onStatus?.(status); }, [status]);
  return (
    <div className="mt16">
      <label>Website source code (npm, github, gitlab):</label>
      <input
        placeholder="git://github.com/lif-zone/lif-basic or npm:lif-basic"
        value={webapp}
        onChange={e=>set_webapp(e.target.value.trim())}
        className="field mt4 small mono"
      />
      {status=='invalid' &&
        <div className="mt4 small err">
          Invalid website source</div>}
    </div>
  );
}

// DNS Domain registration screen (simplified: key=dns/<name>, val={webapp:...})
function Kv_add_screen({wallet, onSent, onUpdate}){
  const modal = useModal();
  const {netconf} = wallet;
  const {setValid, isValid} = useFormValid();
  const [name, setName] = useState('');
  const [webapp, set_webapp] = useState('');
  const [sending, setSending] = useState(false);
  const [nameStatus, setNameStatus] = useState(null);
  const [webappStatus, set_webappStatus] = useState(null);
  const kv_key = ()=>'dns/'+name.trim();
  const kv_val = ()=>JSON.stringify({webapp: webapp.trim()});
  const [fee, setFee] = useState(0);
  const bal = wallet_bal(wallet);
  const balOk = fee <= bal;
  useEffect(()=>{ setValid('bal', balOk); }, [balOk]);
  useEffect(()=>{
    setFee(kv_tx_add({wallet, key: kv_key(), val: kv_val()}).fee);
  }, [name, webapp]);
  const handle_add = async()=>{
    if (!name.trim())
      return await modal.alert('Name is required');
    if (!domain_name_valid(name))
      return await modal.alert('Invalid domain name');
    if (!webapp.trim())
      return await modal.alert('Webapp is required');
    if (!webapp_valid(webapp))
      return await modal.alert('Invalid website source');
    setSending(true);
    try {
      const {fee: _fee, tx, err} = kv_tx_add({wallet, key: kv_key(),
        val: kv_val(), fee});
      if (err)
        throw Error(err);
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      await modal.alert(`Domain registration sent!\nTXID: ${tx.getId()}`);
      setName('');
      set_webapp('');
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="form">
      <h3>Register Domain</h3>
      <Domain_name_field netconf={netconf} name={name} setName={setName}
        onStatus={setNameStatus} />
      <Webapp_src_field webapp={webapp} set_webapp={set_webapp}
        onStatus={set_webappStatus} />
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      <Balance_and_mine wallet={wallet} cost={fee} onSufficient={ok=>setValid('bal', ok)} />
      {wallet.ls.mnemonic &&
        <Wallet_backup wallet={wallet} onUpdate={onUpdate} />
      }
      <button onClick={handle_add}
        disabled={sending||!isValid||!name||nameStatus=='taken'||
          nameStatus=='invalid'||webappStatus!='valid'}
        className="mt16 btn_main">
        {sending ? 'Registering…' : 'Register'}
      </button>
    </div>
  );
}

// Raw KV add screen (devtools)
function Kv_add_raw_screen({wallet, onSent}){
  const modal = useModal();
  const {netconf} = wallet;
  const {setValid, isValid} = useFormValid();
  const [kv_key, set_kv_key] = useState('');
  const [kv_val, set_kv_val] = useState('');
  const [sending, setSending] = useState(false);
  const [nameStatus, setNameStatus] = useState(null);
  const [valError, setValError] = useState(false);
  const [fee, setFee] = useState(0);
  const bal = wallet_bal(wallet);
  const balOk = fee <= bal;
  useEffect(()=>{ setValid('bal', balOk); }, [balOk]);
  useEffect(()=>{
    setFee(kv_tx_add({wallet, key: kv_key.trim(), val: kv_val.trim()}).fee);
  }, [kv_key, kv_val]);
  useEffect(()=>{
    (async()=>{
      const key = kv_key.trim();
      if (!key){
        setNameStatus(null);
        return;
      }
      setNameStatus('checking');
      await esleep(500);
      try {
        const kv = await _el(netconf).lif_kv_get(key);
        setNameStatus(kv_status_str(kv));
      } catch(e){
        setNameStatus('error');
      }
    })();
  }, [kv_key]);
  const handle_add = async()=>{
    if (!kv_key.trim())
      return await modal.alert('Key is required');
    if (!kv_val.trim())
      return await modal.alert('Value is required');
    setSending(true);
    try {
      const {fee: _fee, tx, err} = kv_tx_add({wallet, key: kv_key.trim(), val: kv_val.trim(), fee});
      if (err)
        await modal.alert(err);
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      await modal.alert(`Key/value sent!\nTXID: ${tx.getId()}`);
      set_kv_key('');
      set_kv_val('');
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="form">
      <h3>Write Key/Value</h3>
      <div className="mt16">
        <label>Key:</label>
        <input
          placeholder="e.g. dns/myname"
          value={kv_key}
          onChange={e=>set_kv_key(e.target.value.trim())}
          className="field mt4 small mono"
        />
        {nameStatus=='checking' && <div className="mt4 small muted">Checking…</div>}
        {nameStatus=='available' && <div className="mt4 small ok">Available</div>}
        {nameStatus=='taken' && <div className="mt4 small err">Already taken</div>}
      </div>
      <div className="mt16">
        <label>Value:</label>
        <textarea
          rows={5}
          placeholder={'{"webapp": "lif:git/..."}'}
          value={kv_val}
          onChange={e=>{
            set_kv_val(e.target.value);
            try {
              JSON.parse(e.target.value);
              setValError(false);
            } catch { setValError(true); }
          }}
          className="field mt4 small mono"
        />
        {valError && <div className="mt4 small err">Invalid JSON</div>}
      </div>
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      <Balance_and_mine wallet={wallet} cost={fee} onSufficient={ok=>setValid('bal', ok)} />
      <button onClick={handle_add} disabled={sending||!isValid||nameStatus=='taken'||valError} className="mt16 btn_main">
        {sending ? 'Sending…' : 'Send'}
      </button>
    </div>
  );
}

// KV Name Transfer Screen
function Kv_send_screen({wallet, kv_d, onSent}){
  const modal = useModal();
  const {netconf, network} = wallet;
  const {setValid, isValid} = useFormValid();
  const [toAddress, setToAddress] = useState('');
  const [sending, setSending] = useState(false);
  const [fee, setFee] = useState(()=>{
    const saddr_to = wallet.c.changeAddrInfo.address;
    return kv_tx_send({wallet, kv_d, saddr_to}).fee;
  });
  const bal = wallet_bal(wallet);
  const balOk = fee <= bal;
  useEffect(()=>{ setValid('bal', balOk); }, [balOk]);

  const handleTransfer = async()=>{
    setSending(true);
    try {
      const {fee: _fee, tx, err} = kv_tx_send({wallet, kv_d, saddr_to: toAddress.trim(), fee});
      if (err)
        return await modal.alert(err);
      const txid = tx.getId();
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      if (settings.ls.devtools)
        await modal.alert(<>Name transferred!<br/>TXID: {txid}{netconf.explorer_tx && <><br/><a href={netconf.explorer_tx+txid} target="_blank" rel="noopener noreferrer">View in block explorer</a></>}</>);
      else
        await modal.alert('Name transferred!');
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="form">
      <h3>Transfer Name</h3>
      <Balance_and_mine wallet={wallet} cost={fee} onSufficient={ok=>setValid('bal', ok)} />
      <div className="mt8 small muted">
        Transferring: <span className="mono">{kv_d.key}</span>
      </div>
      <Addr_field value={toAddress} onChange={setToAddress} netconf={netconf} onValid={v=>setValid('addr',v)} />
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      <button onClick={handleTransfer} disabled={sending||!isValid} className="mt8 btn_main">
        {sending ? 'Transferring…' : 'Transfer'}
      </button>
    </div>
  );
}

// KV Name Edit Screen
function Kv_edit_screen({wallet, kv_d, onSent}){
  const modal = useModal();
  const {netconf} = wallet;
  const {setValid, isValid} = useFormValid();
  const [sending, setSending] = useState(false);
  const [fee, setFee] = useState(()=>{
    return kv_tx_edit({wallet, kv_d}).fee;
  });
  const bal = wallet_bal(wallet);
  const balOk = fee <= bal;
  useEffect(()=>{ setValid('bal', balOk); }, [balOk]);

  const handleSave = async()=>{
    setSending(true);
    try {
      const {fee: _fee, tx, err} = kv_tx_edit({wallet, kv_d, fee});
      if (err)
        return await modal.alert(err);
      const txid = tx.getId();
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      const explorerLink = netconf.explorer_tx ? `\n${netconf.explorer_tx}${txid}` : '';
      await modal.alert(`Name updated!\nTXID: ${txid}${explorerLink}`);
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="form">
      <h3>Edit Domain Name</h3>
      <Balance_and_mine wallet={wallet} cost={fee} onSufficient={ok=>setValid('bal', ok)} />
      <div className="mt8 small muted">
        Name: <span className="mono">{kv_d.key}</span>
      </div>
      <div className="mt8 small muted">
        New value: <span className="mono">{kv_d.val}</span>
      </div>
      <Fee_field value={fee} onChange={setFee} netconf={netconf} />
      <button onClick={handleSave} disabled={sending||!isValid} className="mt16 btn_main">
        {sending ? 'Saving…' : 'Save'}
      </button>
    </div>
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

function Get_domain_screen({wallet, onSent, domain='', webapp: _webapp=''}){
  const modal = useModal();
  const {netconf} = wallet;
  const {setValid, isValid} = useFormValid();
  const [name, setName] = useState(sub_dns(domain).toLowerCase());
  const [webapp, set_webapp] = useState(_webapp);
  const [sending, setSending] = useState(false);
  const [nameStatus, setNameStatus] = useState(null);
  const [webappStatus, set_webappStatus] = useState(null);
  const kv_key = ()=>'dns/'+name.trim();
  const kv_val = ()=>JSON.stringify({webapp: webapp.trim()});
  const [fee, setFee] = useState(0);
  const bal = wallet_bal(wallet);
  const balOk = fee <= bal;
  useEffect(()=>{ setValid('bal', balOk); }, [balOk]);
  useEffect(()=>{
    let {fee} = kv_tx_add({wallet, key: kv_key(), val: kv_val()});
    setFee(fee);
  }, [name, webapp]);
  const handle_add = async()=>{
    if (!name.trim())
      return await modal.alert('Name is required');
    if (!domain_name_valid(name))
      return await modal.alert('Invalid domain name');
    if (!webapp.trim())
      return await modal.alert('Webapp is required');
    if (!webapp_valid(webapp))
      return await modal.alert('Invalid website source');
    setSending(true);
    try {
      const {fee: _fee, tx, err} = kv_tx_add({wallet, key: kv_key(),
        val: kv_val(), fee});
      if (err)
        throw Error(err);
      await tx_broadcast(netconf, tx);
      setFee(_fee);
      await modal.alert(`Domain registration sent!\nTXID: ${tx.getId()}`);
      setName('');
      set_webapp('');
      onSent?.();
    } catch(err){
      await modal.alert(err.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="form">
      <h3>Get Domain</h3>
      <div>Cost: <Amount sat={fee} symbol={netconf.symbol} cost /></div>
      <Balance_and_mine wallet={wallet} cost={fee} onSufficient={ok=>setValid('bal', ok)} />
      <Domain_name_field netconf={netconf} name={name} setName={setName}
        onStatus={setNameStatus} />
      <Webapp_src_field webapp={webapp} set_webapp={set_webapp}
        onStatus={set_webappStatus} />
      <button onClick={handle_add}
        disabled={sending||!isValid||!name||nameStatus=='taken'||
          nameStatus=='invalid'||webappStatus!='valid'}
        className="mt16 btn_main">
        {sending ? 'Registering…' : 'Register'}
      </button>
    </div>
  );
}

// Settings Screen
function Settings_screen({onDevtools, onBack, onLocateAddr}){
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
  const [full_spv, set_full_spv] = useState(()=>!!settings.ls.full_spv);
  const on_full_spv_change = v=>{
    set_full_spv(v);
    settings.ls.full_spv = v;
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
    <div className="narrow">
      <h2>Settings</h2>
      <h3 className="mt16">ElectrumX Servers</h3>
      <p className="mt4 small muted">
        Configure the ElectrumX server URL for each network.
      </p>
      {OE(netconfs).filter(([key])=>(devtools&&settings.ls.show_testnet)||!netconfs[key]?.test).map(([key, nc])=>(
        <div key={key} className="mt16">
          <label className="bold">{nc.name}:</label>
          <div className="row mt4">
            <input
              value={electrum[key]}
              onChange={e=>set_electrum(v=>({...v, [key]: e.target.value}))}
              className="flex1 small mono"
            />
            <button className="btn_round" onClick={()=>handleReset(key)} title="Reset to default">↺</button>
          </div>
        </div>
      ))}
      <button onClick={handleSave} className="mt24 btn_main">Save Settings</button>
      <h3 className="mt24">Locate Address</h3>
      <div className="row mt4">
        <input
          value={locateAddr}
          onChange={e=>{ setLocateAddr(e.target.value); setLocateResult(null); }}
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
            onClick={()=>onLocateAddr(locateResult.wallet.ls.id, null, locateResult.walletAddrs)}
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
                onClick={()=>onLocateAddr(locateResult.wallet.ls.id, tx, locateResult.walletAddrs)}
                className="link small mono"
              >
                {tx.tx_hash}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="mt24">
        <label className="row center pointer">
          <input
            type="radio"
            name="spv_mode"
            checked={full_spv}
            onChange={()=>on_full_spv_change(true)}
          />
          Full SPV
        </label>
        <label className="row center mt4 pointer">
          <input
            type="radio"
            name="spv_mode"
            checked={!full_spv}
            onChange={()=>on_full_spv_change(false)}
          />
          Light SPV
        </label>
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
          <button onClick={onDevtools} className="mt8">Developer Tools</button>
        )}
      </div>
    </div>
  );
}

// Developer Tools Screen
function Devtools_screen({onCacheClear, onBack}){
  const [lifServer, setLifServer] = useState(lif_server_get);
  const [lifnode_cmd, set_lifnode_cmd] = useState(null);
  const [lifnode_res, set_lifnode_res] = useState(null);
  const [dev_target, set_dev_target] = useState(()=>!!settings.ls.dev_target);
  const [show_testnet, set_show_testnet] = useState(()=>!!settings.ls.show_testnet);
  const [mine_slave, set_mine_slave] = useState(()=>settings.ls.mine_slave||'');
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
    <div className="narrow">
      <h2>Developer Tools</h2>
      <div className="mt16">
        <button onClick={onCacheClear}>Clear Cache</button>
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
      <div className="mt24">
        <label className="block mb8">
          Slave test options (slave alt:xx remote):
        </label>
        <input
          value={mine_slave}
          onChange={e=>on_mine_slave_toggle(e.target.value)}
          placeholder=""
          className="w100"
        />
      </div>
      <div className="mt24">
        <label className="bold">Lifcoin Server:</label>
        <div className="row mt4">
          <input
            value={lifServer}
            onChange={e=>handleServerChange(e.target.value)}
            placeholder={LIF_SERVER_DEF}
            className="flex1 small mono"
          />
          <button className="btn_round" onClick={()=>handleServerChange(LIF_SERVER_DEF)} title="Reset to default">↺</button>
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
    </div>
  );
}

function App(){
  return <Amount_provider><Modal_provider><BrightWallet /></Modal_provider></Amount_provider>;
}
export default App;
