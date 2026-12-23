import { writeSync } from 'node:fs';
import { Application } from '@omnitron-dev/titan/application';
import { OnShutdown, Process } from '../../src/decorators.js';

/** The same ownership boundary as a process embedding a Titan application. */
@Process()
export default class ManagedApplication {
  private app!: Application;
  private signalDuringStop = false;

  async init({ foreign, signalDuringStop }: { foreign: boolean; signalDuringStop: boolean }) {
    this.signalDuringStop = signalDuringStop;
    if (foreign) {
      process.on('uncaughtException', () => { writeSync(1, 'foreign-listener\n'); });
    }
    this.app = await Application.create({ disableCoreModules: true, processHandlers: false });
    this.app.registerCleanup(() => { writeSync(1, 'application-cleanup\n'); });
    await this.app.start();
    process.on('message', (message) => {
      if (message === 'exception') throw new Error('fixture failure');
      if (message === 'rejection') void Promise.reject(new Error('fixture rejection'));
    });
  }

  @OnShutdown()
  async close() {
    writeSync(1, 'service-stopping\n');
    // Model the first supervisor escalation while IPC teardown is running.
    if (this.signalDuringStop) process.emit('SIGTERM', 'SIGTERM');
    await this.app.stop();
    writeSync(1, 'service-stopped\n');
  }
}
