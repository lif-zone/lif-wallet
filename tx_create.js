// tx_create.js - TX creation, fee estimation, broadcast
import * as bitcoin from 'bitcoinjs-lib';
import {DUST_VAL, hd_addr, addr_sh} from './settings.js';
import {_el} from './electrum.js';
import {tx_put, sh_history_get, sh_history_put} from './db_util.js';

export async function el_estimatefee(netconf){
  const fallback = netconf.fee_def;
  try {
    const rate = await _el(netconf).estimatefee(6);
    if (rate>0)
      return Math.round(rate*1e8);
  } catch(e){}
  return fallback;
}

function kv_script(key, val, valbin){
  let ops = [];
  ops.push(bitcoin.opcodes.OP_RETURN, Buffer.from('lif'));
  ops.push(Buffer.from('key'), Buffer.from(key));
  ops.push(Buffer.from('val'), Buffer.from(val));
  if (valbin)
    ops.push(Buffer.from('valbin'), Buffer.from(valbin));
  return bitcoin.script.compile(ops);
}

// one try to broadcast. Returns the txid, or {error}; rejected: a server
// refused it (else there was no connection)
export async function tx_broadcast_try(netconf, raw, txid){
  let ret;
  try {
    ret = await _el(netconf).tx_broadcast(raw);
  } catch(err){
    // the error of the server is a string
    return {error: 'the server responded: '+err, rejected: true};
  }
  if (ret?.error)
    return {error: 'no connection to the server: '+ret.error};
  if (ret!=txid){
    return {error: 'the server responded with another txid: '+ret,
      rejected: true};
  }
  return txid;
}

// returns the txid, or {error}
export async function tx_broadcast(netconf, tx){
  let txid = await tx_broadcast_try(netconf, tx.toHex(), tx.getId());
  if (txid.error)
    return txid;
  // Store TX locally as mempool entry
  let raw = tx.toHex();
  await tx_put(txid, {txid, raw, height: 0, verified: false, local: true,
    broadcast_ts: Date.now()});
  // Add to scripthash histories for all output addresses
  let network = netconf.network;
  for (let out of tx.outs){
    let addr;
    try { addr = bitcoin.address.fromOutputScript(out.script, network); }
    catch(e){ continue; }
    let sh = addr_sh(addr, network);
    let cached = await sh_history_get(sh);
    if (!cached)
      continue;
    let entries = cached.entries || [];
    if (!entries.some(e=>e.tx_hash==txid)){
      entries.push({tx_hash: txid, height: 0});
      await sh_history_put(sh, {...cached, entries});
    }
  }
  return txid;
}

// the sent tx is signed anew, and a signature is 70-72 bytes long: the
// fee allows for up to 2 more witness bytes per input (4 are one vbyte)
const fee_extra_sig_bytes = 2;
export function fee_calc(rateSatPerKb, tx){
  const weight = tx.weight()+tx.ins.length*fee_extra_sig_bytes;
  return Math.ceil(rateSatPerKb/1000*Math.ceil(weight/4));
}

export function hd_addr_find(root, accountPath, network, saddr_find){
  for (let ch=0; ch<2; ch++){
    for (let idx=0; idx<30; idx++){
      const info = hd_addr(network, root, accountPath, ch, idx);
      if (info.address==saddr_find)
        return info;
    }
  }
}

function tx_psbt(network){
  const p = new bitcoin.Psbt({network});
  // disable this 'overpriced fee'. This logic should be in UI
  // since max TX size if 1e6 (1MB blocks) and max 21M coins, so to disable
  // we set it to number of all satoshis, divided by block size in bytes
  p.setMaximumFeeRate(20e6*1e8/1e6);
  return p;
}

const u8arr_cmp = indexedDB.cmp.bind(indexedDB);
const u8arr_eq = (a, b)=>!u8arr_cmp(a, b);

export function tx_out_find(network, tx, saddr){
  const addr = bitcoin.address.toOutputScript(saddr, network);
  for (let i=0; i<tx.outs.length; i++){
    const out = tx.outs[i];
    if (!u8arr_eq(out.script, addr))
      continue;
    return {index: i, value: out.value, out};
  }
}

function psbt_input_get_value(psbt, vin){
  const in_data = psbt.data.inputs[vin];
  // Most common case: Native SegWit / Taproot
  if (in_data.witnessUtxo)
    return in_data.witnessUtxo.value;
  // Legacy / Nested SegWit case
  if (in_data.nonWitnessUtxo){
    const prevTx = bitcoin.Transaction.fromBuffer(in_data.nonWitnessUtxo);
    const outputIndex = psbt.txInputs[vin].index;
    return prevTx.outs[outputIndex].value;
  }
  // No value information available
  throw new Error(`Input ${vin} missing value info (witnessUtxo or nonWitnessUtxo)`);
}

export function wallet_bal(wallet){
  const {c, network} = wallet;
  const utxos = [...c.utxos].filter(u=>u.value>DUST_VAL);
  return utxos.reduce((sum, u)=>sum+u.value, 0);
}

function tx_fund({wallet, p, in_sign=[], fee}){
  const {c, netconf, network} = wallet;
  const _sum_out = Number(
    p.txOutputs.reduce((sum, output)=>sum+output.value, 0n));
  in_sign = [...in_sign];
  if (fee==null){ // estimate fee: mock tx
    let {mock} = netconf;
    p.addInput({hash: mock.tx_hash, index: 0,
      witnessUtxo: {value: BigInt(_sum_out+1),
      script: bitcoin.address.toOutputScript(mock.address, network)}});
    in_sign.push(mock);
    p.addOutput({address: mock.address, value: 1n});
    for(let i=0; i<in_sign.length; i++)
      p.signInput(i, in_sign[i].keyPair);
    p.finalizeAllInputs();
    const tx = p.extractTransaction();
    return {tx, fee};
  }
  fee ||= 1; // require minimal funding for estimation
  const needed = _sum_out+fee;
  let sum_in = 0;
  for (let i=0; i<p.inputCount; i++)
    sum_in += Number(psbt_input_get_value(p, i));
  const sum_out = _sum_out+fee;
  // sort from big to small
  // filter out 0 value (which are probably lif kv coins) and
  // and dust coins.
  const utxos = [...c.utxos].sort((a,b)=>b.value-a.value)
  .filter(u=>u.value>DUST_VAL);
  const selected = [];
  if (sum_in>=sum_out)
    ; // no need funding
  else if (!utxos.length)
    return {error: "no funds"};
  else if (utxos[0].value>=sum_out-sum_in){
    // single coin funding: find smallest single coin that is still enough
    let coin = utxos[0];
    for (const u of utxos){
      if (u.value<sum_out-sum_in)
        break;
      coin = u;
    }
    selected.push(coin);
    sum_in += Number(coin.value);
  } else {
    // fund with multiple coins
    for (const u of utxos){
      selected.push(u);
      sum_in += Number(u.value);
      if (sum_in>=sum_out)
        break;
    }
  }
  for (const u of selected){
    p.addInput({hash: u.tx_hash, index: u.tx_pos,
      witnessUtxo: {value: BigInt(u.value),
      script: bitcoin.address.toOutputScript(u.addrInfo.address, network)}});
    in_sign.push(u.addrInfo);
  }
  if (sum_in<sum_out)
    return {error: "insufficient funds"};
  if (sum_in-sum_out>DUST_VAL){
    let chg = sum_in-sum_out; // add output to change
    p.addOutput({address: c.changeAddrInfo.address, value: BigInt(chg)});
  }
  for(let i=0; i<in_sign.length; i++)
    p.signInput(i, in_sign[i].keyPair);
  p.finalizeAllInputs();
  const tx = p.extractTransaction();
  return {utxos: in_sign, tx, pstb: p, fee, _fee: sum_in-sum_out};
}

// the fee of a tx, and the tx: built on the wallet's coins, again and
// again until the fee covers its size (more fee may need one more coin).
// Without enough coins: on a mock tx; fee 0: the error.
// in_calc - prevent loops
function tx_fee_calc(tx_fn, arg){
  const rate = arg.wallet.c.feeRate;
  let tx;
  for (let fee = 1, need; ; fee = need){
    tx = tx_fn({...arg, fee, in_calc: true});
    if (!tx.tx)
      break;
    if ((need = fee_calc(rate, tx.tx))<=fee)
      return tx;
  }
  if (arg.fee===0)
    return tx;
  tx = tx_fn({...arg, fee: null, in_calc: true});
  tx.fee = fee_calc(rate, tx.tx);
  return tx;
}

export function tx_send({wallet, saddr_to, value, fee, in_calc}){
  if (!fee && !in_calc)
    return tx_fee_calc(tx_send, arguments[0]);
  const {network} = wallet;
  const p = tx_psbt(network);
  p.addOutput({address: saddr_to, value: BigInt(value)});
  return tx_fund({wallet, p, fee});
}

export function tx_send_unsigned({wallet, saddr_to, value, fee, in_calc}){
  if (!fee && !in_calc)
    return tx_fee_calc(tx_send_unsigned, arguments[0]);
  const {network} = wallet;
  const p = tx_psbt(network);
  p.addOutput({address: saddr_to, value: BigInt(value)});
  return tx_fund_unsigned({wallet, p, fee});
}

// a mock signed tx with the outputs of p and n_in inputs: for its size
function tx_mock({netconf: {mock}, network}, p, n_in){
  const pe = tx_psbt(network);
  const script = bitcoin.address.toOutputScript(mock.address, network);
  let value = 0n;
  for (const o of p.txOutputs){
    pe.addOutput(o);
    value += o.value;
  }
  for (let i=0; i<n_in; i++, value = 0n)
    pe.addInput({hash: mock.tx_hash, index: i, witnessUtxo: {value, script}});
  pe.signAllInputs(mock.keyPair);
  pe.finalizeAllInputs();
  return pe.extractTransaction();
}

// tx: a mock signed one, for the fee
function tx_fund_unsigned({wallet, p, fee}){
  const {c, network} = wallet;
  const _sum_out = Number(
    p.txOutputs.reduce((sum, output)=>sum+output.value, 0n));
  if (fee==null){
    p.addOutput({address: wallet.netconf.mock.address, value: 1n});
    return {tx: tx_mock(wallet, p, 1), fee};
  }
  fee ||= 1;
  const sum_out = _sum_out+fee;
  let sum_in = 0;
  const utxos = [...c.utxos].sort((a,b)=>b.value-a.value)
    .filter(u=>u.value>DUST_VAL);
  const selected = [];
  if (!utxos.length)
    return {error: 'no funds'};
  if (utxos[0].value>=sum_out){
    let coin = utxos[0];
    for (let u of utxos){
      if (u.value<sum_out)
        break;
      coin = u;
    }
    selected.push(coin);
    sum_in += Number(coin.value);
  } else {
    for (let u of utxos){
      selected.push(u);
      sum_in += Number(u.value);
      if (sum_in>=sum_out)
        break;
    }
  }
  for (let u of selected){
    let input = {hash: u.tx_hash, index: u.tx_pos,
      witnessUtxo: {value: BigInt(u.value),
      script: bitcoin.address.toOutputScript(u.addrInfo.address, network)}};
    if (u.addrInfo.bip32){
      input.bip32Derivation = [u.addrInfo.bip32];
    }
    p.addInput(input);
  }
  if (sum_in<sum_out)
    return {error: 'insufficient funds'};
  if (sum_in-sum_out>DUST_VAL)
    p.addOutput({address: c.changeAddrInfo.address, value: BigInt(sum_in-sum_out)});
  return {psbt: p, tx: tx_mock(wallet, p, p.inputCount), fee,
    _fee: sum_in-sum_out};
}

export function psbt_sign(psbt, wallet){
  const {c, network} = wallet;
  const addrs = c.addrs||[];
  let signed = 0;
  for (let i=0; i<psbt.inputCount; i++){
    let input_script = psbt.data.inputs[i].witnessUtxo?.script;
    if (!input_script)
      continue;
    let addr;
    try { addr = bitcoin.address.fromOutputScript(input_script, network); }
    catch(e){ continue; }
    let info = addrs.find(a=>a.address==addr);
    if (!info?.keyPair)
      continue;
    psbt.signInput(i, info.keyPair);
    signed++;
  }
  return signed;
}

// returns the tx of a signed PSBT, or {error}
export function psbt_finalize(psbt_hex, network){
  try {
    let psbt = bitcoin.Psbt.fromHex(psbt_hex, {network});
    psbt.finalizeAllInputs();
    return psbt.extractTransaction();
  } catch(e){ // not a signed PSBT
    return {error: e.message};
  }
}

export function kv_tx_add({wallet, key, val, fee, in_calc}){
  if (!fee && !in_calc)
    return tx_fee_calc(kv_tx_add, arguments[0]);
  const {c, network} = wallet;
  const p = tx_psbt(network);
  p.addOutput({script: kv_script(key, val), value: 0n});
  p.addOutput({address: c.changeAddrInfo.address, value: 1n});
  // XXX dont reuse same changeAddrInfo for change - inc next change addr
  return tx_fund({wallet, p, fee});
}

export function kv_tx_send({wallet, kv_d, saddr_to, fee, in_calc}){
  if (!fee && !in_calc)
    return tx_fee_calc(kv_tx_send, arguments[0]);
  const {c, network} = wallet;
  const p = tx_psbt(network);
  const vout = kv_d._tx._vtx.vout[kv_d.vout];
  const value = Math.round(vout.value*1e8);
  const saddr = vout.scriptPubKey?.address ||
    vout.scriptPubKey?.addresses?.[0];
  const addr = c.addrs.find(a=>a.address==saddr);
  if (!addr)
    throw new Error('Name UTXO address of KV not found in wallet');
  const in_sign = [];
  p.addInput({hash: kv_d.tx, index: kv_d.vout,
    witnessUtxo: {value: BigInt(value),
      script: bitcoin.address.toOutputScript(saddr, network)}});
  in_sign.push(addr);
  p.addOutput({address: saddr_to, value: 1n});
  return tx_fund({wallet, p, in_sign, fee});
}

export function kv_tx_edit({wallet, kv_d, fee, in_calc}){
  if (!fee && !in_calc)
    return tx_fee_calc(kv_tx_edit, arguments[0]);
  const {c, network} = wallet;
  const p = tx_psbt(network);
  const vout = kv_d._tx._vtx.vout[kv_d.vout];
  const value = Math.round(vout.value*1e8);
  const saddr = vout.scriptPubKey?.address ||
    vout.scriptPubKey?.addresses?.[0];
  const addr = c.addrs.find(a=>a.address==saddr);
  if (!addr)
    throw new Error('Name UTXO address of KV not found in wallet');
  const in_sign = [];
  p.addInput({hash: kv_d.tx, index: kv_d.vout,
    witnessUtxo: {value: BigInt(value),
      script: bitcoin.address.toOutputScript(saddr, network)}});
  in_sign.push(addr);
  p.addOutput({script: kv_script(kv_d.key, kv_d.val), value: 0n});
  p.addOutput({address: c.changeAddrInfo.address, value: 1n});
  return tx_fund({wallet, p, in_sign, fee});
}

export function kv_is_dns(key){
  if (!key.startsWith('dns/'))
    return;
  let dns = key.slice(4);
  if (!/^[a-z0-9-_]+$/.test(dns))
    return;
  return dns;
}
