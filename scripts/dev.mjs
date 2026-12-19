/**
 * Dev loop: watch-compile TypeScript, then run the server with --watch.
 * Usage: npm run dev
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'dist', 'src', 'server', 'main.js');

const tsc = spawn('npx', ['tsc', '-w', '--preserveWatchOutput'], {
  cwd: root,
  stdio: 'inherit',
});

// Wait for the first successful build before starting the server.
await new Promise((resolve) => {
  const timer = setInterval(() => {
    if (existsSync(entry)) {
      clearInterval(timer);
      resolve(undefined);
    }
  }, 200);
});

const server = spawn(
  process.execPath,
  ['--watch', '--env-file-if-exists=.env', entry],
  { cwd: root, stdio: 'inherit' },
);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  tsc.kill();
  server.kill();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);