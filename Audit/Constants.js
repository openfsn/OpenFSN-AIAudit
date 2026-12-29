// @aiep aiep-implementation-plan#feature/pr17-core
const DEFAULT_TEXT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.html',
  '.css',
  '.json',
  '.md',
  '.txt',
  '.bat',
  '.sh',
]);

const DEFAULT_CODE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.html',
  '.css',
  '.json',
]);

const LEVELS = {
  FAILURE: 'failure',
  INFO: 'info',
  WARNING: 'warning',
  PASS: 'pass',
};

module.exports = {
  DEFAULT_CODE_EXTENSIONS,
  DEFAULT_TEXT_EXTENSIONS,
  LEVELS,
};
