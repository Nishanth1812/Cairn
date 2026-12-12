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
  '.npmrc', '.yarnrc.yml', '.netrc', '_netrc', '.pypirc', '.git-credentials', '.pgpass', '.htpasswd',
  'credentials', 'credentials.json',
]);

// Patterns on the file name. Code files that merely mention these words (`credentials.ts`, `secrets.test.ts`) do not match.
const sensitiveFilePatterns: readonly RegExp[] = [
  /\.(?:pem|key|p12|pfx|pkcs12|keystore)$/,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/,
  /\.tfstate(?:\.|$)/,
  /\.tfvars(?:\.json)?$/,
  /^secrets\.(?:json|ya?ml|toml)$/,
  /^service-account.*\.json$/,
];

export function isSensitivePath(relativePath: string): boolean {
  const parts = normalizePath(relativePath);
  const name = parts[parts.length - 1];
  if (name === undefined) return false;
  if (parts.some((part) => sensitiveDirectories.has(part))) return true;
  if (parts.some((part, index) => part === '.config' && parts[index + 1] === 'gcloud')) return true;
  if (parts.some((part) => part === '.env' || part.startsWith('.env.') || part.endsWith('.env'))) return true;
  return sensitiveFileNames.has(name) || sensitiveFilePatterns.some((pattern) => pattern.test(name));
}

export function shouldExcludePath(relativePath: string): boolean {
  return isSensitivePath(relativePath);
}
