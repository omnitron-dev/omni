import 'reflect-metadata';
import { expect, it, vi } from 'vitest';
import { Public, Service, SERVICE_ANNOTATION, type ExtendedServiceMetadata } from '../../src/decorators/core.js';
import { publicServiceMetadata } from '../../src/netron/service-metadata.js';
import { getServiceMetadata } from '../../src/netron/utils.js';
import { Container } from '../../src/nexus/index.js';

it('publishes decorated fields before construction and lets DI construct the service exactly once', async () => {
  const construct = vi.fn();
  class Dependency {
    status = 'ready';
  }

  @Service('catalog@1.0.0')
  class Catalog {
    @Public({ readonly: true, transports: ['ws'] })
    readonly status: string;

    constructor(private dependency: Dependency) {
      construct();
      this.status = dependency.status;
    }

    @Public()
    read(): string {
      return this.dependency.status;
    }
  }

  expect(construct).not.toHaveBeenCalled();
  const metadata = Reflect.getMetadata(SERVICE_ANNOTATION, Catalog) as ExtendedServiceMetadata;
  expect(metadata.properties).toEqual({ status: { type: 'String', readonly: true, transports: ['websocket'] } });
  const container = new Container();
  container.register(Dependency).register(Catalog, { useClass: Catalog, inject: [Dependency] });
  const instance = container.resolve(Catalog);
  expect(container.resolve(Catalog)).toBe(instance);
  expect(instance.read()).toBe('ready');
  expect(construct).toHaveBeenCalledTimes(1);
  const published = publicServiceMetadata(getServiceMetadata(instance)!);
  expect(published.properties).toEqual(metadata.properties);
  expect(Object.keys(published.methods)).toEqual(['read']);
  await container.dispose();
});

it('inherits public fields without leaking redeclarations or new sibling properties', () => {
  class Base {
    @Public({ readonly: true })
    label: string = 'base';

    @Public()
    count: number = 0;
  }

  @Service('first')
  class First extends Base {
    @Public({ transports: ['tcp'] })
    override label: string = 'first';

    @Public()
    extra: boolean = false;
  }

  @Service('second')
  class Second extends Base {}

  expect(getServiceMetadata(new First())?.properties).toEqual({
    label: { type: 'String', readonly: false, transports: ['tcp'] },
    count: { type: 'Number', readonly: false },
    extra: { type: 'Boolean', readonly: false },
  });
  expect(getServiceMetadata(new Second())?.properties).toEqual({
    label: { type: 'String', readonly: true },
    count: { type: 'Number', readonly: false },
  });
});

it('never runs field initializers or getters to discover the RPC surface', () => {
  const initialize = vi.fn(() => 'visible');
  const read = vi.fn(() => 1);
  const symbol = Symbol('local');
  class Visibility {
    @Public()
    static shared = 'static';

    @Public()
    value: string = initialize();

    hidden = 'hidden';

    [symbol] = 'symbol';

    @Public()
    get computed(): number {
      return read();
    }
  }

  // Call the decorator with the actual symbol. Oxc's legacy transform
  // currently substitutes null for a computed decorator key.
  Public()(Visibility.prototype, symbol);
  Service('visibility')(Visibility);
  const metadata = Reflect.getMetadata(SERVICE_ANNOTATION, Visibility) as ExtendedServiceMetadata;
  expect(initialize).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(metadata.properties).toEqual({ value: { type: 'String', readonly: false } });
  expect(metadata.methods).toEqual({});
});
