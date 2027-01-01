// Thin command dispatcher: routes each command group to its own lazy-loaded module so lookups never load setup, health, bench, or migration code.
import { fail, type Result } from './shared.js';

export { KNOWN_FLAGS } from './shared.js';

const SETUP_DOCTOR_GROUPS = new Set(['init', 'setup', 'auto', 'doctor', 'hooks', 'onboard', 'instructions']);

export async function runCommand(args: string[], compactOutput = false): Promise<Result> {
  const [group, sub] = args;
  // `context verify` is the verify command; a bare `context verify` stays a search for the word.
  if (group === 'context' && sub === 'verify' && (args.includes('--') || args.includes('--suggest'))) {
    const { runManageCommand } = await import('./manage.js');
    return runManageCommand(['verify', ...args.slice(2)], compactOutput);
  }
  if (group === 'search' || group === 'context') {
    const { runLookupCommand } = await import('./lookup.js');
    return runLookupCommand(args, compactOutput);
  }
  if (group && SETUP_DOCTOR_GROUPS.has(group)) {
    const { runSetupDoctorCommand } = await import('./doctor.js');
    return runSetupDoctorCommand(args, compactOutput);
  }
  if (group) {
    const { runManageCommand } = await import('./manage.js');
    return runManageCommand(args, compactOutput);
  }
  fail(`Unknown command: ${group ?? ''}`, 2);
}
