import { bindReceiver } from './host-delivery.js';

export function command(program, options = {}) {
  program.command('host-receiver-bind <nodeId>').allowExcessArguments(false)
    .description('Bind the verified receiver inputs to a controller registration without connecting to the node')
    .requiredOption('--inbox-id <uuid>', 'Fresh lowercase UUIDv4')
    .requiredOption('--operator-directory <path>', 'Private receiver inputs from host-operator')
    .requiredOption('--operator-review <sha256>', 'Digest returned by host-operator for that receiver')
    .requiredOption('--receiver-artifact <sha256>', 'Receiver runtime digest from the qualified native build')
    .requiredOption('--inventory-directory <path>', 'Private inventory from host-receiver')
    .requiredOption('--receiver-review <sha256>', 'Digest returned by host-receiver')
    .requiredOption('--qualification <file>', 'Independent receiver-proof.json from the same systemd run')
    .requiredOption('--qualification-sha256 <sha256>', 'Digest of the original qualification file')
    .option('--previous-inbox-id <uuid>', 'Confirmed installation to retain at this registration')
    .option('--previous-manifest <sha256>', 'Manifest of the previous receiver')
    .option('--previous-review <sha256>', 'Approved installation review of the previous receiver')
    .option('--previous-artifact <sha256>', 'Runtime digest of the previous receiver')
    .action(async (node, values) => {
      const receipt = await bindReceiver(node, values, options);
      (options.progress ?? console.log)(JSON.stringify(receipt, null, 2));
    });
}
