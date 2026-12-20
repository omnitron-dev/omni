import type { AssetManifest, GenerateAssetManifestOptions } from './types.js';

export function generateAssetManifest(
  currentAssets: AssetManifest,
  options?: GenerateAssetManifestOptions
): AssetManifest {
  const prev: AssetManifest = {};
  if (
    options?.carryPreviousBuildForward &&
    options.previousManifest &&
    typeof options.previousManifest === 'object' &&
    !Array.isArray(options.previousManifest)
  ) {
    const rawPrev = options.previousManifest;
    for (const [key, val] of Object.entries(rawPrev)) {
      if (
        (key.startsWith('routes/') || key.endsWith('.html') || key.endsWith('.md') || key.startsWith('pagefind/')) &&
        !(key in currentAssets)
      ) {
        continue;
      }
      prev[key] = val;
    }
  }
  // Page renderers discover shared CSS concurrently. Neither completion
  // order nor the host's locale should change the published JSON bytes.
  const assets = { ...prev, ...currentAssets };
  return Object.fromEntries(Object.keys(assets).sort().map(key => {
    const entry = assets[key]!;
    if (typeof entry === 'string') return [key, entry];
    const { path, hash, sizeBytes, sri } = entry;
    return [key, {
      path,
      ...(hash === undefined ? {} : { hash }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(sri === undefined ? {} : { sri }),
    }];
  }));
}

export function carryPreviousBuildForward(
  previousManifest: AssetManifest | null | undefined,
  currentManifest: AssetManifest
): AssetManifest {
  return generateAssetManifest(currentManifest, {
    carryPreviousBuildForward: true,
    previousManifest,
  });
}
