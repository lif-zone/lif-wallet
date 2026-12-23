import React from 'react';
import {createRoot} from 'react-dom/client';
import Wallet from './wallet.jsx';
import style from './style.css' with {type: 'css'};
document.adoptedStyleSheets.push(style);
// head tags
import {html_elm_frag_append} from 'lif-kernel/util';
import {lif_resolve} from 'lif-kernel/lif_fetch';
html_elm_frag_append(document.head, `
  <meta name=viewport content='width=device-width, initial-scale=1' />
`);
// start app
let _root = document.body.appendChild(document.createElement('div'));
let root = createRoot(_root);
root.render(<Wallet />);
// the icon: last, since with no kernel its fetched to find its address
let icon = await lif_resolve('/.lif/npm/lif-kernel/favicon.ico');
html_elm_frag_append(document.head, `<link rel=icon href='${icon}' />`);
