import fs from 'node:fs';
import { Command } from 'commander';

/** Experimental (RFC 0004): deterministic context packs and their offline validator. */
export const packCommand = new Command('pack')
  .description(
    'Experimental: build a deterministic, verifiable context packet for a commit (no model calls)'
  )
  .argument(
    '[request]',
    'Request JSON file (contextos.pack.request/v1); "-" or omitted reads stdin'
  )
  .option('--out <file>', 'Write the packet to a file instead of stdout')
  .option('--json', 'Accepted for symmetry: the packet and any error are always JSON')
  .action(async (requestFile: string | undefined, opts: { out?: string }) => {
    const { buildPack, serializePacket, resolvePackTarget, PackError } =
      await import('../../core/pack/index.js');
    try {
      const raw =
        requestFile && requestFile !== '-'
          ? fs.readFileSync(requestFile, 'utf8')
          : await readStdin();
      let request: unknown;
      try {
        request = JSON.parse(raw);
      } catch (error) {
        throw new PackError(
          'invalid_request',
          `The request is not valid JSON: ${(error as Error).message}`
        );
      }
      const { requestErrors } = await import('../../core/pack/index.js');
      const problems = requestErrors(request);
      if (problems.length) throw new PackError('invalid_request', problems.join('; '));
      const typed = request as import('../../core/pack/index.js').PackRequest;
      const target = resolvePackTarget(typed.project, typed.commit);
      const text = serializePacket(await buildPack(typed, target));
      if (opts.out) fs.writeFileSync(opts.out, text);
      else process.stdout.write(text);
    } catch (error) {
      const code = error instanceof PackError ? error.code : 'error';
      console.log(JSON.stringify({ error: { code, message: (error as Error).message } }));
      process.exitCode = 1;
    }
  });

packCommand
  .command('verify')
  .description(
    'Re-check every hash in a packet against a Git checkout. Fails closed; exits 1 on any failure.'
  )
  .argument('<packet>', 'Packet JSON file produced by `contextos pack`')
  .requiredOption('--repo <path>', 'Git checkout (or bare repository) that holds the packet commit')
  .option('--json', 'Accepted for symmetry: the report is always JSON')
  .action(async (packet: string, opts: { repo: string }) => {
    const { verifyPacketFile } = await import('../../core/pack/index.js');
    let report;
    try {
      report = await verifyPacketFile(packet, { repo: opts.repo });
    } catch (error) {
      report = {
        ok: false,
        checked: { items: 0, evidence: 0 },
        failures: [{ code: 'error', at: '$', message: (error as Error).message }]
      };
    }
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  });

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}
