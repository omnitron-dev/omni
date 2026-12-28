import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPackageGates, runPackageGates, verifyPackageGates } from '../../src/release/package-gates.js';

describe('declared package release gates', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'package-gates-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (gates: unknown, gateTimeoutMinutes?: unknown) => fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: { build: 'tsc', 'test:unit': 'vitest run' }, omnitron: { release: { gates, gateTimeoutMinutes } },
  }));
  it('preserves script order and rejects conflicting authorities', () => {
    write(['test:unit', 'build']);
    expect(readPackageGates(root)?.names).toEqual(['test:unit', 'build']);
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts/gates.mjs'), '');
    expect(() => readPackageGates(root)).toThrow(/Choose one/);
    write(undefined);
    expect(readPackageGates(root)).toBeUndefined();
  });
  it.each([[], ['missing'], ['build','build'], ['--if-present'], ['../build'], ['build; true'], ['__proto__']])('rejects invalid declarations', (...gates) => {
    write(gates); expect(() => readPackageGates(root)).toThrow();
  });
  it('uses the committed limit by name after selection and records what the runner received', async () => {
    write(['test:unit', 'build'], { build: 300 });
    const policy = readPackageGates(root)!;
    const observed: number[] = [];
    const gates = await runPackageGates(['build', 'test:unit'], async (_, index, ms) => {
      observed.push(ms);
      return { code: 0, timedOut: index === 0 };
    }, undefined, policy.timeoutMs);
    expect(observed).toEqual([18_000_000, 7_200_000]);
    expect(gates.map(gate => gate.timeoutMs)).toEqual(observed);
    expect(gates.map(gate => gate.status)).toEqual(['timed-out', 'passed']);
  });
  it('rejects a changed policy, script or runner after install and between gates', () => {
    write(['build'], { build: 300 });
    const committed = readPackageGates(root);
    expect(() => verifyPackageGates(root, committed, false)).not.toThrow();
    write(['build'], { build: 301 });
    expect(() => verifyPackageGates(root, committed, false)).toThrow(/changed/);
    write(['build'], { build: 300 });
    const file = path.join(root, 'package.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('tsc', 'echo'));
    expect(() => verifyPackageGates(root, committed, false)).toThrow(/changed/);
    write(undefined);
    expect(() => verifyPackageGates(root, committed, false)).toThrow(/changed/);
    expect(() => verifyPackageGates(root, undefined, true)).toThrow(/changed/);
  });
  it('rejects unbound, misspelled and unbounded deadlines before running any script', () => {
    for (const value of [null, [], true, 5, { typo: 1 }, ...[0, -1, 0.5, '5', null, 1441].map(build => ({ build }))]) {
      write(['build'], value);
      expect(() => readPackageGates(root)).toThrow(/gateTimeoutMinutes/);
    }
    write(undefined, { build: 5 });
    expect(() => readPackageGates(root)).toThrow(/requires package/);
  });
  it('keeps killed, timed-out and never-started work separate from success', async () => {
    const states = await runPackageGates(['build','unit','integration','bundle'], async (_name, index) => ({
      code: [0, 1, null, 0][index]!, timedOut: index === 3,
    }));
    expect(states.map(gate => gate.status)).toEqual(['passed','failed','killed','timed-out']);
    const cancel = new AbortController();
    const stopped = await runPackageGates(['first','second'], async () => {
      cancel.abort(); return { code: 0, timedOut: false };
    }, cancel.signal);
    expect(stopped.map(gate => gate.status)).toEqual(['killed','not-run']);
  });
});
