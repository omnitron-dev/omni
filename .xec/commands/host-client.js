import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

// This is the installed client entry point, never a remote shell command.
// The selected launcher and its Node executable belong to the service user.
// Only OS-owned executables may run before runuser drops root privileges.
export function hostClient({ account, uid, home }) {
  if (typeof account !== 'string' || !/^[a-z_][a-z0-9_-]{0,30}$/.test(account) || account === 'root' ||
      typeof uid !== 'string' || !/^[1-9][0-9]{0,9}$/.test(uid) || Number(uid) >= 4294967295 ||
      typeof home !== 'string' || !/^\/(?:var\/lib|home)\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,126}$/.test(home))
    throw Error('Use the dedicated Linux service account, numeric UID and absolute service home');
  const bin = home + '/.omnitron/runtime/bin/omnitron';
  return `#!/bin/sh
set -eu
umask 077
case "$(/usr/bin/id -u)" in
  0)
    [ "$(/usr/bin/id -u -- ${account})" = ${uid} ] || exit 77
    exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/sbin/runuser -u ${account} -- \\
      /usr/bin/env -i -C ${home} HOME=${home} USER=${account} LOGNAME=${account} \\
      PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR=/run/user/${uid} \\
      DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus ${bin} "$@" ;;
  ${uid}) exec ${bin} "$@" ;;
  *) echo "Omnitron belongs to the configured service account" >&2; exit 77 ;;
esac
`;
}

export function command(program) {
  program.command('host-client')
    .description('Prepare the Linux service CLI for publication through Omnitron Files')
    .allowExcessArguments(false)
    .requiredOption('--account <name>', 'User running the managed service pair')
    .requiredOption('--uid <number>', 'Verified UID of the service user')
    .requiredOption('--home <path>', 'Home directory from the host account database')
    .requiredOption('--output <file>', 'New local launcher file')
    .action(async values => {
      if (!isAbsolute(values.output)) throw Error('Specify an absolute output path');
      const contents = hostClient(values);
      await writeFile(values.output, contents, { mode: 0o700, flag: 'wx' });
      console.log(JSON.stringify({ file: values.output, sha256: createHash('sha256').update(contents).digest('hex') }));
    });
}
