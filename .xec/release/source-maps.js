/** Check the maps a consumer receives, without resolving anything against the checkout. */
import { posix as path } from 'node:path';
import { ts } from '../../scripts/lib/package-imports.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const directive = /^[ \t]*[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*/;

function* comments(file, text) {
  if (file.endsWith('.css')) {
    // A CSS string (including escaped quotes) can contain a literal /*# ... */.
    for (const [token] of text.matchAll(/\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\/\*[\s\S]*?\*\//g))
      if (token.startsWith('/*')) yield token.slice(2, -2);
    return;
  }

  const candidates = [...text.matchAll(/\/[/*][ \t]*[#@][ \t]*sourceMappingURL[ \t]*=/g)];
  if (!candidates.length) return;
  // The ordinary compiler footer cannot be inside a closed literal. Avoid
  // constructing a syntax tree for every emitted module and declaration.
  const start = candidates[0].index;
  const tail = text.slice(start).trimEnd();
  if (candidates.length === 1 && (start === 0 || /[\r\n]/.test(text[start - 1])) &&
      /^\/\/[^\r\n\u2028\u2029"'`*]*$/.test(tail)) {
    yield tail.slice(2);
    return;
  }

  // Bundlers also *generate* directives in strings, templates and examples.
  // Ask the parser about trivia at each candidate, including the EOF token.
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  for (const { index } of candidates) {
    let token = tree;
    for (;;) {
      const child = token.getChildren(tree).find(node => node.pos <= index && index < node.end);
      if (!child) break;
      token = child;
    }
    const lookup = (pos, end) => pos === index ? end : undefined;
    const end = ts.forEachLeadingCommentRange(text, token.pos, lookup) ??
      ts.forEachTrailingCommentRange(text, token.pos, lookup);
    if (end !== undefined) yield text.slice(index + 2, text[index + 1] === '*' ? end - 2 : end);
  }
}

function fail(location, reason) {
  throw new Error(`${location}: ${reason}`);
}

function relative(value, location, field) {
  if (typeof value !== 'string' || !value.trim()) fail(location, `invalid ${field}`);
  const [raw] = value.split(/[?#]/, 1);
  let decoded;
  try { decoded = decodeURIComponent(raw); }
  catch { fail(location, `invalid URL encoding in ${field}`); }
  if (!decoded.trim() || /^(?:\/|[a-z][a-z\d+.-]*:)/i.test(decoded.trimStart()) ||
      /[\\\x00-\x1f\x7f]/.test(decoded) || /%2f/i.test(raw))
    fail(location, `expected a relative package path in ${field}`);
  return decoded;
}

function escapes(file) {
  return file === '..' || file.startsWith('../');
}

function inlineMap(url, location) {
  const header = /^data:(?:application|text)\/json(?:;charset=utf-?8)?(;base64)?,/i.exec(url);
  if (!header) fail(location, 'unsupported inline source map encoding');
  try {
    const encoded = decodeURIComponent(url.slice(header[0].length));
    if (!header[1]) return encoded;
    // Buffer.from alone silently discards junk and malformed padding.
    const bytes = Buffer.from(encoded, 'base64');
    const canonical = bytes.toString('base64');
    if (canonical === encoded || canonical.replace(/=+$/, '') === encoded) return utf8.decode(bytes);
  } catch { /* Report the location, never the embedded code. */ }
  fail(location, 'invalid inline source map data');
}

function checkMappings(map, location) {
  if (typeof map.mappings !== 'string' || /(?:^|[,;]),|,(?:;|$)/.test(map.mappings))
    fail(location, 'invalid mappings');
  if (map.names !== undefined && (!Array.isArray(map.names) || map.names.some(name => typeof name !== 'string')))
    fail(location, 'invalid names');
  // Reuse the workspace compiler's VLQ decoder, then verify its indices
  // against this map's tables. The iterator reports errors on exhaustion.
  const segments = ts.decodeMappings(map.mappings);
  for (const { sourceIndex, nameIndex } of segments)
    if (sourceIndex >= map.sources.length || nameIndex >= (map.names?.length ?? 0))
      fail(location, 'source or name index out of range in mappings');
  if (segments.error) fail(location, 'invalid mappings: ' + segments.error);
}

/**
 * files maps package-relative POSIX paths to archive bytes. Count directives,
 * physical or inline maps (once per file) and source entries across sections.
 */
export function validatePackageSourceMaps(files, label) {
  const counts = { references: 0, maps: 0, sources: 0 };
  const checked = new Set();
  const visiting = new Set();

  function validate(map, directory, location) {
    if (map?.version !== 3 || (map.file !== undefined && typeof map.file !== 'string'))
      fail(location, 'invalid version 3 source map');
    if (map.sections !== undefined) {
      if (!Array.isArray(map.sections) ||
          ['sources', 'mappings', 'sourceRoot', 'sourcesContent', 'names'].some(key => key in map))
        fail(location, 'invalid indexed source map');
      let last;
      for (const [index, section] of map.sections.entries()) {
        const here = `${location} section ${index}`;
        const offset = section?.offset;
        if (!Number.isSafeInteger(offset?.line) || !Number.isSafeInteger(offset?.column) ||
            offset.line < 0 || offset.column < 0 || (last &&
            (offset.line < last.line || (offset.line === last.line && offset.column <= last.column))))
          fail(here, 'invalid or unordered section offset');
        last = offset;
        if (('map' in section) === ('url' in section)) fail(here, 'expected exactly one section map or URL');
        if ('map' in section) validate(section.map, directory, here);
        else follow(section.url, directory, here);
      }
      return;
    }

    const { sources, sourcesContent, sourceRoot = '' } = map;
    if (!Array.isArray(sources)) fail(location, 'invalid sources');
    if (sourcesContent !== undefined && (!Array.isArray(sourcesContent) || sourcesContent.length !== sources.length ||
        sourcesContent.some(content => content !== null && typeof content !== 'string')))
      fail(location, 'invalid sourcesContent');
    const root = sourceRoot === '' ? '' : relative(sourceRoot, location, 'sourceRoot');
    for (const [index, source] of sources.entries()) {
      const file = path.join(directory, root, relative(source, location, `sources[${index}]`));
      counts.sources++;
      // Bundlers can embed sources from outside the package. In that case
      // the relative name is metadata only, never a path to read.
      if (typeof sourcesContent?.[index] === 'string') continue;
      if (escapes(file)) fail(location, `source escapes package: ${file}`);
      if (!files.has(file)) fail(location, `missing source ${file}`);
    }
    checkMappings(map, location);
  }

  function read(bytes, directory, location) {
    let map;
    try { map = JSON.parse(typeof bytes === 'string' ? bytes : utf8.decode(bytes)); }
    catch { fail(location, 'invalid source map JSON'); }
    counts.maps++;
    validate(map, directory, location);
  }

  function inspect(file) {
    if (checked.has(file)) return;
    const location = `${label}: ${file}`;
    if (visiting.has(file)) fail(location, 'circular source map reference');
    visiting.add(file);
    read(files.get(file), path.dirname(file), location);
    visiting.delete(file);
    checked.add(file);
  }

  function follow(url, directory, location) {
    if (typeof url === 'string' && /^data:/i.test(url)) {
      read(inlineMap(url, location), directory, location + ' (inline)');
      return;
    }
    const file = path.join(directory, relative(url, location, 'sourceMappingURL'));
    if (escapes(file)) fail(location, `source map escapes package: ${file}`);
    if (!files.has(file)) fail(location, `missing source map ${file}`);
    inspect(file);
  }

  for (const [file, bytes] of files) {
    if (!/\.(?:[cm]?js|d\.[cm]?ts|css)$/.test(file) || !bytes.includes('sourceMappingURL')) continue;
    for (const comment of comments(file, bytes.toString('utf8'))) {
      const prefix = directive.exec(comment);
      if (!prefix) continue;
      counts.references++;
      follow(comment.slice(prefix[0].length).trim(), path.dirname(file), `${label}: ${file}`);
    }
  }
  // Hidden maps have no sourceMappingURL, but still ship to consumers.
  for (const file of files.keys()) if (file.endsWith('.map')) inspect(file);
  return counts;
}
