import path from 'node:path';

// Package managers prepend one or more checkout shims, including those of
// ancestor workspaces. They can run an unsealed dist from a different build.
// Limit this to the operator CLI. Build tools still need their workspace PATH.
export function controllerEnvironment(search = process.env.PATH ?? '') {
  const paths = search.split(path.delimiter).filter(entry =>
    path.isAbsolute(entry) && !path.normalize(entry).split(path.sep).some(part => part.toLowerCase() === 'node_modules'));
  if (!paths.length) throw Error('Put the installed Omnitron CLI on PATH outside node_modules');
  return { PATH: [...new Set(paths)].join(path.delimiter) };
}
