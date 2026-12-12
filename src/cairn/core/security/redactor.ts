import { redactSecrets } from './secretScanner.js';
import { PIIVault } from './pii.js';

// Redact string values and keys, never serialized JSON: a match next to a quote would corrupt the document.
// Dates stay dates: walking their (empty) own properties would turn every timestamp into `{}`.
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactSafe(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value instanceof Date) return value;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactSafe(key), redactDeep(item)])) as T;
  return value;
}

export function redactSafe(text: string): string {
  return new PIIVault().mask(redactSecrets(text));
}
