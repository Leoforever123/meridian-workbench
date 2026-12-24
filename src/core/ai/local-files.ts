import fs from 'node:fs';

// Only read small regular files. Bound the actual read even if a CLI rewrites the file.
export function readBoundedText(file: string): string {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 1024 * 1024) return '';
      const bytes = Buffer.alloc(stat.size);
      return fs.readSync(fd, bytes) === bytes.length ? bytes.toString('utf8') : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function readSettings(file: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readBoundedText(file));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Missing or partially written settings must not affect CLI readiness.
  }
  return {};
}
