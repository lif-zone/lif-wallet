import './node_env.js';
// Chrome 148 Workers in Chrome 148 still have a bug of incorrect loading
// order of sub-module static import, which gets modules that need Buffer
// to be loaded before Buffer is added to global scope. To meantime solve it
// dynamic import() is used.
// see also lif-kernel/kernel.js
//import './mine_worker.js';
// mine_worker.js is loaded late, so a message that comes before it listens
// is lost. The kernel keeps such messages for a worker it loads (kernel.js
// file_tr_mjs_worker()). With no kernel (vite) they are kept here.
let queue = [];
let cb = e=>queue.push(e);
if (!globalThis.$lif?.boot)
  globalThis.addEventListener('message', cb);
await import('./mine_worker.js');
globalThis.removeEventListener('message', cb);
queue.forEach(e=>globalThis.dispatchEvent(e));

