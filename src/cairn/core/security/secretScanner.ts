export interface SecretFinding {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

interface Pattern {
  readonly type: string;
  readonly regex: RegExp;
  // Optional second check on a match, for shapes a regex cannot judge (entropy, character mix).
  readonly accept?: (match: RegExpMatchArray) => boolean;
}

// Names that hold a credential: `password`, `DB_PASS`, `JWT_SECRET_KEY`, `encryptionKey`. Short words count only at the start of a name
// part, so `bypass` and `compass` do not match.
const CREDENTIAL_NAME = '(?<!REDACTED_)(?:api[_-]?key|secret|token|password|passwd|passphrase|(?<![A-Za-z])(?:pass|pwd)|(?:private|encryption|signing|master)[_-]?key|access[_-]key)(?:[_-]?(?:key|value|base))*';

const patterns: readonly Pattern[] = [
  { type: 'github-token', regex: /(?:ghp|gho|ghu|ghs|ghr)_[0-9a-zA-Z]{36,}/g },
  { type: 'github-token', regex: /github_pat_[a-zA-Z0-9_]{82}/g },
  // Covers legacy `sk-<alnum>` keys and hyphenated ones (`sk-ant-api03-...`, `sk-proj-...`). The lookbehind keeps words such as `risk-` and `disk-` out.
  { type: 'api-key-sk', regex: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g },
  { type: 'npm-token', regex: /npm_[A-Za-z0-9]{36}/g },
  { type: 'google-oauth-token', regex: /ya29\.[A-Za-z0-9_-]{20,}/g },
  { type: 'sendgrid-key', regex: /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { type: 'aws-access-key', regex: /(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/g },
  { type: 'aws-secret-key', regex: /aws_secret_access_key\s*=\s*[a-zA-Z0-9/+=]{40}/gi },
  { type: 'jwt', regex: /eyJ[a-zA-Z0-9_-]{10,}\.(?:[a-zA-Z0-9_-]{10,}\.){1,2}[a-zA-Z0-9_-]{10,}/g },
  { type: 'slack-token', regex: /(?:xox[baprs]|xapp)-[0-9a-zA-Z-]{10,}/g },
  { type: 'stripe-secret-key', regex: /sk_(?:live|test)_[0-9a-zA-Z]{24,}/g },
  { type: 'stripe-restricted-key', regex: /rk_(?:live|test)_[0-9a-zA-Z]{24,}/g },
  { type: 'gitlab-token', regex: /gl(?:pat|rt)-[a-zA-Z0-9\-=_.]{20,}/g },
  { type: 'webhook-secret', regex: /whsec_[A-Za-z0-9+/=]{24,}/g },
  { type: 'huggingface-token', regex: /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{30,}/g },
  { type: 'pypi-token', regex: /pypi-[A-Za-z0-9_-]{50,}/g },
  { type: 'docker-token', regex: /dckr_pat_[A-Za-z0-9_-]{20,}/g },
  { type: 'age-secret-key', regex: /AGE-SECRET-KEY-1[0-9A-Z]{40,}/gi },
  { type: 'gcp-service-account', regex: /"type"\s*:\s*"service_account"/g },
  { type: 'gcp-private-key-id', regex: /"private_key_id"\s*:\s*"[^"]+"/g },
  { type: 'gcp-private-key', regex: /"private_key"\s*:\s*"(?:\\.|[^"\\])*"/g },
  { type: 'google-api-key', regex: /AIza[a-zA-Z0-9_-]{35}/g },
  { type: 'azure-storage-key', regex: /AccountKey=[a-zA-Z0-9+/=]{88}/gi },
  { type: 'digitalocean-token', regex: /do[por]_v1_[a-f0-9]{64}/g },
  { type: 'vault-token', regex: /hvs\.[a-zA-Z0-9_-]{24,}/g },
  { type: 'supabase-key', regex: /sbp_[a-f0-9]{40}/g },
  // A quoted value is a literal credential. The optional quote after the keyword covers JSON keys: `"token": "..."`. Both rules stay on one line.
  { type: 'generic-credential', regex: new RegExp(`${CREDENTIAL_NAME}["']?[ \\t]*[:=][ \\t]*(?:"(?:\\\\.|[^"\\\\\\r\\n])+"|'(?:\\\\.|[^'\\\\\\r\\n])+')`, 'gi') },
  // A bare value must be a single token of 16+ characters that is not a call, member access or index: `token = getToken();` stays readable.
  { type: 'generic-credential', regex: new RegExp(`${CREDENTIAL_NAME}["']?[ \\t]*[:=][ \\t]*([A-Za-z0-9_\\-+/=]{16,})(?![A-Za-z0-9_\\-+/=(\\[]|\\.[A-Za-z_]\\w*[(.\\[])`, 'gi'), accept: looksLikeBareCredential },
  { type: 'connection-string', regex: /(?:(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/)[^\s:@/]+:[^\s@/]+@[^\s]*/gi },
  // The lookbehind lets a scheme start only at its first character. Without it, every letter inside a long run restarts the
  // scheme scan, which is quadratic on large base64 or minified text.
  { type: 'connection-string', regex: /(?<![a-z0-9+.\-])[a-z][a-z0-9+.\-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi },
  { type: 'bearer-token', regex: /Authorization:\s*Bearer\s+[a-zA-Z0-9_\-.]+/gi },
];

const entropyCandidate = /[A-Za-z0-9+/=]{40,}/g;
const entropyHint = /(?:key|secret|token|password|passwd|credential|bearer|session|authorization)\b/i;
// Absolute POSIX paths (e.g. macOS /var/folders/.../T/...) can exceed 40 chars of [A-Za-z0-9/] and score >4.5 bits
// when a line also mentions "session"; do not redact filesystem paths as base64 high-entropy secrets.
const posixPathCandidate = /^\/(?:var|private|tmp|Users|home|opt|usr|etc|mnt|Volumes|Library|System|Applications)\/[^+=]*\//;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

// Real bare tokens mix letters and digits and look random. Plain identifiers such as `accessTokenProvider2Factory` have
// letter-word structure and score lower, so identifier-shaped values need a higher bar than values with `-`, `+`, `/` or `=`.
function looksLikeBareCredential(match: RegExpMatchArray): boolean {
  const value = match[1] ?? '';
  if (/^(?:0x)?[0-9a-f]{32,}$/i.test(value)) return true; // hex has 4 bits per character, so the entropy bar below never passes it
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return false;
  const identifierShaped = /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
  return shannonEntropy(value) >= (identifierShaped ? 4 : 3);
}

// Found with two forward scans, not one lazy regex: many BEGIN lines without an END made that regex quadratic.
function privateKeyBlocks(text: string): SecretFinding[] {
  const begin = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g, end = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
  const blocks: SecretFinding[] = [];
  for (let open = begin.exec(text); open; open = begin.exec(text)) {
    end.lastIndex = begin.lastIndex;
    if (!end.exec(text)) break;
    blocks.push({ type: 'pem-private-key', start: open.index, end: end.lastIndex });
    begin.lastIndex = end.lastIndex;
  }
  return blocks;
}

export function scanText(text: string): SecretFinding[] {
  const findings: SecretFinding[] = privateKeyBlocks(text);
  for (const { type, regex, accept } of patterns) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      const start = match.index;
      if (start !== undefined && (!accept || accept(match))) findings.push({ type, start, end: start + match[0].length });
    }
  }

  let lineOffset = 0;
  for (const line of text.split(/\r?\n/)) {
    if (entropyHint.test(line)) {
      entropyCandidate.lastIndex = 0;
      for (const match of line.matchAll(entropyCandidate)) {
        if (posixPathCandidate.test(match[0])) continue;
        if (shannonEntropy(match[0]) <= 4.5) continue;
        const start = lineOffset + (match.index ?? 0);
        findings.push({ type: 'high-entropy-string', start, end: start + match[0].length });
      }
    }
    if (lineOffset + line.length < text.length) {
      lineOffset += line.length + (text.slice(lineOffset + line.length).startsWith('\r\n') ? 2 : 1);
    }
  }

  findings.sort((a, b) => a.start - b.start || b.end - a.end);
  const filtered: SecretFinding[] = [];
  for (const finding of findings) {
    if (!filtered.length || finding.start >= filtered[filtered.length - 1]!.end) filtered.push(finding);
  }
  return filtered;
}

export function containsSecret(text: string): boolean {
  return scanText(text).length > 0;
}

export function redactSecrets(text: string): string {
  const findings = scanText(text);
  let redacted = '';
  let cursor = 0;
  for (const finding of findings) {
    redacted += text.slice(cursor, finding.start) + `[REDACTED_SECRET:${finding.type}]${'\n'.repeat(text.slice(finding.start, finding.end).split('\n').length - 1)}`; // keeps later line numbers right
    cursor = finding.end;
  }
  return redacted + text.slice(cursor);
}
