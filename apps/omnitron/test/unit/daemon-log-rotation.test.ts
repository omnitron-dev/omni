import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { ReopenableFileStream } from '../../src/daemon/daemon.module.js';
import { registerDaemonJobs } from '../../src/daemon/daemon-scheduler.js';
import { LogManager } from '../../src/monitoring/log-manager.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function fixture(capture = false) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-owner-'));
  const manager = new LogManager({
    baseDir, ...(capture && { journalPath: path.join(baseDir, 'journal.sqlite') }),
    defaults: { maxSize: '1kb', maxFiles: 4, compress: true },
  }, {} as never);
  cleanups.push(async () => {
    await manager.dispose();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
  return { manager, main: manager.getLogFilePath('omnitron'), errors: manager.getLogFilePath('omnitron', 'error') };
}

it('the application log worker leaves both files of the separate daemon writer alone', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { manager, main, errors } = fixture(true);
  const text = 'a'.repeat(1024);
  for (const file of [main, errors]) fs.writeFileSync(file, text);
  vi.advanceTimersByTime(60_000);
  await manager.flush();
  for (const file of [main, errors]) {
    expect(fs.statSync(file).size).toBe(text.length);
    expect(fs.existsSync(file + '.1.gz')).toBe(false);
  }
});

it('the daemon scheduler rotates its two files and waits for both writers', async () => {
  const { manager, main, errors } = fixture();
  const jobs = new Map<string, () => Promise<void>>();
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  registerDaemonJobs({ addInterval: (name: string, _ms: number, job: () => Promise<void>) => jobs.set(name, job) } as never, {
    logger: logger as never, orchestrator: {} as never, metricsService: {} as never,
    authService: null, alertService: null, fleetService: null, infraService: null,
    logManager: manager, metricsInterval: 1000, healthCheckInterval: 1000,
  });
  const seen = new Set<string>();
  manager.onRotate(async (_name, file) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    seen.add(file);
  });
  const files = [main, errors];
  for (const file of files) fs.writeFileSync(file, file.repeat(1024));
  await jobs.get('log-rotation')!();
  expect(seen).toEqual(new Set(files));
  for (const file of files) {
    expect(gunzipSync(fs.readFileSync(file + '.1.gz')).toString()).toBe(file.repeat(1024));
    expect(fs.statSync(file).size).toBe(0);
  }
  expect(logger.error).not.toHaveBeenCalled();
});

it('seals an in-flight short write before compression and switches queued records to the new file', async () => {
  const { manager, main } = fixture();
  const stream = new ReopenableFileStream(main);
  const write = (text: string) => new Promise<void>((resolve, reject) => {
    stream.write(Buffer.from(text), error => error ? reject(error) : resolve());
  });
  const before = 'first line\n', during = 'last line before rotation\n', after = 'first line after rotation\n';
  await write(before);
  const compress = vi.spyOn(manager, 'compressFile');
  const actual = fs.write.bind(fs);
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  let switching!: () => void;
  const entered = new Promise<void>(resolve => { switching = resolve; });
  manager.onRotate(() => { switching(); return stream.reopen(); });
  vi.spyOn(fs, 'write').mockImplementationOnce(((fd, buffer, offset, _length, position, callback) => {
    void blocked.then(() => actual(fd, buffer, offset, 3, position, callback));
  }) as typeof fs.write);
  try {
    const penultimate = write(during);
    let complete = false;
    const rotation = manager.rotateLog('omnitron').then(() => { complete = true; });
    await entered;
    const last = write(after);
    await new Promise<void>(resolve => setImmediate(resolve));
    const premature = complete || compress.mock.calls.length > 0 || fs.existsSync(main + '.1.gz');
    resume();
    await Promise.all([penultimate, rotation, last]);
    expect(premature).toBe(false);
    expect(gunzipSync(fs.readFileSync(main + '.1.gz')).toString()).toBe(before + during);
    expect(fs.readFileSync(main, 'utf8')).toBe(after);
  } finally {
    resume();
    stream.destroy();
    await new Promise<void>(resolve => stream.once('close', resolve));
  }
});

it('leaves live bytes alone and reports a failed rename', async () => {
  const { manager, main } = fixture();
  fs.writeFileSync(main, 'still live');
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
    if (a === main) throw Object.assign(new Error('rename refused'), { code: 'EACCES' });
    rename(a, b);
  });
  await expect(manager.rotateLog('omnitron')).rejects.toThrow('rename refused');
  expect(fs.readFileSync(main, 'utf8')).toBe('still live');
});

it('closing a writer during a rotation barrier cannot install the pending descriptor', async () => {
  const { main } = fixture();
  const stream = new ReopenableFileStream(main);
  const close = vi.spyOn(fs, 'close');
  const closed = vi.spyOn(fs, 'closeSync');
  let finish!: () => void;
  vi.spyOn(fs, 'fsync').mockImplementationOnce((_fd, done) => { finish = () => done(null); });
  const switching = stream.reopen();
  const result = expect(switching).rejects.toThrow();
  const finished = new Promise<void>(resolve => stream.once('close', resolve));
  stream.destroy();
  await finished;
  finish();
  await result;
  expect(close).not.toHaveBeenCalled();
  expect(new Set(closed.mock.calls.map(([fd]) => fd)).size).toBe(2);
});
