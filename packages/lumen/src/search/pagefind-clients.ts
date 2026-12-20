import { computeContentHash } from '../manifest/hashing.js';

// Pagefind 1.6.0 drops index and filter errors at the end of cachedLoad.
// Its public API then cannot distinguish missing shards from a valid result.
// Adapt the two generated clients before SRI is calculated. Never modify the
// host's fetch, the installed dependency, document fragments or the WASM.
const shardFetch = String.raw`
async lumenFetchShard(url) {
  if (!/\.pf_(?:index|filter|fragment)$/.test(url)) return fetch(url);
  let delay = 120;
  try {
    const response = await fetch(url);
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) return response;
    const header = response.headers.get("Retry-After")?.trim();
    if (header) {
      const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
      if (!Number.isFinite(ms) || ms > 1000) return response;
      delay = Math.max(0, ms);
    }
    response.body?.cancel().catch(() => {});
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  return fetch(url, { cache: "reload" });
}
`;

function adaptClient(input: string, workerTag?: string): string {
  let script = input;
  // Check each exact call site once. A version change or an unrecognised
  // runtime must fail the build to prevent partial search.
  function requireOnce(anchor: string) {
    const position = script.indexOf(anchor);
    if (position < 0 || script.lastIndexOf(anchor) !== position) throw Error('Unexpected Pagefind shard loader');
    return position;
  }
  function edit(anchor: string, replacement: string) {
    const position = requireOnce(anchor);
    script = script.slice(0, position) + replacement + script.slice(position + anchor.length);
  }
  if (!script.includes('pagefind_version="1.6.0"') || script.includes('lumenFetchShard')) {
    throw Error('Unsupported Pagefind runtime');
  }
  // One retry per physical request, even for a group shared by multiple hits.
  // Both fragment caches already discard a rejected load.
  for (const key of ['hash', 'groupHash']) {
    requireOnce('this.throttledFetch(`${this.basePath}fragment/${' + key + '}.pf_fragment`)');
  }
  const start = 'async performFetch(queued){try{const response=await ';
  edit(start + 'fetch(queued.input);', shardFetch + start + 'this.lumenFetchShard(queued.input);');
  for (const kind of ['index', 'filter']) {
    const [method, cache] = kind === 'index' ? ['loadChunk', 'loaded_chunks'] : ['loadFilterChunk', 'loaded_filters'];
    const url = '`${this.basePath}' + kind + '/${hash}.pf_' + kind + '`';
    const load = 'async ' + method + '(hash){await this.cachedLoad(this.' + cache +
      ',hash,()=>this._loadGenericChunk(' + url + ',"load_' + kind + '_chunk"))';
    edit(load + '.catch(()=>{});}', load + '.catch(()=>{throw new Error("LUMEN_INDEX_UNAVAILABLE");});}');
  }
  // A speculative preload must not cause an unhandled rejection while the
  // debounce timer is pending, or give the same request another retry budget.
  const options = workerTag ? 'options2' : 'options';
  const preload = 'this.preload(term,' + options + ')';
  const wait = 'await asyncSleep(debounceTimeoutMs);if(thisSearchID!==this.searchID){return null;}';
  edit(preload + ';' + wait, 'const ready=' + preload + '.then(()=>true,()=>false);' + wait +
    'const ok=await ready;if(thisSearchID!==this.searchID){return null;}if(!ok)throw new Error("LUMEN_INDEX_UNAVAILABLE");');
  if (workerTag) {
    edit('pagefind-worker.js`;sharedWorker=new Worker(workerUrl)', 'pagefind-worker.js?v=' + workerTag + '`;sharedWorker=new Worker(workerUrl)');
  }
  return script;
}

export function pagefindClients(files: readonly { path: string; content: Uint8Array }[]) {
  function read(path: string) {
    const matches = files.filter(file => file.path === path);
    if (matches.length !== 1) throw Error('Expected one Pagefind runtime at ' + path);
    return new TextDecoder('utf-8', { fatal: true }).decode(matches[0]!.content);
  }
  const worker = adaptClient(read('pagefind-worker.js'));
  const main = adaptClient(read('pagefind.js'), computeContentHash(worker, 16));
  return { worker, main };
}
