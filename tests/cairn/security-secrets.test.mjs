// Unit tests for src/cairn/core/security/secretScanner.ts: well-known token shapes, generic credential assignments, and code that must stay readable.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadSecurityModules } from './securityModules.mjs';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// Deterministic filler with the right length and alphabet, so the fixtures are obviously synthetic and stable.
const body = (length, alphabet = ALNUM) => Array.from({ length }, (_, i) => alphabet[(i * 7 + 3) % alphabet.length]).join('');

let modules;
let scanner;
before(async () => { modules = await loadSecurityModules(); scanner = modules.secretScanner; });
after(() => modules?.cleanup());

const wellKnownTokens = [
  ['github-token', `ghp_${body(36)}`],
  ['github-token', `github_pat_${body(82)}`],
  ['api-key-sk', `sk-ant-api03-${body(40)}`],
  ['api-key-sk', `sk-proj-${body(40)}`],
  ['npm-token', `npm_${body(36)}`],
  ['google-oauth-token', `ya29.${body(40)}`],
  ['sendgrid-key', `SG.${body(22)}.${body(43)}`],
  ['slack-token', `xoxb-${body(12, '0123456789')}-${body(24)}`],
  ['stripe-secret-key', `sk_live_${body(24)}`],
  ['aws-access-key', `AKIA${body(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')}`],
  ['google-api-key', `AIza${body(35)}`],
  ['aws-access-key', `ASIA${body(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')}`],
  ['slack-token', `xapp-1-${body(30)}`],
  ['stripe-secret-key', `sk_test_${body(24)}`],
  ['gitlab-token', `glrt-${body(24)}`],
  ['webhook-secret', `whsec_${body(32)}`],
  ['huggingface-token', `hf_${body(34)}`],
  ['pypi-token', `pypi-${body(60)}`],
  ['docker-token', `dckr_pat_${body(27)}`],
  ['age-secret-key', `AGE-SECRET-KEY-1${body(58, 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L')}`],
];

for (const [type, token] of wellKnownTokens) {
  test(`${type} token shape ${token.slice(0, 8)}... is found and redacted without any label`, () => {
    const line = `see ${token} for details`;
    assert.ok(scanner.scanText(line).some((finding) => finding.type === type), `expected a ${type} finding`);
    const redacted = scanner.redactSecrets(line);
    assert.doesNotMatch(redacted, new RegExp(token.slice(0, 20).replace(/[.]/g, '\\.')));
    assert.equal(redacted, `see [REDACTED_SECRET:${type}] for details`);
  });
}

test('an unlabelled Anthropic key with hyphens is redacted, not left in the clear', () => {
  const key = 'sk-ant-api03-Q3vX9kLm2NpR7sT4wYz8BcDf1GhJ6KlMnPqRsTuVwXyZa0bCdEfGhIjKlMn';
  assert.equal(scanner.redactSecrets(`ran with ${key}`), 'ran with [REDACTED_SECRET:api-key-sk]');
});

test('ordinary words that merely contain "sk-" are not treated as keys', () => {
  for (const text of [
    'risk-based-assessment-framework-overview-document-v2',
    'disk-usage-monitor-service-configuration-file',
    'see docs/task-manager-service-configuration-reference.md',
  ]) {
    assert.equal(scanner.redactSecrets(text), text);
    assert.deepEqual(scanner.scanText(text), []);
  }
});

const codeExpressions = [
  'const token = getToken();',
  'let password = hashPassword(input, salt);',
  'secret = loadSecret();',
  'const apiKey = getApiKey2Value();',
  'this.token = await refreshToken();',
  'token = config.authToken.value;',
  'const token = tokenProvider;',
  'if (token === undefined) return;',
  'token: string;',
  'const secret = process.env.APP_SECRET || defaultSecretName;',
  'const token = accessTokenProvider2Factory.create();',
  'export const token = createToken(user.id);',
  'const bypass = "yes"; const compass = "north";',
  "const kind = current ? 'token' : name;\nconst other = 'x';",
  "const secret = '\nnot closed on this line';",
  'const pwd = process.cwd();',
  'const privateKeyPath = resolvePrivateKeyPath(home);',
  'checksum = 5d41402abc4b2a76b9719d911017c592',
];

for (const line of codeExpressions) {
  test(`code is not redacted: ${line}`, () => {
    assert.equal(scanner.redactSecrets(line), line);
    assert.deepEqual(scanner.scanText(line).filter((finding) => finding.type === 'generic-credential'), []);
  });
}

const credentialAssignments = [
  ['quoted string literal', 'const token = "gh0Stv2Kq7Lm1Rn8Xp3Zc";', 'gh0Stv2Kq7Lm1Rn8Xp3Zc'],
  ['.env style bare value', 'TOKEN=abc123def456ghi789jkl', 'abc123def456ghi789jkl'],
  ['.env style with a 32-character key', 'API_KEY=Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg', 'Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg'],
  ['JSON key with quoted value', '{"token": "Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg"}', 'Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg'],
  ['JSON password', '{"password": "hunter2-correct-horse"}', 'hunter2-correct-horse'],
  ['YAML style single quotes', "secret: 'Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg'", 'Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg'],
  ['hex private key', `PRIVATE_KEY=0x${'4c0883a69102937d'.repeat(4)}`, '4c0883a69102937d'],
  ['hex encryption key', `ENCRYPTION_KEY=${'9f86d081884c7d65'.repeat(4)}`, '9f86d081884c7d65'],
  ['name ending in KEY after SECRET', 'SECRET_KEY = "django-insecure-value"', 'django-insecure-value'],
  ['JWT_SECRET_KEY', "JWT_SECRET_KEY: 'a-long-signing-value'", 'a-long-signing-value'],
  ['DB_PASS', 'DB_PASS="tiger-scott-1"', 'tiger-scott-1'],
  ['passphrase', 'passphrase: "open sesame 1"', 'open sesame 1'],
  ['pwd', "pwd = 'tiger-scott-2'", 'tiger-scott-2'],
  ['query string password', 'https://example.test/cb?password=Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg&x=1', 'Zk9x2Lm7Qp4Rs8Tv1Wy6Bn3Hc5Jd0Fg'],
  ['secret-bearing path with a file extension', 'C:\\repos\\demo\\token=super-secret-canary-987.txt', 'super-secret-canary-987'],
];

for (const [label, line, value] of credentialAssignments) {
  test(`credential assignment is redacted: ${label}`, () => {
    const redacted = scanner.redactSecrets(line);
    assert.match(redacted, /\[REDACTED_SECRET:/);
    assert.doesNotMatch(redacted, new RegExp(value));
  });
}

test('scanning a long run of letters or base64 stays linear (no quadratic connection-string backtracking)', () => {
  const blob = `${'a'.repeat(60000)}Qk9+${'b'.repeat(60000)} done`;
  const started = process.cpuUsage(); // CPU time, so other work on the machine does not count
  scanner.redactSecrets(blob);
  const elapsed = process.cpuUsage(started).user / 1000;
  assert.ok(elapsed < 2000, `scan took ${Math.round(elapsed)} ms`);
});

test('a connection string with credentials is still redacted after the scheme pattern is anchored', () => {
  const redacted = scanner.redactSecrets('db postgres://user:hunter2@db:5432/app and https://svc:pw@example.test');
  assert.match(redacted, /\[REDACTED_SECRET:connection-string\]/);
  assert.doesNotMatch(redacted, /hunter2|svc:pw/);
});

const pem = (kind) => `-----BEGIN ${kind}-----\nMIIEabc\nMIIEdef\n-----END ${kind}-----`;

test('a redacted multi-line secret keeps the line numbers of everything after it', () => {
  for (const kind of ['RSA PRIVATE KEY', 'PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'PGP PRIVATE KEY BLOCK']) {
    const text = `first\n${pem(kind)}\nlast`;
    const redacted = scanner.redactSecrets(text);
    assert.doesNotMatch(redacted, /MIIE/);
    assert.equal(redacted.split('\n').length, text.split('\n').length, kind);
    assert.equal(redacted.split('\n').at(-1), 'last');
  }
});

test('every key is redacted when several follow each other, and public keys stay readable', () => {
  const redacted = scanner.redactSecrets(`${pem('PRIVATE KEY')}\nbetween\n${pem('EC PRIVATE KEY')}\n${pem('PUBLIC KEY')}`);
  assert.equal(redacted.match(/REDACTED_SECRET:pem-private-key/g).length, 2);
  assert.match(redacted, /between/);
  assert.match(redacted, /BEGIN PUBLIC KEY/);
});

test('many BEGIN lines without an END do not slow the scan down', () => {
  const text = '-----BEGIN PRIVATE KEY-----\n'.repeat(40_000); // took minutes when each BEGIN searched the rest of the text
  const start = process.cpuUsage();
  assert.deepEqual(scanner.scanText(text), []);
  assert.ok(process.cpuUsage(start).user < 3_000_000);
});
