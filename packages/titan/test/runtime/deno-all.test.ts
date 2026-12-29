import assert from 'node:assert/strict';

import { Application, createApp } from '../../dist/application/index.js';
import { Container } from '../../dist/nexus/index.js';
import { ConfigModule } from '../../dist/modules/config/index.js';
import { LoggerModule } from '../../dist/modules/logger/index.js';

Deno.test('Titan runs under Deno', () => {
  assert.ok(Deno.version.deno);
  assert.equal(typeof Deno.readFile, 'function');
  assert.equal(typeof Deno.writeFile, 'function');
  assert.ok(Deno.env);
});

Deno.test('Titan creates an application with its own container', () => {
  const app = createApp({ disableGracefulShutdown: true, name: 'deno-test-app' });
  assert.ok(app instanceof Application);
  assert.ok(app.container instanceof Container);
  assert.equal(app.name, 'deno-test-app');
});

Deno.test('Titan starts and stops without external services', async () => {
  const app = createApp({ disableCoreModules: true, disableGracefulShutdown: true });
  try {
    await app.start();
    assert.equal(app.isStarted, true);
  } finally {
    await app.stop();
  }
  assert.equal(app.isStarted, false);
});

Deno.test('Titan loads configuration and logging modules', () => {
  assert.equal(typeof ConfigModule, 'function');
  assert.equal(typeof LoggerModule, 'function');
});
