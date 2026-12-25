// Table-driven tests for src/cairn/core/security/paths.ts: credential and key files stay out of the index, code named after secrets does not.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadSecurityModules } from './securityModules.mjs';

let modules;
let isSensitivePath;
before(async () => { modules = await loadSecurityModules(); ({ isSensitivePath } = modules.paths); });
after(() => modules?.cleanup());

const excluded = [
  // environment and dotfile credentials
  '.env',
  'apps/web/.env.local',
  'config/.env.production',
  'deploy/prod.env',
  '.npmrc',
  'packages/api/.npmrc',
  '.yarnrc.yml',
  '.netrc',
  '_netrc',
  '.pypirc',
  '.git-credentials',
  '.pgpass',
  '.htpasswd',
  // infrastructure state and variables
  'infra/terraform.tfvars',
  'infra/prod.tfvars.json',
  'terraform.tfstate',
  'terraform.tfstate.backup',
  // named secret and credential files
  'config/secrets.json',
  'config/secrets.yaml',
  'secrets.yml',
  'secrets.toml',
  'credentials',
  'config/credentials.json',
  'service-account-prod.json',
  'service-account.json',
  '.config/gcloud/application_default_credentials.json',
  '.aws/credentials',
  '.docker/config.json',
  // keys and certificates
  'certs/server.pem',
  'certs/server.key',
  'certs/client.p12',
  'certs/app.pfx',
  'android/release.keystore',
  'keys/id_rsa',
  'keys/id_ed25519',
  'keys/id_ecdsa',
  'deploy/id_rsa.pub',
  '.ssh/config',
  // Windows separators and mixed case must normalise to the same rule
  'config\\secrets.json',
  'CONFIG\\SECRETS.JSON',
  'home\\user\\.config\\gcloud\\creds.json',
  'deploy\\id_rsa',
  'C:\\repo\\.env',
  '.\\.npmrc',
  // secrets named by other tools
  '.envrc', '.env-local', '.env_prod', '.dev.vars', '.dev.vars.production', '.vault-token', '.terraformrc', '.pgpass',
  'deploy/server.ppk', 'android/release.jks', 'vault.kdbx', 'office.ovpn', 'private.asc', 'AuthKey_ABC.p8',
  'kubeconfig', 'kubeconfig.yaml', 'prod.kubeconfig', 'local.settings.json', 'api/appsettings.Production.json',
  'app-firebase-adminsdk-x1.json',
];

const allowed = [
  // code that happens to be named after a secret
  'src/credentials.ts',
  'src/auth/credentials.ts',
  'src/credentials/index.ts',
  'src/secrets.test.ts',
  'src/config/secrets.ts',
  'src/secrets/index.ts',
  'src/keyboard.ts',
  'src/id_rsa_helpers.ts',
  // ordinary config and docs
  'docs/secrets.md',
  'docs/credentials.md',
  'src/env.ts',
  'src/environment.ts',
  '.environment.md',
  'appsettings.json',
  'wrangler.toml',
  'src/kubeconfig_loader.go',
  'docs/firebase-adminsdk.md',
  '.npmrc.md',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tokens.json',
  '.github/workflows/ci.yml',
  '.gitignore',
  'src\\auth\\credentials.ts',
  'src\\config\\secrets.ts',
];

for (const path of excluded) {
  test(`sensitive path is excluded from the index: ${path}`, () => {
    assert.equal(isSensitivePath(path), true);
  });
}

for (const path of allowed) {
  test(`ordinary path stays indexed: ${path}`, () => {
    assert.equal(isSensitivePath(path), false);
  });
}
