import { createPath, parsePath, useLocation } from 'react-router-dom';

export interface Workspace {
  project: string | null;
  stack: string | null;
}

/** Check the decoded keys before reading a single value, including repeated blanks. */
export function hasRepeatedParam(params: URLSearchParams, ...keys: string[]): boolean {
  return keys.some(key => params.getAll(key).length > 1);
}

function segment(value?: string): string | null {
  if (!value) return null;
  try {
    const name = decodeURIComponent(value);
    return name.includes('/') ? null : name;
  } catch { return null; }
}

/** Detail paths carry their owner. Only lists use the optional stack filter. */
export function workspaceLocation({ pathname, search = '' }: { pathname: string; search?: string }) {
  const parts = pathname.split('/').filter(Boolean);
  // React Router decodes path segments and matches static names without regard
  // to case. Keep identifiers case sensitive and opaque handles encoded.
  const inProject = segment(parts[0])?.toLowerCase() === 'projects' && parts.length > 1;
  const project = inProject ? segment(parts[1]) : null;
  const page = parts.slice(inProject ? 2 : 0);
  if (page[0]) page[0] = segment(page[0])?.toLowerCase() ?? page[0];
  const stackDetail = page[0] === 'stacks' && page.length === 2;
  const appDetail = page[0] === 'apps' && page.length === 3;
  const filters = project && !stackDetail && !appDetail ? new URLSearchParams(search).getAll('stack') : [];
  const [filter] = filters;
  const invalidStackFilter = filters.length > 1 || (filter !== undefined && (!filter.trim() || filter.includes('/')));
  const stack = project && (stackDetail || appDetail ? segment(page[1]) : invalidStackFilter ? null : filter ?? null);
  // Repeated inner separators are not interchangeable with a single slash in React Router.
  const invalid = invalidStackFilter || /\/\/+[^/]/.test(pathname) || (inProject && (!project || ((stackDetail || appDetail) && !stack)));
  return { project, stack, pagePath: '/' + page.join('/'), stackDetail, appDetail, invalidStackFilter, invalid };
}

export function useWorkspace() {
  return workspaceLocation(useLocation());
}

export function workspaceHref({ project, stack }: Workspace, path = '/'): string {
  if (!project) return path;
  const { pathname = '/', search, hash } = parsePath(path);
  const params = new URLSearchParams(search);
  if (stack) params.set('stack', stack);
  else params.delete('stack');
  return createPath({ pathname: '/projects/' + encodeURIComponent(project) + (pathname === '/' ? '' : pathname), search: params.toString(), hash });
}

export function stackHref(project: string, stack: string) {
  return workspaceHref({ project, stack: null }, '/stacks/' + encodeURIComponent(stack));
}

export function appHref(project: string, stack: string, app: string) {
  return workspaceHref({ project, stack: null }, '/apps/' + encodeURIComponent(stack) + '/' + encodeURIComponent(app));
}

export function releaseHref(project: string | null, id: string, stack: string | null = null) {
  return workspaceHref({ project, stack }, '/releases/' + encodeURIComponent(id));
}

export function pipelineRunHref(run: string) {
  return '/pipelines?' + new URLSearchParams({ view: 'runs', run });
}

export function flowHref(
  workspace: { project: string | null; stack?: string | null },
  params: Record<string, string> = {}
): string {
  const search = new URLSearchParams(params).toString();
  return workspaceHref({ project: workspace.project, stack: workspace.stack ?? null }, '/flows' + (search ? '?' + search : ''));
}
