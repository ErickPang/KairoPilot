import process from 'node:process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const output = await fs.mkdtemp(path.join(os.tmpdir(), 'kairo-runtime-real-'));
await build({ entryPoints: ['scripts/runtime-real-model.ts'], outfile: path.join(output, 'entry.cjs'), bundle: true, format: 'cjs', platform: 'node', external: ['electron'], plugins: [{ name: 'native', setup(builder) { builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: require.resolve('better-sqlite3'), external: true })); } }] });
console.log(`Runtime real-model evidence: ${output}`);
const child = spawn(require('electron'), [path.join(output, 'entry.cjs')], { cwd: process.cwd(), env: { ...process.env, KAIROPILOT_TEST_ROOT: path.join(output, 'data'), KAIROPILOT_RUNTIME_REAL_OUTPUT: output }, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', data => process.stdout.write(data));
// Never forward provider errors or credentials from stderr.
child.stderr.resume();
const timeout = setTimeout(() => child.kill('SIGKILL'), 180000);
const code = await new Promise(resolve => { child.once('error', () => resolve(1)); child.once('exit', resolve); });
clearTimeout(timeout);
const report = JSON.parse(await fs.readFile(path.join(output, 'report.json'), 'utf8').catch(() => '{"success":false,"error":"No final report; the bounded runtime did not complete."}'));
console.log(JSON.stringify(report));
if (code !== 0 || !report.success) process.exitCode = 1;
