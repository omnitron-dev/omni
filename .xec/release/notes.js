import { fromMarkdown } from 'mdast-util-from-markdown';
import { releaseCommand } from '@xec-sh/ops/release';
import { publicationMarker } from './published.js';

const maxNotesBytes = 125_000;

function headingText(node) {
  return node.value ?? (node.children ?? []).map(headingText).join('');
}

function authored(node) {
  if (['heading', 'html', 'definition', 'code'].includes(node.type)) return false;
  if (node.type === 'text') return /[\p{L}\p{N}]/u.test(node.value);
  return node.children?.some(authored) ?? false;
}

/** Read the authored release section and any Markdown reference definitions it uses. */
function section(source, version) {
  const nodes = fromMarkdown(source).children;
  const isHeading = node => node.type === 'heading' && node.depth === 2;
  const sections = nodes.filter(node => isHeading(node) &&
    [version, '[' + version + ']'].includes(headingText(node).trim().split(/\s+/, 1)[0]));
  if (sections.length > 1) throw new Error('Duplicate changelog section for ' + version);
  if (!sections.length) return;
  const following = nodes.slice(nodes.indexOf(sections[0]) + 1);
  const next = following.findIndex(isHeading);
  const range = following.slice(0, next < 0 ? following.length : next);
  const content = range.filter(node => node.type !== 'definition');
  if (!content.some(authored)) return;
  // Xec ends the version bump at the first reference definition.
  if (version === 'Unreleased' && range.slice(0, content.length).some(node => node.type === 'definition'))
    throw Error('Move Markdown reference definitions after the Unreleased changes in CHANGELOG.md');
  const references = new Set();
  function collect(node) {
    if (node.type === 'linkReference' || node.type === 'imageReference') references.add(node.identifier);
    node.children?.forEach(collect);
  }
  content.forEach(collect);
  const definitions = nodes.filter(node => node.type === 'definition' && references.delete(node.identifier));
  const heading = sections[0].position;
  const body = [...content, ...definitions].map(node =>
    source.slice(node.position.start.offset, node.position.end.offset)).join('\n\n');
  return { body, title: source.slice(heading.start.offset, heading.end.offset), first: sections[0] === nodes.find(isHeading) };
}

export function changelogSection(source, version, pending = false) {
  const label = pending ? 'Unreleased' : version;
  const entry = section(source, label);
  if (!entry) throw Error('Missing release notes for ' + version + '. Add an entry under ## [' + label + '] in CHANGELOG.md.');
  if (entry.body.includes('<!-- omnitron-release-v1 ')) throw Error('Reserved package marker in CHANGELOG.md');
  if (Buffer.byteLength(entry.body) > maxNotesBytes) throw Error('Shorten the GitHub release notes for ' + version + ' in CHANGELOG.md');
  if (pending) {
    if (!entry.first || !/^## (?:\[Unreleased\]|Unreleased)$/.test(entry.title))
      throw Error('Put ## [Unreleased] first in CHANGELOG.md');
    if (section(source, version)) throw Error('Duplicate changelog section for ' + version);
    return entry;
  }
  // GitHub removes dots and brackets and replaces each space with a dash.
  // Use only the dated heading emitted by Xec so the fragment is unambiguous.
  const date = entry.title.slice(-10);
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || entry.title !== '## [' + version + '] - ' + date)
    throw Error('Expected ## [' + version + '] - YYYY-MM-DD in CHANGELOG.md');
  return { body: entry.body, anchor: version.replace(/[.+]/g, '').toLowerCase() + '---' + date };
}

export async function releaseSection(root, commit, version, pending = false) {
  const present = await releaseCommand(root, 'git', ['ls-tree', '--name-only', commit, '--', 'CHANGELOG.md']);
  if (!present) throw Error('Missing CHANGELOG.md at ' + commit);
  return changelogSection(await releaseCommand(root, 'git', ['show', commit + ':CHANGELOG.md']), version, pending);
}

/** Preparation and GitHub publication both read the same immutable source blob. */
export async function projectReleaseNotes(root, prepared, repository) {
  const { commit, version, artifacts } = prepared;
  const base = 'https://github.com/' + repository;
  const { body, anchor } = await releaseSection(root, commit, version);
  const source = '[' + commit.slice(0, 8) + '](' + base + '/tree/' + commit + ')';
  const link = ' · [Changelog](' + base + '/blob/' + commit + '/CHANGELOG.md#' + anchor + ')';
  const summary = artifacts.length + ' packages · ' + source + link + '\n\n' + publicationMarker(prepared) + '\n';
  const notes = body + '\n\n' + summary;
  if (Buffer.byteLength(notes) > maxNotesBytes) throw Error('Shorten the GitHub release notes for ' + version + ' in CHANGELOG.md');
  return notes;
}
