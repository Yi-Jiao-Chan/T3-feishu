import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

// Kernel-owned locks survive parent crashes and are released when the last
// process exits. There is no stale PID file to race while reclaiming ownership.
export async function runLocked(directory: string, entry: string, args: string[]): Promise<number> {
  if (process.platform !== 'linux') throw new Error('Run the bridge on the Linux T3 server');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const child = spawn('flock', ['--exclusive', '--nonblock', '--no-fork', '--conflict-exit-code', '73',
    join(directory, 'bridge.lock'), process.execPath, entry, ...args, '--lock-held'], { stdio: 'inherit' });
  const term = () => { child.kill('SIGTERM'); };
  const interrupt = () => { child.kill('SIGINT'); };
  process.once('SIGTERM', term);
  process.once('SIGINT', interrupt);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
  } finally {
    process.removeListener('SIGTERM', term);
    process.removeListener('SIGINT', interrupt);
  }
}
