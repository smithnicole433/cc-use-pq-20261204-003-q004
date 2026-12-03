import { createHash } from 'node:crypto';
import { constants, lstatSync, openSync, closeSync, fstatSync, readSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileName, inventory } from '../domain/protocol.mjs';
import { compare, requireThat } from '../domain/values.mjs';

const perFile = 16 * 1024 * 1024;
const perBundle = 64 * 1024 * 1024;

function fileDigest(path, previous, total) {
  requireThat(previous.size > 0 && previous.size <= perFile && total + previous.size <= perBundle,
    'file_size', '文件大小超出课件限制');
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    requireThat(opened.isFile() && opened.ino === previous.ino && opened.dev === previous.dev &&
      opened.size === previous.size && opened.mtimeMs === previous.mtimeMs,
    'file_changed', '课件在读取前已变化');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(32 * 1024);
    let bytes = 0;
    for (let read; (read = readSync(descriptor, buffer, 0, buffer.length, null)) > 0;) {
      bytes += read;
      requireThat(bytes <= opened.size, 'file_changed', '课件在读取时已增长');
      hash.update(buffer.subarray(0, read));
    }
    const finish = fstatSync(descriptor);
    requireThat(bytes === opened.size && finish.size === opened.size &&
      finish.mtimeMs === opened.mtimeMs && finish.ctimeMs === opened.ctimeMs,
    'file_changed', '课件在读取时已变化');
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    closeSync(descriptor);
  }
}

export function measure(folder) {
  const root = resolve(folder);
  const directory = lstatSync(root);
  requireThat(directory.isDirectory() && !directory.isSymbolicLink(), 'bad_root', '请选择已整理的课件目录');
  const files = [];
  let total = 0;
  let visited = 0;
  function visit(current, prefix, depth) {
    requireThat(depth <= 12, 'deep_bundle', '课件目录最大深度为 12');
    const children = readdirSync(current).sort(compare);
    for (const child of children) {
      const relative = fileName(prefix + child, '课件路径');
      const path = join(current, child);
      const entry = lstatSync(path);
      visited += 1;
      requireThat(visited <= 1000, 'large_tree', '目录项超过上限');
      if (entry.isDirectory()) {
        visit(path, relative + '/', depth + 1);
      } else {
        requireThat(entry.isFile() && !entry.isSymbolicLink(), 'non_regular_file',
          '课件目录仅可包含普通文件和真实目录');
        requireThat(files.length < 200, 'file_count', '课件超过 200 个文件');
        const measured = fileDigest(path, entry, total);
        total += measured.bytes;
        files.push({ path: relative, ...measured });
      }
    }
  }
  visit(root, '', 0);
  return inventory(files, 0);
}
