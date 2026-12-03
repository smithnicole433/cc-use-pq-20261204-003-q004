import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

for (const folder of ['bin', 'domain', 'distribution', 'records', 'views', 'examples', 'test']) {
  for (const entry of readdirSync(new URL('../' + folder + '/', import.meta.url))) {
    if (!entry.endsWith('.mjs')) continue;
    const status = spawnSync(process.execPath, ['--check', folder + '/' + entry], { stdio: 'inherit' });
    if (status.status !== 0) process.exit(status.status ?? 1);
  }
}
