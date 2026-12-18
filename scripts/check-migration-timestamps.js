#!/usr/bin/env node
/**
 * Issue #467 — fail when two Prisma migration folders share a timestamp prefix,
 * or when a folder does not start with a 14-digit YYYYMMDDHHMMSS timestamp.
 *
 * Prisma orders migrations by folder name, so folders with the same prefix
 * are ordered only by the rest of their name, which hides the real order in
 * which they were written.
 *
 * Usage: node scripts/check-migration-timestamps.js [migrationsDir]
 */
const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || path.join(__dirname, '..', 'prisma', 'migrations');
const folders = fs
  .readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const errors = [];
const byPrefix = new Map();

for (const name of folders) {
  const match = name.match(/^(\d{14})_[a-z0-9_]+$/);
  if (!match) {
    errors.push(`"${name}" must be named <YYYYMMDDHHMMSS>_<snake_case_name>`);
    continue;
  }
  const list = byPrefix.get(match[1]) || [];
  list.push(name);
  byPrefix.set(match[1], list);
}

for (const [prefix, names] of byPrefix) {
  if (names.length > 1) {
    errors.push(`timestamp ${prefix} is used by more than one migration: ${names.join(', ')}`);
  }
}

if (errors.length > 0) {
  console.error('Migration folder check failed:');
  for (const error of errors) console.error(`  - ${error}`);
  console.error('Give each migration its own timestamp (see prisma/MIGRATIONS.md).');
  process.exit(1);
}

console.log(`Migration folder check passed (${folders.length} migrations, all timestamps unique).`);
