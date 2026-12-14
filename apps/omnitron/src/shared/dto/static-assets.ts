export type StaticAssetOwner = { project: string; stack: string; app: string };

/** Only the trusted deployer can supply a physical directory. */
export type StaticAssetSource = { root: string; files: Record<string, string> };
export type StaticAssetPublication = { owner: StaticAssetOwner; sources: StaticAssetSource[] };
export type StaticAssetReceipt = {
  assetsRoot: string;
  manifestSha256: string;
  files: number;
  added: number;
  reused: number;
  bytes: number;
};

/** The node resolves the binding from the prepared release. File names are relative to assets/. */
export type FleetStaticAssetSource = {
  releaseId: string;
  manifestSha256: string;
  binding: string;
  artifactSha256: string;
  files: Record<string, string>;
};
export type LocalStaticAssetRequest = { owner: StaticAssetOwner; sources: FleetStaticAssetSource[] };
export type FleetStaticAssetRequest = LocalStaticAssetRequest & { nodeId: string };
export type FleetStaticAssetReceipt = StaticAssetReceipt & Pick<FleetStaticAssetRequest, 'nodeId' | 'owner'>;
