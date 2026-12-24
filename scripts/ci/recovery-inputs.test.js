import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command } from '../../.xec/commands/recovery-inputs.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const sha = data => createHash('sha256').update(data).digest('hex');
const pipeline = { definition: 'pipeline.json', store: 'releases', source: 'source' };
const request = { registeredRoot: '/qa/project', apps: ['api'], incumbent: {}, candidate: {}, recovery: {} };
const approval = Buffer.from('{"protocol":2}\n');
const plan = Buffer.from('{"kind":"handler-rehearsal-input", "deploymentAuthorized":false}\n');
const pins = { 'approval-sha256': sha(approval), 'plan-sha256': sha(plan) };
const handler = { 'handler-request': 'request.json', approval: 'approval.json', 'handler-plan': 'plan.json',
  'qa-home': '/qa/home', ...pins };

function operator(options = {}) {
  const calls = [], output = [];
  const parse = (values, ...extra) => {
    const cli = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} });
    command(cli, {
      loadStager: mode => (...args) => {
        calls.push({ mode, args });
        return { files: 5, deploymentAuthorized: false };
      },
      progress: json => output.push(JSON.parse(json)),
      ...options,
    });
    const argv = Object.entries(values).flatMap(([key, value]) => ['--' + key, value]);
    return cli.parseAsync(['recovery-inputs', ...argv, ...extra], { from: 'user' });
  };
  return { parse, calls, output };
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'handler-inputs-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const values = { ...pins, 'qa-home': root };
  for (const [key, bytes] of [['handler-request', JSON.stringify(request)], ['approval', approval], ['handler-plan', plan]]) {
    values[key] = path.join(root, handler[key]);
    await fs.writeFile(values[key], bytes, { mode: 0o600 });
  }
  return { ...operator(), values, root };
}

test('recovery-inputs preserves native Pipeline staging and delivers exact handler bytes only to the dedicated SDK', async t => {
  const { parse, calls, output, values, root } = await fixture(t);
  await parse(pipeline);
  await parse(values);
  assert.deepEqual(calls, [
    { mode: 'pipeline', args: [pipeline.definition, pipeline.store, pipeline.source] },
    { mode: 'handler', args: [
      { ...request, approval, approvalSha256: pins['approval-sha256'] },
      { plan, planSha256: pins['plan-sha256'], qaHome: root },
    ] },
  ]);
  assert.deepEqual(output, Array(2).fill({ files: 5, deploymentAuthorized: false }));
});

test('refuses every partial, mixed, repeated or malformed option set before staging', async () => {
  const { parse, calls } = operator();
  for (const group of [handler, pipeline]) {
    for (const [key, value] of Object.entries(group)) {
      const partial = { ...group };
      delete partial[key];
      await assert.rejects(parse(partial), /one complete input set/);
      await assert.rejects(parse(group, '--' + key, value), /exactly once/);
    }
  }
  for (const merged of [{}, { ...pipeline, ...handler }, { ...pipeline, approval: 'f' }, { ...handler, source: 's' }])
    await assert.rejects(parse(merged), /one complete input set/);
  for (const key of Object.keys(pins))
    await assert.rejects(parse({ ...handler, [key]: 'F'.repeat(64) }), /lowercase SHA-256/);
  await assert.rejects(parse({ ...handler, 'qa-home': 'relative' }), /absolute QA home/);
  await assert.rejects(parse(handler, 'extra'), /too many arguments/);
  assert.deepEqual(calls, []);
});

test('the real staging adapter refuses both modes outside Linux', { skip: process.platform === 'linux' }, async () => {
  const { parse } = operator({ loadStager: undefined });
  for (const values of [pipeline, handler]) await assert.rejects(parse(values), /Linux qualification node/);
});

test('an older SDK or unexpected deployment authority cannot produce a handler receipt', async t => {
  const { values } = await fixture(t);
  await assert.rejects(operator({ loadStager: () => undefined }).parse(values), /lacks the selected recovery staging API/);
  for (const receipt of [{ files: 5 }, { deploymentAuthorized: true }]) {
    const { parse, output } = operator({ loadStager: () => () => receipt });
    await assert.rejects(parse(values), /Invalid handler staging receipt/);
    assert.deepEqual(output, []);
  }
});

test('requires strict request JSON and independent pins over both original files', async t => {
  const { parse, calls, values } = await fixture(t);
  for (const key of Object.keys(pins))
    await assert.rejects(parse({ ...values, [key]: '0'.repeat(64) }), /independent SHA-256/);
  for (const document of [
    JSON.stringify({ ...request, planSha256: '0'.repeat(64) }),
    JSON.stringify({ ...request, registeredRoot: undefined }),
    JSON.stringify(request).replace('{', '{"apps":[],'),
    'null',
  ]) {
    await fs.writeFile(values['handler-request'], document);
    await assert.rejects(parse(values), /request fields|Duplicate JSON key/);
  }
  assert.deepEqual(calls, []);
});

test('rejects non-physical, empty and oversized inputs before invoking either SDK path', async t => {
  const { parse, calls, values, root } = await fixture(t);
  const invalid = path.join(root, 'invalid');
  const alias = path.join(root, 'alias');
  await fs.symlink(root, alias);
  for (const key of ['handler-request', 'approval', 'handler-plan']) {
    const check = file => parse({ ...values, [key]: file });
    await assert.rejects(check(path.join(alias, handler[key])), /physical/);
    await fs.symlink(values[key], invalid);
    await assert.rejects(check(invalid), /physical/);
    await fs.unlink(invalid);
    await assert.rejects(check(root), /type or size/);
    for (const size of [0, (key === 'handler-plan' ? 512 : 128) * 1024 + 1]) {
      await fs.writeFile(invalid, Buffer.alloc(size));
      await assert.rejects(check(invalid), /type or size/);
      await fs.unlink(invalid);
    }
  }
  assert.deepEqual(calls, []);
});
