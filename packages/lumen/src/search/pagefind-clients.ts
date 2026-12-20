import { computeContentHash } from '../manifest/hashing.js';
import type { SegmentAsset } from './pagefind-segments.js';

// Pagefind 1.6.0 drops index and filter errors at the end of cachedLoad.
// Its public API then cannot distinguish missing shards from a valid result.
// Adapt the two generated clients before SRI is calculated. Never modify the
// host's fetch, the installed dependency, document fragments or the WASM.
function shardFetch(hasSegments: boolean): string {
  const match = hasSegments
    ? String.raw`const segmentFile = /lumen-segments\.ja(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.json$/.test(url);if (!segmentFile && !/\.pf_(?:index|filter|fragment)$/.test(url)) return fetch(url);`
    : String.raw`if (!/\.pf_(?:index|filter|fragment)$/.test(url)) return fetch(url);`;
  return String.raw`
async lumenFetchShard(url) {
  ${match}
  let delay = 120;
  try {
    const response = await fetch(url${hasSegments ? ', segmentFile ? {cache:"no-cache"} : undefined' : ''});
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
}

// The descriptor is baked into each generated client, before its worker
// cache key and manifest are computed. A stale runtime must not combine
// rules from one release with a different Pagefind entry or merged index.
const segmentMethods = String.raw`
async lumenReadSegments(asset, url, entry, language) {
  const sha256 = async bytes => {
    const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  };
  if (await sha256(entry) !== asset.index) throw Error("LUMEN_INDEX_MISMATCH");
  const response = await this.throttledFetch(url);
  if (!response.ok) throw Error("LUMEN_INDEX_UNAVAILABLE");
  const bytes = await response.arrayBuffer();
  if (await sha256(bytes) !== asset.digest) throw Error("LUMEN_INDEX_MISMATCH");
  const data = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  if (data.schema !== 1 || data.language !== language || data.index !== asset.index ||
      !Array.isArray(data.rules)) throw Error("LUMEN_INDEX_MISMATCH");
  const words = new Map();
  let limit = 0;
  for (const rule of data.rules) {
    const parts = rule.split("|");
    const key = parts.join("");
    if (parts.includes("") || words.has(key)) throw Error("LUMEN_INDEX_MISMATCH");
    words.set(key, parts);
    limit = Math.max(limit, key.length);
  }
  return { words, limit };
}
async lumenWords(segmenter, term, language) {
  const locale = this.lumenLanguage;
  const asset = (__LUMEN_SEGMENTS__)[locale];
  if (!this.primary || !asset || !/^ja(?:-|$)/i.test(language) ||
      !/[\p{Unified_Ideograph}\u3041-\u309f\u30a0-\u30ff]/u.test(term)) return segmenter.segment(term);

  const url = this.basePath + asset.path;
  const entry = this.lumenEntry;
  let load = this.lumenTable;
  if (!load || load.url !== url || load.entry !== entry) {
    load = { url, entry, promise: this.lumenReadSegments(asset, url, entry, locale) };
    this.lumenTable = load;
    load.promise.catch(() => {
      if (this.lumenTable === load) this.lumenTable = null;
    });
  }
  const {words, limit} = await load.promise;
  const tokens = Array.from(segmenter.segment(term.normalize("NFC")));
  const result = [];
  for (let i = 0; i < tokens.length;) {
    let key = "", match, end = i + 1;
    for (let j = i; j < tokens.length; j++) {
      key += tokens[j].segment;
      if (key.length > limit) break;
      const parts = words.get(key);
      if (parts) {
        match = parts;
        end = j + 1;
      }
    }
    if (match) for (const segment of match) result.push({segment});
    else result.push(tokens[i]);
    i = end;
  }
  return result;
}
`;

function adaptClient(
  input: string, segments: readonly SegmentAsset[], bundle?: { workerTag: string; entryTag: string },
): string {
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
  // Bind the default index before the wrapper sends its options to either
  // backend. Compare the original base paths without same-origin shortening.
  // A merged index bypasses this wrapper and has its own cache policy.
  requireOnce('this.metaCacheTag=opts.metaCacheTag??null;');
  if (bundle) {
    requireOnce('var deriveBasePath=(explicit)=>');
    requireOnce('sendWorkerMessage(this.instanceId,"init",[this.initOptions])');
    requireOnce('this.fallback=new Pagefind(this.initOptions);');
    const setup = 'this.initOptions={...this.initOptions,basePath:this.basePath};';
    edit(setup, 'const ownIndex=this.initOptions.basePath&&this.initOptions.basePath===deriveBasePath();' +
      setup + 'if(ownIndex&&!Object.hasOwn(this.initOptions,"metaCacheTag"))this.initOptions.metaCacheTag="' +
      bundle.entryTag + '";');
  } else {
    requireOnce('instances.set(instanceId,new Pagefind(options));');
  }
  // One retry per physical request, even for a group shared by multiple hits.
  // Both fragment caches already discard a rejected load.
  for (const key of ['hash', 'groupHash']) {
    requireOnce('this.throttledFetch(`${this.basePath}fragment/${' + key + '}.pf_fragment`)');
  }
  const start = 'async performFetch(queued){try{const response=await ';
  edit(start + 'fetch(queued.input);', shardFetch(segments.length > 0) + start + 'this.lumenFetchShard(queued.input);');
  if (segments.length) {
    const directory = Object.fromEntries(segments.map(({ language, path, digest, index }) =>
      [language, { path, digest, index }]));
    edit('async lumenFetchShard(url) {',
      segmentMethods.replace('__LUMEN_SEGMENTS__', JSON.stringify(directory)) + 'async lumenFetchShard(url) {');
    edit('let entry_json=await entry_response.json();',
      'this.lumenEntry=await entry_response.arrayBuffer();let entry_json=JSON.parse(new TextDecoder().decode(this.lumenEntry));');
    edit('let index=this.findIndex(language);',
      'let index=this.findIndex(language);this.lumenLanguage=Object.keys(this.languages).find(key=>this.languages[key]===index);');
    edit('for(const{segment:word}of wordSegmenter.segment(term))',
      'for(const{segment:word}of await this.lumenWords(wordSegmenter,term,trueLanguage))');
  }
  for (const kind of ['index', 'filter']) {
    const [method, cache] = kind === 'index' ? ['loadChunk', 'loaded_chunks'] : ['loadFilterChunk', 'loaded_filters'];
    const url = '`${this.basePath}' + kind + '/${hash}.pf_' + kind + '`';
    const load = 'async ' + method + '(hash){await this.cachedLoad(this.' + cache +
      ',hash,()=>this._loadGenericChunk(' + url + ',"load_' + kind + '_chunk"))';
    edit(load + '.catch(()=>{});}', load + '.catch(()=>{throw new Error("LUMEN_INDEX_UNAVAILABLE");});}');
  }
  // A speculative preload must not cause an unhandled rejection while the
  // debounce timer is pending, or give the same request another retry budget.
  const options = bundle ? 'options2' : 'options';
  const preload = 'this.preload(term,' + options + ')';
  const wait = 'await asyncSleep(debounceTimeoutMs);if(thisSearchID!==this.searchID){return null;}';
  edit(preload + ';' + wait, 'const ready=' + preload + '.then(()=>true,()=>false);' + wait +
    'const ok=await ready;if(thisSearchID!==this.searchID){return null;}if(!ok)throw new Error("LUMEN_INDEX_UNAVAILABLE");');
  if (bundle) {
    edit('pagefind-worker.js`;sharedWorker=new Worker(workerUrl)', 'pagefind-worker.js?v=' + bundle.workerTag + '`;sharedWorker=new Worker(workerUrl)');
  }
  return script;
}

export function pagefindClients(
  files: readonly { path: string; content: Uint8Array }[], segments: readonly SegmentAsset[] = [],
) {
  function bytes(path: string) {
    const matches = files.filter(file => file.path === path);
    if (matches.length !== 1) throw Error('Expected one Pagefind runtime at ' + path);
    return matches[0]!.content;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const worker = adaptClient(decoder.decode(bytes('pagefind-worker.js')), segments);
  const main = adaptClient(decoder.decode(bytes('pagefind.js')), segments, {
    workerTag: computeContentHash(worker, 16),
    entryTag: computeContentHash(bytes('pagefind-entry.json'), 0),
  });
  return { worker, main };
}
