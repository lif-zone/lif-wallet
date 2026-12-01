// React loaded dynamically after node_env so env.NODE_ENV production is set
import './node_env.js';
await import('./main.tsx');

