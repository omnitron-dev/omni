import { Service, Public } from '@omnitron-dev/titan/decorators';
import { getCurrentAuth } from '../services/auth-context.js';
import type { FileNodeRequest, IOmnitronFileNodeService } from '../shared/dto/files.js';
import type { FileNode } from './file-node.js';
import type { ArchiveNotice } from '../project/recipient-retention.js';

/** Mesh-only endpoint. Human callers use OmnitronFiles and its live-session/audit boundary. */
@Service({ name: 'OmnitronFileNode' })
export class FileNodeRpcService implements IOmnitronFileNodeService {
  private retiring = false;
  constructor(private readonly files: FileNode,
    private readonly onRetirement?: (notice: ArchiveNotice, guard: (root: string, release: string) => string) => Promise<boolean>) {}

  /** No filesystem selector. Only the mesh publisher of the consumed upload
   * can report its retirement, on a worker with an active process owner. */
  @Public({ auth: { roles: ['service_role'] } })
  async confirmArchiveRetirement(notice: ArchiveNotice): Promise<boolean> {
    if (!this.onRetirement || this.retiring) return false;
    this.retiring = true;
    try {
      return await this.onRetirement(notice, (root, release) => {
        const auth = getCurrentAuth(), expiry = auth?.metadata?.['expiresAt'];
        if (!auth || auth.roles?.length !== 1 || auth.roles[0] !== 'service_role' ||
            auth.metadata?.['principalType'] !== 'service' || auth.metadata?.['isServiceRole'] !== true ||
            typeof expiry !== 'number' || !Number.isSafeInteger(expiry) || expiry <= Date.now() ||
            typeof auth.userId !== 'string' || !auth.userId.startsWith('mesh:') || !this.files.allowsRetirement(root, release))
          throw Error('An idle receiving node and its authenticated publisher are required');
        return auth.userId;
      });
    } catch { return false; }
    finally { this.retiring = false; }
  }
  @Public({ auth: { roles: ['service_role'] } })
  async invoke(data: { actor: string; request: FileNodeRequest }): Promise<unknown> {
    const principal = getCurrentAuth();
    if (
      !principal?.userId ||
      !principal.roles?.includes('service_role') ||
      !principal.userId.startsWith('mesh:') ||
      principal.metadata?.['isServiceRole'] !== true ||
      !data ||
      typeof data.actor !== 'string' ||
      data.actor.length > 150
    )
      throw new Error('File node protocol requires an authenticated control-plane peer');
    return this.files.invoke(`${principal.userId}:${data.actor}`, data.request);
  }
}
