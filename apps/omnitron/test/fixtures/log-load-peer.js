import fs from 'node:fs';
import path from 'node:path';

const file = process.env.OMNITRON_HEALTH_FILE;
const name = process.env.OMNITRON_APP_NAME.split('/').pop();
let sequence = 0;
const beat = () => {
  const report = { schemaVersion: 1, runId: process.env.OMNITRON_RUN_ID, timestamp: Date.now(),
    status: 'healthy', checks: [{ name: 'cycle', status: 'pass' }] };
  fs.writeFileSync(file + '.tmp', JSON.stringify(report));
  fs.renameSync(file + '.tmp', file);
  if (sequence < 200 && fs.existsSync(path.join(path.dirname(file), 'produce'))) {
    for (let i = 0; i < 10; i++) {
      process.stdout.write(JSON.stringify({ level: 20, msg: 'load/' + name + '/' + sequence++ }) + '\n');
    }
  }
};
beat();
setInterval(beat, 100);
process.send?.({ type: 'ready' });
