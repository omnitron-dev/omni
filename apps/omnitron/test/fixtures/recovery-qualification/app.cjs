const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'), crypto = require('node:crypto');
const path = require('node:path');
// The fixture is unpacked at <sandbox>/tmp/app.cjs in both execution environments.
const root = path.dirname(__dirname);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const db = new DatabaseSync(path.join(root, 'state/data.sqlite'));
db.exec('CREATE TABLE IF NOT EXISTS history(name TEXT PRIMARY KEY, sha256 TEXT); CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, request TEXT UNIQUE, value TEXT)');
if (process.argv[2] === '--interrupt-before-commit') {
  db.exec('BEGIN');
  const name = process.argv[3];
  db.prepare('INSERT INTO history VALUES (?,?)').run(name, sha('SQL '+name));
  process.exit(75);
}
const q = JSON.parse(fs.readFileSync(0, 'utf8'));
if (fs.readFileSync(path.join(root, 'input/statics/index.html'),'utf8') !== ROLE || q.releaseId !== ROLE) process.exit(2);
const prior = ['main/218.sql'], names = [...prior, ...q.addedMigrations];
const phase = q.phase;
const singleInterrupted = phase === 'candidate-partial' && q.addedMigrations.length === 1;
let interruptedMigration;
if (singleInterrupted) {
  const name = q.addedMigrations[0];
  const {status} = require('node:child_process').spawnSync(process.execPath, ['--no-warnings', __filename, '--interrupt-before-commit', name]);
  if (status !== 75 || db.prepare('SELECT 1 FROM history WHERE name=?').get(name)) throw Error('Expected interrupted transaction to roll back');
  interruptedMigration = {name, exitCode:status};
}
const through = phase === 'baseline' || singleInterrupted ? 1 : phase === 'candidate-partial' ? 2 : names.length;
if (phase === 'baseline' || phase === 'candidate-partial' || phase === 'candidate-write' || phase === 'recovery-complete')
  for (const name of names.slice(0, through))
    db.prepare('INSERT OR IGNORE INTO history VALUES (?,?)').run(name, sha('SQL '+name));
const insert = phase === 'baseline' ? 'before' : phase.startsWith('candidate-') ? 'candidate' :
  ['recovery-write','recovery-replay'].includes(phase) ? 'after' : null;
let replay;
if (q.replay || insert) {
  const key = q.replay?.key ?? insert;
  const value = JSON.stringify({ run: q.challenge, key });
  db.prepare('INSERT INTO records VALUES (?,?,?) ON CONFLICT(request) DO NOTHING').run(crypto.randomUUID(), key, value);
  const result = db.prepare('SELECT id,value FROM records WHERE request=?').get(key);
  if (result.value !== value) throw Error('Operation key reused with different input');
  if (q.replay) replay = { key, recordSet: 'awards', requestSha256: sha(value), recordId: result.id };
}
const history = db.prepare('SELECT name,sha256 FROM history ORDER BY rowid').all();
const rows = Object.fromEntries(db.prepare('SELECT id,value FROM records').all().map(r=>[r.id,sha(JSON.stringify(r))]));
const checked = JSON.stringify(history) === JSON.stringify(names.slice(0,through).map(name=>({name,sha256:sha('SQL '+name)})));
console.log(JSON.stringify({phase, challenge:q.challenge, history, records:{awards:rows},
  verification:{exitCode:checked?0:2,checkedMigrations:history.length,historySha256:sha(JSON.stringify(history)),
    ...(interruptedMigration && {interruptedMigration}), ...(replay && {replay})}}));
db.close();
