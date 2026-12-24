// sign_message.js - sign and verify a message with the key of an address:
// the Bitcoin signed message. Without Buffer: a site imports it (login.js)
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '@bitcoinerlab/secp256k1';

const sha256 = bitcoin.crypto.sha256;
const utf8 = s=>new TextEncoder().encode(s);

function varint_buf(n){
  if (n<0xfd)
    return [n];
  if (n<=0xffff)
    return [0xfd, n&0xff, n>>8];
  return [0xfe, n&0xff, n>>8&0xff, n>>16&0xff, n>>>24];
}

function msg_hash(message, network){
  let prefix = network.messagePrefix||'\x18Bitcoin Signed Message:\n';
  let msg = utf8(message);
  return sha256(sha256(Uint8Array.from([...utf8(prefix),
    ...varint_buf(msg.length), ...msg])));
}

export function sign_message(message, keyPair, network){
  let hash = msg_hash(message, network);
  let {signature, recoveryId} = ecc.signRecoverable(hash, keyPair.privateKey);
  let compressed = keyPair.compressed!==false;
  let flag = 27+recoveryId+(compressed ? 4 : 0);
  return btoa(String.fromCharCode(flag, ...signature));
}

export function verify_message(message, address, signature_b64, network){
  let pubkey;
  try {
    let sig_buf = Uint8Array.from(atob(signature_b64), c=>c.charCodeAt(0));
    if (sig_buf.length!=65)
      return false;
    let flag = sig_buf[0]-27;
    if (flag<0||flag>7)
      return false;
    pubkey = ecc.recover(msg_hash(message, network), sig_buf.subarray(1),
      flag&3, !!(flag&4));
  } catch(e){
    return false;
  }
  if (!pubkey)
    return false;
  let {address: derived} = bitcoin.payments.p2wpkh({pubkey, network});
  return derived==address;
}
