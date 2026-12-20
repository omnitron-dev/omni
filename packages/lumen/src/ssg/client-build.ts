import { createRequire } from 'node:module';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LumenConfig } from '../config/schema.js';
import { hydrateStyles } from './hydrate-styles.js';

/** Context providers and their consumers must share the project's installed instance. */
export function consumerContextPackages(rootDir: string): string[] {
  const require = createRequire(resolve(rootDir, 'package.json'));
  return ['react', 'react-dom', '@emotion/react', 'react-hook-form', 'react-router', 'react-router-dom']
    .filter(name => {
      try {
        require.resolve(name);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return false;
        throw error;
      }
    });
}

/** Bundle the site's declared client entry through the platform's Vite toolchain. */
export async function buildClientAssets(
  rootDir: string,
  config: LumenConfig
): Promise<{
  assets: Map<string, string | Uint8Array>;
  scripts: string[];
  preloads: string[];
  styles: string[];
}> {
  const assets = new Map<string, string | Uint8Array>();
  const scripts: string[] = [];
  const staticImports = new Map<string, readonly string[]>();
  const styles: string[] = [];
  const { build } = await import('vite');
  const entry = config.clientEntry
    ? resolve(rootDir, config.clientEntry)
    : fileURLToPath(new URL(`./default-client${extname(import.meta.url)}`, import.meta.url));
  const bootstrap = 'virtual:lumen-client';
  const stylesModule = 'virtual:lumen-emotion';
  const result = await build({
    configFile: false,
    root: rootDir,
    publicDir: config.publicDir ? resolve(rootDir, config.publicDir) : false,
    base: config.baseUrl,
    plugins: config.externalSsrStyles ? [{
      name: 'lumen:emotion-ssr',
      resolveId(id) {
        if (id === bootstrap || id === stylesModule) return '\0' + id;
        return undefined;
      },
      load(id) {
        if (id === '\0' + bootstrap) {
          return `import "${stylesModule}"; import ${JSON.stringify(entry)};`;
        }
        if (id === '\0' + stylesModule) return hydrateStyles;
        return undefined;
      },
    }] : [],
    // A custom client owns shared provider contexts, including those consumed
    // by linked SDK packages. Optional providers remain optional for the site.
    resolve: config.clientEntry ? { dedupe: consumerContextPackages(rootDir) } : undefined,
    worker: { format: 'es' },
    build: {
      write: false,
      minify: true,
      emptyOutDir: false,
      rolldownOptions: {
        // This is an ordinary browser entry, not an RSC graph. Directives do not
        // alter browser execution; keep every other bundler diagnostic visible.
        onwarn(warning, warn) {
          if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning);
        },
        input: config.externalSsrStyles ? bootstrap : entry,
        output: {
          entryFileNames: 'assets/client.[hash].js',
          chunkFileNames: 'assets/[name].[hash].js',
          assetFileNames: 'assets/[name].[hash][extname]',
        },
      },
    },
  });
  for (const bundle of Array.isArray(result) ? result : [result]) {
    if (!('output' in bundle)) throw new Error('Lumen client build unexpectedly entered watch mode');
    for (const file of bundle.output) {
      assets.set(file.fileName, file.type === 'chunk' ? file.code : file.source);
      if (file.type === 'chunk') {
        staticImports.set(file.fileName, file.imports);
        if (file.isEntry) scripts.push(file.fileName);
      }
      if (file.fileName.endsWith('.css')) styles.push(file.fileName);
    }
  }
  // Follow only static edges to emitted modules. Iterating the growing set
  // visits direct dependencies first and handles shared chunks and cycles once.
  const reachable = new Set(scripts);
  const preloads: string[] = [];
  for (const name of reachable) {
    for (const dependency of staticImports.get(name) ?? []) {
      if (reachable.has(dependency) || !staticImports.has(dependency)) continue;
      reachable.add(dependency);
      preloads.push(dependency);
    }
  }
  return { assets, scripts, preloads, styles };
}
