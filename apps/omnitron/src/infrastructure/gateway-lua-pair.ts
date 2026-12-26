// Shared by the controller and Xec, which reads this module directly before a build.
// No contents, credentials or absolute paths cross the review boundary.
export interface GatewayLuaPair {
  container: string;
  native: string;
  file: string;
  from: string;
  to: string;
  generation: string;
  previousInfrastructure: string;
  infrastructure: string;
}

const digests = ['container', 'native', 'from', 'to', 'generation', 'previousInfrastructure', 'infrastructure'] as const;
export const gatewayLuaModule = /^lua\/[A-Za-z_][A-Za-z0-9_]{0,127}\.lua$/;

export function validLuaPair(pair: GatewayLuaPair) {
  return !!pair && typeof pair === 'object' && !Array.isArray(pair) && Object.keys(pair).length === digests.length + 1 &&
    Object.hasOwn(pair, 'file') && typeof pair.file === 'string' && gatewayLuaModule.test(pair.file) &&
    digests.every(key => Object.hasOwn(pair, key) && typeof pair[key] === 'string' && /^[0-9a-f]{64}$/.test(pair[key])) &&
    pair.from !== pair.to && pair.previousInfrastructure !== pair.infrastructure;
}

export function reverseLuaPair(a?: GatewayLuaPair, b?: GatewayLuaPair) {
  if (a === undefined || b === undefined) return a === b;
  return validLuaPair(a) && validLuaPair(b) && a.generation !== b.generation && a.native === b.native &&
    a.file === b.file && a.container === b.container && a.from === b.to && a.to === b.from &&
    a.previousInfrastructure === b.infrastructure && a.infrastructure === b.previousInfrastructure;
}
