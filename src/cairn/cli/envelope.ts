// Shared JSON envelope builder for both `cairn context` and `cairn optimize` so exit codes,
// status labels, and schema_version stay consistent across commands.
import { redactDeep } from '../core/security/redactor.js';

export interface JsonEnvelopeInput {
  command: string;
  code: number;
  status?: string;
  data?: unknown;
  warnings?: string[];
  errors?: string[];
}

export function statusForExitCode(code: number): string {
  if (code === 0) return 'success';
  if (code === 2) return 'invalid_arguments';
  if (code === 3) return 'missing_resource';
  if (code === 4) return 'partial';
  if (code === 5) return 'cancelled';
  if (code === 6) return 'integrity_violation';
  return 'error';
}

export function buildJsonEnvelope(input: JsonEnvelopeInput) {
  return redactDeep({
    schema_version: 1,
    command: input.command,
    ok: input.code === 0,
    status: input.status ?? statusForExitCode(input.code),
    data: input.data ?? null,
    warnings: input.warnings ?? [],
    errors: input.errors ?? [],
  });
}
