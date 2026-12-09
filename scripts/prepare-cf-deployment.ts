import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface WorkerProfile {
  name: string;
  main?: string;
  d1_databases?: Array<{ migrations_dir?: string }>;
}

const root = fileURLToPath(new URL('../', import.meta.url));
const deployDir = join(root, 'deploy/cloudflare');
const name = process.argv[2];
if (!name || !['district', 'educateos-site', 'observe'].includes(name)) {
  throw new Error('Usage: prepare-cf-deployment.ts <district|educateos-site|observe>');
}
const source = join(root, 'deployments', name, '.glass/wrangler.jsonc');
// The checked-in profiles use whole-line comments.
const config = JSON.parse(
  readFileSync(source, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n'),
) as WorkerProfile;
if (!config.name || !config.main) throw new Error(`Invalid deployment profile ${source}`);
config.main = relative(deployDir, resolve(dirname(source), config.main));
// ForgeGraph applies these with cf d1 migrations apply before the Worker upload.
for (const db of config.d1_databases ?? []) delete db.migrations_dir;

const scratch = mkdtempSync(join(tmpdir(), 'dataflare-cf-migrate-'));
const generated = join(deployDir, '.generated');
try {
  symlinkSync(join(deployDir, 'node_modules'), join(scratch, 'node_modules'), 'junction');
  writeFileSync(join(scratch, 'package.json'), readFileSync(join(deployDir, 'package.json')));
  writeFileSync(join(scratch, 'wrangler.json'), JSON.stringify(config));
  execFileSync(join(deployDir, 'node_modules/.bin/cf'), ['migrate'], {
    cwd: scratch,
    stdio: 'inherit',
  });
  rmSync(generated, { recursive: true, force: true });
  mkdirSync(generated);
  copyFileSync(join(scratch, 'cloudflare.config.ts'), join(generated, 'cloudflare.config.ts'));
  const tooling = join(scratch, 'wrangler.config.ts');
  const output = join(generated, 'wrangler.config.ts');
  if (existsSync(tooling)) copyFileSync(tooling, output);
  else writeFileSync(output, 'export default {};\n');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
