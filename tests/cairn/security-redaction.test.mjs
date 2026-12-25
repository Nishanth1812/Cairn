// Tests for src/cairn/core/security/redactor.ts (deep redaction of CLI JSON) and pii.ts (what counts as personal data).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadSecurityModules } from './securityModules.mjs';

const SECRET_KEY = 'sk-ant-api03-Q3vX9kLm2NpR7sT4wYz8BcDf1GhJ6KlMnPqRsTuVwXyZa0bCdEfGhIjKlMn';

let modules;
before(async () => { modules = await loadSecurityModules(); });
after(() => modules?.cleanup());

test('secrets used as object keys are redacted, not only values', () => {
  const out = modules.redactor.redactDeep({ [`key ${SECRET_KEY}`]: 1, nested: { [SECRET_KEY]: 'ok' } });
  assert.equal(JSON.stringify(out).includes(SECRET_KEY), false);
  assert.deepEqual(out, { 'key [REDACTED_SECRET:api-key-sk]': 1, nested: { '[REDACTED_SECRET:api-key-sk]': 'ok' } });
});

test('redactDeep keeps Date values as dates so JSON output still carries the timestamp', () => {
  const when = new Date('2026-12-12T10:00:00.000Z');
  const out = modules.redactor.redactDeep({ at: when, n: null, count: 3 });
  assert.equal(out.at, when);
  assert.equal(JSON.stringify(out), '{"at":"2026-12-12T10:00:00.000Z","n":null,"count":3}');
});

test('redactDeep redacts secrets inside strings in arrays and objects', () => {
  assert.deepEqual(modules.redactor.redactDeep({ a: [`x ${SECRET_KEY}`], b: { c: 'plain' } }), { a: ['x [REDACTED_SECRET:api-key-sk]'], b: { c: 'plain' } });
});

const piiMasked = [
  ['email', 'mail dn8.porps@gmail.com now', 'mail [EMAIL_1] now'],
  ['email in a URL query', 'https://example.test/reset?email=ann.lee@example.com&x=1', 'https://example.test/reset?email=[EMAIL_1]&x=1'],
  ['email in angle brackets', 'Ann <ann+tag@mail.example.co.uk>.', 'Ann <[EMAIL_1]>.'],
  ['dashed phone', 'call 555-123-4567', 'call [PHONE_1]'],
  ['parenthesised phone', 'call (555) 123-4567', 'call [PHONE_1]'],
  ['dotted phone', 'call 555.123.4567', 'call [PHONE_1]'],
  ['SSN', 'ssn 123-45-6789', 'ssn [SSN_1]'],
];

const piiKept = [
  ['ISO date', 'released 2026-12-12'],
  ['ISO timestamp', 'at 2026-12-12T10:00:00Z'],
  ['semantic version', 'version 1.2.3 and 10.0.0.1'],
  ['epoch seconds', 'epoch 1700000000'],
  ['bare ten digit id', 'id 12345678901'],
  ['short dashed id', 'ids 555-1234'],
  ['package version', 'npm i react@18.3.1 next@15.0.0-canary.1 left-pad@1.x.x'],
  ['pinned action', 'uses: actions/checkout@v7.0.1-rc.next'],
  ['SSH remote', 'git@github.com:owner/repo.git'],
  ['image scale', 'assets/icon@2x.png logo@3x.png'],
  ['path with an at sign', 'src/pages/user@example.com/index.ts'],
  ['scoped package', '@scope/pkg.name'],
];

for (const [label, input, expected] of piiMasked) {
  test(`personal data is masked: ${label}`, () => {
    assert.equal(new modules.pii.PIIVault().mask(input), expected);
  });
}

for (const [label, input] of piiKept) {
  test(`non-personal numbers are left alone: ${label}`, () => {
    assert.equal(new modules.pii.PIIVault().mask(input), input);
  });
}

test('the same email gets the same placeholder and restores exactly', () => {
  const vault = new modules.pii.PIIVault();
  const masked = vault.mask('a@b.com and a@b.com and c@d.com');
  assert.equal(masked, '[EMAIL_1] and [EMAIL_1] and [EMAIL_2]');
  assert.equal(vault.restore(masked), 'a@b.com and a@b.com and c@d.com');
});
