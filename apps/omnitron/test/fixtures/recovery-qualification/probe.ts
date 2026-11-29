/// <reference types="@xec-sh/cli/globals" />
import { readFileSync } from 'node:fs';

const request = readFileSync(0);
const archive = '/input/artifacts/ledger.tgz';
const file = '/tmp/app.cjs';
await $.execute({ command: '/usr/bin/tar', args: ['-xzf', archive, '-C', '/tmp', 'app.cjs'], shell: false });
const response = await $.execute({ command: process.execPath, args: ['--no-warnings', file], stdin: request, shell: false });
process.stdout.write(response.stdout);
