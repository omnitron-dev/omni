import { qualifySystemTransition } from './host-update/system-transition.js';

const [operation] = globalThis.args ?? process.argv.slice(2);
await qualifySystemTransition(operation);
