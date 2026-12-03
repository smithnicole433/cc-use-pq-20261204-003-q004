#!/usr/bin/env node
import { constants, readSync, closeSync, openSync, fstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { measure } from '../distribution/measure.mjs';
import { parseJson, Rejected, requireThat } from '../domain/values.mjs';
import { inspectArchive, jsonLimit } from '../records/archive.mjs';
import { Register } from '../records/register.mjs';
import { readState } from '../views/status.mjs';

const limit = jsonLimit;

function readInput(path) {
  if (!path) throw new Rejected('input_required', '请提供 JSON 路径或 -');
  const fd = path === '-' ? 0 : openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (fd !== 0) requireThat(fstatSync(fd).isFile(), 'input_file', '输入须为普通文件');
    const chunks = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.alloc(Math.min(32 * 1024, limit + 1 - total));
      const size = readSync(fd, chunk, 0, chunk.length, null);
      if (size === 0) break;
      chunks.push(chunk.subarray(0, size));
      total += size;
    }
    return parseJson(Buffer.concat(chunks, total), path, limit);
  } finally {
    if (fd !== 0) closeSync(fd);
  }
}

const help = `lesson-receipts measure FOLDER
lesson-receipts DB init REQUEST AT ROSTER.json
lesson-receipts DB submit REQUEST AT SIGNED.json
lesson-receipts DB query VIEW AT QUERY.json
lesson-receipts DB as-known POSITION VIEW AT QUERY.json
lesson-receipts DB audit
lesson-receipts DB rebuild
lesson-receipts DB journal AFTER LIMIT
lesson-receipts DB export POSITION
lesson-receipts DB restore ARCHIVE.json CHECKPOINT.json
lesson-receipts verify-archive ARCHIVE.json CHECKPOINT.json`;

function count(args, expected) {
  requireThat(args.length === expected, 'arguments', '命令参数数量不正确，可用 --help');
}

function number(token) {
  requireThat(/^\d{1,16}$/.test(token ?? ''), 'arguments', '需要非负整数');
  return Number(token);
}

function dispatch(register, command, args) {
  switch (command) {
    case 'init':
    case 'submit': {
      count(args, 3);
      const [request, at, file] = args;
      const material = readInput(file);
      requireThat(command === 'init' || material?.kind !== 'initialize',
        'implicit_init', '请用 init 登记初始授权名册');
      return register.operation(request, at, command === 'init' ? { kind: 'initialize', roster: material } : material);
    }
    case 'query': {
      count(args, 3);
      const [view, at, file] = args;
      const query = readInput(file);
      return register.transaction('read', () => readState(register.state(), view, query, at));
    }
    case 'as-known': {
      count(args, 4);
      const [position, view, at, file] = args;
      const historical = register.history(number(position));
      return { through: historical.position, head: historical.head,
        result: readState(historical.state, view, readInput(file), at) };
    }
    case 'audit':
    case 'rebuild':
      count(args, 0);
      return register.audit(command === 'rebuild');
    case 'export':
      count(args, 1);
      return register.exportArchive(number(args[0]));
    case 'restore':
      count(args, 2);
      return register.restoreArchive(readInput(args[0]), readInput(args[1]));
    case 'journal':
      count(args, 2);
      return register.journalPage(number(args[0]), number(args[1]));
    default:
      throw new Rejected('arguments', '未知命令，可用 --help');
  }
}

function main([first, second, ...args]) {
  if (first === '--help' || first === undefined) {
    console.log(help);
    return;
  }
  let result;
  if (first === 'measure') {
    count([second, ...args].filter((value) => value !== undefined), 1);
    result = { files: measure(second) };
  } else if (first === 'verify-archive') {
    count([second, ...args], 2);
    result = inspectArchive(readInput(second), readInput(args[0]));
  } else {
    requireThat(second, 'arguments', '数据库后须提供命令');
    const register = new Register(resolve(first));
    try {
      result = dispatch(register, second, args);
    } finally {
      register.close();
    }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  if (second === 'audit' && result.projection === 'different') process.exitCode = 2;
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(JSON.stringify({ code: error.code ?? 'operation_failed', message: error.message }) + '\n');
  process.exitCode = 1;
}
