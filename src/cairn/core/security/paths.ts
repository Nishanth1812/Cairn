function normalizePath(path: string): string[] {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part.toLowerCase());
  }
  return parts;
}

// Folders whose contents are credentials wherever they sit in the repo.
const sensitiveDirectories = new Set(['.git', '.hg', '.svn', '.ssh', '.aws', '.gnupg', '.docker', '.kube']);

// Exact file names that hold credentials. Matched on the file name only, so a source folder with the same name stays indexed.
// `.yarnrc.yml` may carry an npmAuthToken, so it is excluded as a whole.
const sensitiveFileNames = new Set([
  '.npmrc', '.yarnrc.yml', '.netrc', '_netrc', '.pypirc', '.git-credentials', '.pgpass', '.my.cnf', '.htpasswd',
  '.vault-token', '.terraformrc', 'terraform.rc', '.s3cfg', '.boto', '.dockercfg', '.dockerconfigjson',
  'credentials', 'credentials.json', 'local.settings.json', '.envrc',
]);

// Patterns on the file name. Code files that merely mention these words (`credentials.ts`, `secrets.test.ts`) do not match.
const sensitiveFilePatterns: readonly RegExp[] = [
  /\.(?:pem|key|p8|p12|pfx|pkcs12|keystore|jks|ppk|kdbx?|ovpn|asc|gpg)$/,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/,
  /\.tfstate(?:\.|$)/,
  /\.tfvars(?:\.json)?$/,
  /^secrets\.(?:json|ya?ml|toml)$/,
  /^service-account.*\.json$/,
  /firebase-adminsdk.*\.json$/,
  /^appsettings\..+\.json$/, // per-environment overrides; appsettings.json itself is ordinary config
  /^kubeconfig(?:\.|$)|\.kubeconfig$/,
  /^\.dev\.vars(?:\.|$)/,
];

export function isSensitivePath(relativePath: string): boolean {
  const parts = normalizePath(relativePath);
  const name = parts[parts.length - 1];
  if (name === undefined) return false;
  if (parts.some((part) => sensitiveDirectories.has(part))) return true;
  if (parts.some((part, index) => part === '.config' && parts[index + 1] === 'gcloud')) return true;
  if (parts.some((part) => /^\.env(?:[._-]|$)|\.env$/.test(part))) return true;
  return sensitiveFileNames.has(name) || sensitiveFilePatterns.some((pattern) => pattern.test(name));
}

export function shouldExcludePath(relativePath: string): boolean {
  return isSensitivePath(relativePath);
}
