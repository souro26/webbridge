import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'apps', 'extension', 'dist');
const outDir = path.join(rootDir, 'dist-packages');
const outZip = path.join(outDir, 'webbridge-extension.zip');

if (!fs.existsSync(path.join(distDir, 'manifest.json'))) {
  console.error('Missing apps/extension/dist/manifest.json. Run pnpm build first.');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
if (fs.existsSync(outZip)) {
  fs.rmSync(outZip, { force: true });
}

if (process.platform === 'win32') {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${path.join(distDir, '*')}' -DestinationPath '${outZip}' -Force`,
    ],
    { stdio: 'inherit' },
  );
} else {
  execFileSync('zip', ['-r', outZip, '.'], { cwd: distDir, stdio: 'inherit' });
}

const stats = fs.statSync(outZip);
console.log(`Packaged Chrome extension: ${outZip} (${stats.size} bytes)`);
