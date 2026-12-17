const fs = require('fs');
const path = require('path');

const IGNORED_EXTENSIONS = new Set(['.exe', '.dll', '.asar']);

function extractFilePathsFromArgv(argv, workingDir = process.cwd(), isPackaged = false) {
  if (!Array.isArray(argv)) return [];

  const startIndex = isPackaged ? 1 : 2;
  const seen = new Set();
  const files = [];

  for (const rawArg of argv.slice(startIndex)) {
    if (typeof rawArg !== 'string') continue;
    const cleaned = rawArg.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.startsWith('-')) {
      continue;
    }

    const resolved = path.isAbsolute(cleaned)
      ? path.normalize(cleaned)
      : path.resolve(workingDir || process.cwd(), cleaned);

    const ext = path.extname(resolved).toLowerCase();
    if (IGNORED_EXTENSIONS.has(ext)) continue;

    const dedupeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupeKey)) continue;

    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        seen.add(dedupeKey);
        files.push(resolved);
      }
    } catch {
      // Ignore inaccessible or invalid paths
    }
  }

  return files;
}

module.exports = { extractFilePathsFromArgv };
