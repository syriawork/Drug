#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));

// Run specific tests
const { execSync } = await import('child_process');

const testDir = __dirname;
console.log('Running stage7 test...');
try {
  const output = execSync('node --test ' + testDir + '/dist/tests/stage7/ipc-boundary.test.js', { encoding: 'utf8' });
  console.log(output);
} catch (e) {
  console.log(e.stdout || e.stderr);
}

console.log('\n\nRunning stage9 test...');
try {
  const output = execSync('node --test ' + testDir + '/dist/tests/stage9/users-ipc.test.js', { encoding: 'utf8' });
  console.log(output);
} catch (e) {
  console.log(e.stdout || e.stderr);
}