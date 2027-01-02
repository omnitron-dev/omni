/** The Console enrolls this one dedicated account on a clean Linux host. */
export const initialNodeAccount = { account: 'omnitron', home: '/var/lib/omnitron-node' } as const;

const clean = ['/usr/bin/env', '--ignore-environment', '--chdir=/', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL=C'];

/** Inputs are the controller's fixed profile or the validated installation
 * site. A probe must never select a user or executable from remote output. */
export function initialNodeCommands({ account, home }: { account: string; home: string } = initialNodeAccount) {
  const instanceHome = home + '/.omnitron';
  const launcher = instanceHome + '/runtime/bin/omnitron';
  const admin = [...clean, 'HOME=/root'];
  const user = [...admin, '/usr/sbin/runuser', '--user', account, '--', ...clean, 'HOME=' + home, 'OMNITRON_HOME=' + instanceHome];
  return { instanceHome, launcher, admin, user, json: [...user, launcher, '--json'] };
}
