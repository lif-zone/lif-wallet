// login.js - the wallet for a site: a site asks the wallet to approve a
// request and gets its answer. A request is {method, params}, the shape of
// EIP-1193. The site goes to the wallet page, and the wallet returns to the
// site with the answer (a popup cannot answer: a LIF page is cross-origin
// isolated, which cuts a page from the popup of another site).
// method login: the owner of a LIF name signs a text, after EIP-4361.
import {verify_message} from './sign_message.js';

const wallet_url_def = 'https://wallet.pub.site/';
const hash_key = 'lif_wallet=';

// go to the wallet with a request. Its answer: wallet_response(), once the
// wallet returned to this page
export function wallet_request({method, params, wallet_url=wallet_url_def}){
  let q = new URLSearchParams({method, params: JSON.stringify(params),
    return: location.href.split('#')[0]});
  location.assign(new URL('login?'+q, wallet_url));
}

// the url the wallet returns to with its answer
export function wallet_response_url(return_url, res){
  return return_url.split('#')[0]+'#'+hash_key
    +encodeURIComponent(JSON.stringify(res));
}

// The answer of the wallet, of a page that the wallet returned to: {method,
// result} or {method, error}. undefined: not such a page.
// Anybody can make such a link: the result is to be verified
export function wallet_response(){
  let hash = location.hash.slice(1);
  if (!hash.startsWith(hash_key))
    return;
  history.replaceState(history.state, '', location.href.split('#')[0]);
  try {
    return JSON.parse(decodeURIComponent(hash.slice(hash_key.length)));
  } catch(e){
    return {error: 'invalid answer'};
  }
}

// The text that the owner of a name signs.
// origin: the site that asked. name: the LIF name. text: a line for the
// user. address: of the owner. key: the public key of the page that asked:
// the page that holds its private key is the one logged in. issued,
// expires: ISO times.
export function login_message({origin, name, text, address, key, issued,
  expires})
{
  return [new URL(origin).host+' wants you to log in with your LIF name:',
    name, '', text, '', 'URI: '+origin, 'Version: 1', 'Address: '+address,
    'Key: '+key, 'Issued At: '+issued, 'Expiration Time: '+expires]
    .join('\n');
}

// the fields of a login text. undefined: not exactly a login text
export function login_parse(message){
  let l = message.split('\n'), f = {};
  for (let s of l.slice(5)){
    let i = s.indexOf(': ');
    f[s.slice(0, i)] = s.slice(i+2);
  }
  let login = {origin: f.URI, name: l[1], text: l[3], address: f.Address,
    key: f.Key, issued: f['Issued At'], expires: f['Expiration Time']};
  try {
    if (login_message(login)==message)
      return login;
  } catch(e){}
}

// Check the result of a login {address, message, signature}: signed by the
// address, for this origin, name and page key, and not expired.
// Returns the fields of the login, or {error}.
// That the address owns the name is checked by the caller (the LIF KV).
export function login_verify({address, message, signature},
  {origin, name, key})
{
  let login = login_parse(''+message);
  if (!login)
    return {error: 'invalid login text'};
  if (login.origin!=origin || login.name!=name || login.key!=key ||
    login.address!=address)
  {
    return {error: 'login of another site, name, key or address'};
  }
  if (!(Date.now()<Date.parse(login.expires)))
    return {error: 'login expired'};
  if (!verify_message(message, address, signature, {bech32: 'lif'}))
    return {error: 'invalid login signature'};
  return login;
}
