import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? '2.1.326'} (Claude Code)\n`);
  process.exit(0);
}
appendFileSync(join(process.env.HOME, 'asked-claude.log'), `${args.join(' ')}\n`);
let status;
try {
  status = readFileSync(join(process.env.HOME, 'claude-status.json'), 'utf8');
} catch {
  status = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' });
}
process.stdout.write(status);
process.exit(/"loggedIn":true/.test(status) ? 0 : 1);
