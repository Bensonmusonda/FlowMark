import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractFilePathsFromArgv } = require('./src/launch-files.js');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowmark-launch-'));
const mdFile = path.join(tmpDir, 'notes.md');
const markdownFile = path.join(tmpDir, 'guide.markdown');
const fakeExe = path.join(tmpDir, 'FlowMark.exe');
const subDir = path.join(tmpDir, 'folder');

fs.writeFileSync(mdFile, '# Notes\n');
fs.writeFileSync(markdownFile, '# Guide\n');
fs.writeFileSync(fakeExe, '');
fs.mkdirSync(subDir);

try {
  // Packaged mode: argv[0] is app exe, argv[1..] are user args
  const packaged = extractFilePathsFromArgv(
    [fakeExe, mdFile, '--dev', subDir, path.join(tmpDir, 'missing.md')],
    tmpDir,
    true
  );
  assert.deepEqual(packaged, [mdFile], 'Packaged mode extracts existing file and skips flags, dirs, missing files');

  // Dev mode: argv[0] is electron.exe, argv[1] is ".", argv[2..] are user args
  const dev = extractFilePathsFromArgv(
    [fakeExe, '.', `"${mdFile}"`, 'guide.markdown', '--inspect=9229'],
    tmpDir,
    false
  );
  assert.deepEqual(dev, [mdFile, markdownFile], 'Dev mode strips quotes and resolves relative paths');

  // Ignores .exe and deduplicates case-insensitively on Windows
  const deduped = extractFilePathsFromArgv(
    [fakeExe, fakeExe, mdFile, mdFile.toUpperCase()],
    tmpDir,
    true
  );
  if (process.platform === 'win32') {
    assert.deepEqual(deduped, [mdFile], 'Deduplicates Windows paths case-insensitively and ignores .exe');
  } else {
    assert.ok(deduped.includes(mdFile));
  }

  console.log('Launch file argument parsing tests passed!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
