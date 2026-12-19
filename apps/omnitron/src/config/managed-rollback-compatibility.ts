/** Only the reviewed commitment belongs in the allocation. Evidence and
 * local observation capabilities never enter the browser or the mesh. */
export interface ManagedRollbackCompatibility {
  protocol: 1;
  digest: string;
}
