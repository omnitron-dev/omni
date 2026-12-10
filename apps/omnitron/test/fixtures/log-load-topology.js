import fs from 'node:fs';
import { createToken } from '@omnitron-dev/titan/nexus';
import pool from './topology.mjs';

const query = app => app.container.resolve(createToken('topology:FixtureRecoveryPool')).snapshot();
export default {
  ...pool,
  processes: [...pool.processes, {
    name: 'reader', critical: true, module: './reader.js', topology: { access: ['FixtureRecoveryPool'] },
    hooks: {
      async afterStart(app) {
        const peer = await query(app);
        fs.appendFileSync(process.env.PROBE_RECEIPT, JSON.stringify({ reader: process.pid, worker: peer.pid }) + '\n');
      },
      async onHealthCheck(app) {
        const peer = await query(app);
        return { status: 'healthy', checks: [{ name: 'pool-rpc', status: Number.isInteger(peer.pid) ? 'pass' : 'fail' }] };
      },
    },
  }],
};
