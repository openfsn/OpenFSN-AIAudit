// @aiep executable-field-checklist-plan#feature/checklist-progress-rule
'use strict';

const CODE_EXTENSIONS = [
  '.c',
  '.cc',
  '.cpp',
  '.cjs',
  '.h',
  '.js',
  '.mjs',
  '.mts',
  '.py',
  '.sh',
  '.ts',
  '.tsx',
];

const TEXT_EXTENSIONS = [
  ...CODE_EXTENSIONS,
  '.css',
  '.html',
  '.json',
  '.md',
  '.ps1',
  '.txt',
  '.yaml',
  '.yml',
];

module.exports = { CODE_EXTENSIONS, TEXT_EXTENSIONS };
