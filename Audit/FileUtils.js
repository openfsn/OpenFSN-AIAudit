// @aiep aiep-implementation-plan#feature/pr17-core
const fs = require('fs');
const path = require('path');
const { DEFAULT_CODE_EXTENSIONS, DEFAULT_TEXT_EXTENSIONS } = require('./Constants.js');

function normalizePath(file) {
  return file.split(path.sep).join('/');
}

function splitLines(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * AIEP §7.1: 同时接受 .md 与 .aiep.md 扩展名。
 */
function isMarkdown(file) {
  const f = String(file || '');
  return f.endsWith('.md') || f.endsWith('.aiep.md');
}

function isTextFile(file, textExtensions = DEFAULT_TEXT_EXTENSIONS) {
  return textExtensions.has(path.extname(file).toLowerCase());
}

function isCodeFile(file, codeExtensions = DEFAULT_CODE_EXTENSIONS) {
  return codeExtensions.has(path.extname(file).toLowerCase());
}

function safeReadFile(file, maxBytes = 1024 * 1024) {
  const stats = fs.statSync(file);
  if (stats.size > maxBytes) {
    return '';
  }
  return fs.readFileSync(file, 'utf8');
}

function fileExists(root, file) {
  return fs.existsSync(path.join(root, file));
}

function formatBytes(bytes) {
  const megabytes = bytes / 1024 / 1024;
  return `${megabytes.toFixed(2)} MB`;
}

function getTopLevelDirs(files) {
  return [...new Set(files.map((file) => file.split('/')[0]).filter(Boolean))].sort();
}

function isInAnyDir(file, dirs) {
  return dirs.some((dir) => file.startsWith(dir));
}

function isAddedFile(file) {
  return file.status.startsWith('A') || file.status === '??';
}

module.exports = {
  fileExists,
  formatBytes,
  getTopLevelDirs,
  isAddedFile,
  isCodeFile,
  isInAnyDir,
  isMarkdown,
  isTextFile,
  normalizePath,
  safeReadFile,
  splitLines,
};
