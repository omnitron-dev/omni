import { Module, NetronToken } from '@omnitron-dev/titan';
import type { Netron } from '@omnitron-dev/titan/netron';
import { createToken, type DynamicModule } from '@omnitron-dev/titan/nexus';
import { DATABASE_MANAGER, type DatabaseManager } from '@omnitron-dev/titan-database';
import { LUMEN_OPTIONS_TOKEN } from './constants.js';
import { AccessFilterService } from './access/access-filter.service.js';
import { LiveEditService } from './live/live-edit.service.js';
import type { ReminderScheduler } from './live/reminders.js';
import { LumenService } from './lumen.service.js';
import type { LumenModuleAsyncOptions, LumenModuleOptions } from './types.js';

// Nexus interns the scheduler service token by name. A file-only Lumen host
// does not need to install the optional scheduler package.
const scheduler = createToken<ReminderScheduler>('SCHEDULER_SERVICE');

// One lazy dependency graph for bare, synchronous and asynchronous modules.
const providers = [
  {
    provide: AccessFilterService,
    useFactory: (options: LumenModuleOptions) => new AccessFilterService(options.accessFilter),
    inject: [LUMEN_OPTIONS_TOKEN],
  },
  {
    provide: LiveEditService,
    useFactory: (options: LumenModuleOptions, database: DatabaseManager | undefined, access: AccessFilterService,
      jobs?: ReminderScheduler) => new LiveEditService(options.liveEdit, database, access, jobs),
    inject: [LUMEN_OPTIONS_TOKEN, { token: DATABASE_MANAGER, optional: true }, AccessFilterService,
      { token: scheduler, optional: true }],
  },
  {
    provide: LumenService,
    useFactory: (options: LumenModuleOptions, access: AccessFilterService, live: LiveEditService, netron?: Netron) =>
      new LumenService(options, access, live, netron),
    inject: [LUMEN_OPTIONS_TOKEN, AccessFilterService, LiveEditService, { token: NetronToken, optional: true }],
  },
] satisfies NonNullable<DynamicModule['providers']>;
const exports = [LUMEN_OPTIONS_TOKEN, LumenService, AccessFilterService, LiveEditService];

@Module({ providers: [{ provide: LUMEN_OPTIONS_TOKEN, useValue: {} }, ...providers], exports })
export class LumenModule {
  readonly name = 'LumenModule';

  static forRoot(options: LumenModuleOptions = {}): DynamicModule {
    return {
      module: LumenModule,
      providers: [{ provide: LUMEN_OPTIONS_TOKEN, useValue: { ...options } }, ...providers],
      exports,
      global: options.global,
    };
  }

  static forRootAsync(options: LumenModuleAsyncOptions): DynamicModule {
    return {
      module: LumenModule,
      imports: options.imports,
      providers: [{ provide: LUMEN_OPTIONS_TOKEN, useFactory: options.useFactory, inject: options.inject ?? [] }, ...providers],
      exports,
      global: options.global,
    };
  }
}
