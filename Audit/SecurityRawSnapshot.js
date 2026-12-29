// @aiep dangerous-shell-raw-snapshot-approval-plan#feature/raw-shell-approval — 职责：将危险 shell 扫描新增行绑定到原始快照，并核验批准判定前后的来源稳定性。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { git } = require('./GitUtils.js');
const { normalizePath } = require('./FileUtils.js');
const { hasOnlyDataChildProcessNames, hasOnlyFixedShellFalseChildProcessCalls } = require('./Rules/ChildProcessCallSafety.js');

const MAX_RAW_SNAPSHOT_BYTES = 64 * 1024 * 1024;

function failedSnapshot(source, relativePath, reason) {
  return { ok: false, source, path: relativePath, reason, rawSha256: null, text: '' };
}

function normalizeRelativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.startsWith('/')
    || value.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return value;
}

function statIdentity(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    nlink: stat.nlink,
  };
}

function directoryIdentity(stat) {
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode };
}

function sameIdentity(left, right) {
  return Boolean(left && right) && Object.keys(left).every((key) => {
    if (key === 'dev' && (left[key] === 0 || right[key] === 0)) return true;
    return left[key] === right[key];
  });
}

function inspectWorktreePath(root, relativePath) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root) return null;
  let current = root;
  const chain = [];
  const rootStat = fs.lstatSync(current);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(current) !== current) return null;
  chain.push(directoryIdentity(rootStat));
  const parts = relativePath.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    const leaf = index === parts.length - 1;
    if (stat.isSymbolicLink() || fs.realpathSync(current) !== current
      || (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return null;
    chain.push(leaf ? statIdentity(stat) : directoryIdentity(stat));
  }
  return { absolutePath: current, chain };
}

function sameChain(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length
    && left.every((identity, index) => sameIdentity(identity, right[index]));
}

function readDescriptor(fd, maxBytes) {
  const chunks = [];
  let offset = 0;
  while (offset <= maxBytes) {
    const capacity = Math.min(64 * 1024, maxBytes + 1 - offset);
    if (capacity <= 0) break;
    const chunk = Buffer.allocUnsafe(capacity);
    const count = fs.readSync(fd, chunk, 0, capacity, offset);
    if (count === 0) break;
    chunks.push(chunk.subarray(0, count));
    offset += count;
  }
  if (offset > maxBytes) return null;
  return Buffer.concat(chunks, offset);
}

function captureWorktree(root, relativePath, maxBytes) {
  let fd;
  try {
    const beforePath = inspectWorktreePath(root, relativePath);
    if (!beforePath) return failedSnapshot('worktree', relativePath, 'path-not-regular');
    const beforeStat = fs.fstatSync(fd = fs.openSync(beforePath.absolutePath, 'r'));
    const beforeIdentity = statIdentity(beforeStat);
    if (!beforeStat.isFile() || beforeStat.nlink !== 1 || beforeStat.size > maxBytes
      || !sameIdentity(beforeIdentity, beforePath.chain.at(-1))) {
      return failedSnapshot('worktree', relativePath, 'open-identity-or-size');
    }
    const first = readDescriptor(fd, maxBytes);
    if (!first) return failedSnapshot('worktree', relativePath, 'size-limit');
    const second = readDescriptor(fd, maxBytes);
    if (!second || !first.equals(second)) return failedSnapshot('worktree', relativePath, 'unstable-read');
    const afterIdentity = statIdentity(fs.fstatSync(fd));
    const afterPath = inspectWorktreePath(root, relativePath);
    if (!sameIdentity(beforeIdentity, afterIdentity) || !afterPath
      || !sameChain(beforePath.chain, afterPath.chain)) {
      return failedSnapshot('worktree', relativePath, 'path-drift');
    }
    return {
      ok: true,
      source: 'worktree',
      path: relativePath,
      rawSha256: crypto.createHash('sha256').update(first).digest('hex'),
      text: first.toString('utf8'),
      capturedBytes: first,
      size: first.length,
      maxBytes,
      identity: beforeIdentity,
      chain: beforePath.chain,
    };
  } catch {
    return failedSnapshot('worktree', relativePath, 'read-failed');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 闭合路径不改变快照判定 */ }
    }
  }
}

function readIndexEntry(root, relativePath, maxBytes) {
  const output = git(root, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', relativePath], { encoding: 'buffer' });
  const text = output.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(output)) return null;
  const rows = text.split('\0').filter(Boolean);
  if (rows.length !== 1) return null;
  const match = rows[0].match(/^(100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t([\s\S]*)$/u);
  if (!match || match[3] !== relativePath) return null;
  const size = Number(git(root, ['cat-file', '-s', match[2]]).trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) return null;
  const bytes = git(root, ['cat-file', 'blob', match[2]], { encoding: 'buffer' });
  if (bytes.length !== size) return null;
  return { mode: match[1], oid: match[2], bytes };
}

function captureIndex(root, relativePath, maxBytes) {
  try {
    const entry = readIndexEntry(root, relativePath, maxBytes);
    if (!entry) return failedSnapshot('index', relativePath, 'index-entry-unavailable');
    return {
      ok: true,
      source: 'index',
      path: relativePath,
      rawSha256: crypto.createHash('sha256').update(entry.bytes).digest('hex'),
      text: entry.bytes.toString('utf8'),
      capturedBytes: entry.bytes,
      size: entry.bytes.length,
      maxBytes,
      mode: entry.mode,
      oid: entry.oid,
    };
  } catch {
    return failedSnapshot('index', relativePath, 'read-failed');
  }
}

function capturedLines(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (bytes.length === 0) return [];
  const text = bytes.toString('utf8');
  const lines = text.split(/\r?\n/u);
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

function extractAddedLinesFromSnapshot(bytes, diff) {
  if (typeof diff !== 'string') return { ok: false, reason: 'diff-unavailable', text: '' };
  if (diff === '') return { ok: true, text: '' };
  const lines = capturedLines(bytes);
  if (!lines) return { ok: false, reason: 'snapshot-unavailable', text: '' };
  const added = [];
  let hunk = null;
  let sawHunk = false;
  const closeHunk = () => {
    if (!hunk) return true;
    const valid = hunk.oldSeen === hunk.oldCount && hunk.newSeen === hunk.newCount;
    hunk = null;
    return valid;
  };

  for (const line of diff.split(/\r?\n/u)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$/u.exec(line);
    if (header) {
      if (!closeHunk()) return { ok: false, reason: 'diff-hunk-count', text: '' };
      const oldStart = Number(header[1]);
      const oldCount = header[2] === undefined ? 1 : Number(header[2]);
      const newStart = Number(header[3]);
      const newCount = header[4] === undefined ? 1 : Number(header[4]);
      if (![oldStart, oldCount, newStart, newCount].every(Number.isSafeInteger)) {
        return { ok: false, reason: 'diff-hunk-range', text: '' };
      }
      hunk = { oldCount, newCount, oldSeen: 0, newSeen: 0, newLine: newStart };
      sawHunk = true;
      continue;
    }
    if (!hunk) continue;
    if (line === '' && hunk.oldSeen === hunk.oldCount && hunk.newSeen === hunk.newCount) {
      closeHunk();
      continue;
    }
    if (line === '\\ No newline at end of file') continue;
    if (line.startsWith('+')) {
      if (hunk.newSeen >= hunk.newCount) return { ok: false, reason: 'diff-hunk-count', text: '' };
      const value = line.slice(1);
      const captured = lines[hunk.newLine - 1];
      if (typeof captured !== 'string' || captured !== value) {
        return { ok: false, reason: 'diff-snapshot-mismatch', text: '' };
      }
      added.push(captured);
      hunk.newSeen += 1;
      hunk.newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      if (hunk.oldSeen >= hunk.oldCount) return { ok: false, reason: 'diff-hunk-count', text: '' };
      hunk.oldSeen += 1;
      continue;
    }
    if (line.startsWith(' ')) {
      if (hunk.oldSeen >= hunk.oldCount || hunk.newSeen >= hunk.newCount) {
        return { ok: false, reason: 'diff-hunk-count', text: '' };
      }
      hunk.oldSeen += 1;
      hunk.newSeen += 1;
      hunk.newLine += 1;
      continue;
    }
    return { ok: false, reason: 'diff-hunk-line', text: '' };
  }
  if (!closeHunk()) return { ok: false, reason: 'diff-hunk-count', text: '' };
  if (sawHunk) return { ok: true, text: added.join('\n') };
  const headers = new Set(['old mode ', 'new mode ', 'new file mode ', 'deleted file mode ', 'similarity index ',
    'rename from ', 'rename to ', 'copy from ', 'copy to ', 'index ', '--- ', '+++ ', 'diff --git ']);
  const metadataOnly = diff.split(/\r?\n/u).filter(Boolean)
    .every((line) => [...headers].some((prefix) => line.startsWith(prefix)));
  return metadataOnly
    ? { ok: true, text: '' }
    : { ok: false, reason: 'diff-without-hunks', text: '' };
}

function createSecurityRawSnapshotManager({ root, maxBytes }) {
  const normalizedRoot = path.resolve(root);
  const configuredMax = Number(maxBytes);
  const effectiveMax = Number.isSafeInteger(configuredMax) && configuredMax >= 0
    ? Math.min(configuredMax, MAX_RAW_SNAPSHOT_BYTES)
    : 0;
  const snapshots = new Map();
  const ownedSnapshots = new WeakSet();
  let capturedBuffers = new WeakMap();

  function capture(relativePath, source = 'worktree', requestedMax = effectiveMax) {
    const normalizedPath = normalizeRelativePath(relativePath);
    if (!normalizedPath || !['worktree', 'index'].includes(source)) {
      return failedSnapshot(source, String(relativePath || ''), 'invalid-request');
    }
    const key = `${source}\0${normalizedPath}`;
    if (snapshots.has(key)) {
      const snapshot = snapshots.get(key);
      return snapshot.ok && snapshot.size > Math.min(requestedMax, effectiveMax)
        ? failedSnapshot(source, normalizedPath, 'size-limit') : snapshot;
    }
    const max = Number.isSafeInteger(requestedMax) && requestedMax >= 0
      ? Math.min(requestedMax, effectiveMax)
      : 0;
    const captured = source === 'index'
      ? captureIndex(normalizedRoot, normalizedPath, max)
      : captureWorktree(normalizedRoot, normalizedPath, max);
    const bytes = captured.capturedBytes;
    const snapshot = { ...captured };
    delete snapshot.capturedBytes;
    if (snapshot.ok && Buffer.isBuffer(bytes)) capturedBuffers.set(snapshot, bytes);
    snapshots.set(key, snapshot);
    ownedSnapshots.add(snapshot);
    return snapshot;
  }

  function extractAddedLines(snapshot, diff) {
    if (!snapshot || !snapshot.ok || !ownedSnapshots.has(snapshot)) {
      return { ok: false, reason: 'snapshot-unavailable', text: '' };
    }
    return extractAddedLinesFromSnapshot(capturedBuffers.get(snapshot), diff);
  }

  function isStable(snapshot) {
    if (!snapshot || !snapshot.ok || !ownedSnapshots.has(snapshot)) return false;
    if (snapshot.source === 'index') {
      const current = captureIndex(normalizedRoot, snapshot.path, snapshot.maxBytes);
      return current.ok && current.mode === snapshot.mode && current.oid === snapshot.oid
        && current.rawSha256 === snapshot.rawSha256;
    }
    const current = captureWorktree(normalizedRoot, snapshot.path, snapshot.maxBytes);
    return current.ok && sameIdentity(current.identity, snapshot.identity)
      && sameChain(current.chain, snapshot.chain) && current.rawSha256 === snapshot.rawSha256;
  }

  function areStable(values) {
    const unique = [...new Set(Array.isArray(values) ? values : [])];
    return unique.every(isStable);
  }

  return {
    capture,
    extractAddedLines,
    isStable,
    areStable,
    clear: () => {
      snapshots.clear();
      capturedBuffers = new WeakMap();
    },
  };
}

function evaluateDangerousShellSnapshot({ context, file, item, content, decide }) {
  const manager = createSecurityRawSnapshotManager({ root: context.root, maxBytes: context.config.maxReadableBytes });
  try {
    const sourceScan = typeof context.getSecurityChangedSources === 'function'
      ? context.getSecurityChangedSources(file, manager)
      : { content, sources: [], snapshots: [], available: false };
    const matchingSources = sourceScan.sources.filter((candidate) => item.pattern.test(candidate.text));
    if (matchingSources.length === 0) {
      if (!item.pattern.test(content)) return { matched: false };
      decide({ rawSnapshotReady: false });
      return { matched: true, allowed: false };
    }

    const helperSnapshots = [];
    const staticallySafe = new Set();
    for (const candidate of matchingSources) {
      const snapshot = candidate.snapshot;
      if (!snapshot?.ok) continue;
      const sourcePath = path.join(context.root, file.path);
      const candidateContext = {
        root: context.root,
        sourcePath,
        readSource: (candidatePath, maxBytes) => {
          const relative = normalizePath(path.relative(context.root, candidatePath));
          const invalid = !relative || relative === '..' || relative.startsWith(`..${path.sep}`)
            || path.isAbsolute(relative);
          const helper = manager.capture(invalid ? '' : relative, snapshot.source,
            Math.min(maxBytes, context.config.maxReadableBytes));
          helperSnapshots.push(helper);
          return helper.ok ? helper.text : null;
        },
      };
      const isSafe = hasOnlyDataChildProcessNames(candidate.text, item.pattern, snapshot.text, sourcePath)
        || hasOnlyFixedShellFalseChildProcessCalls(candidate.text, item.pattern, snapshot.text, candidateContext);
      if (isSafe && manager.areStable([snapshot, ...helperSnapshots])) staticallySafe.add(candidate);
    }

    const allSnapshots = [...sourceScan.snapshots, ...helperSnapshots];
    const snapshotsStable = sourceScan.available && manager.areStable(allSnapshots);
    const unsafeSources = matchingSources.filter((candidate) => !staticallySafe.has(candidate));
    if (unsafeSources.length === 0) {
      return { matched: true, safe: snapshotsStable && manager.areStable(allSnapshots) };
    }

    const rawHashes = matchingSources.map((candidate) => candidate.snapshot?.rawSha256 || null);
    const sameRawSnapshot = rawHashes.length > 0 && rawHashes.every((value) => value && value === rawHashes[0]);
    const worktreeMatches = sourceScan.worktreeSnapshot?.ok === true
      && sourceScan.worktreeSnapshot.rawSha256 === rawHashes[0];
    const rawSnapshotReady = snapshotsStable && sameRawSnapshot && worktreeMatches;
    const decision = decide({
      rawSha256: rawSnapshotReady ? rawHashes[0] : undefined,
      rawSnapshotReady,
    });
    const allowed = typeof decision === 'object' && decision !== null ? decision.allowed === true : decision === true;
    const stableAfterDecision = manager.areStable(allSnapshots);
    if (!stableAfterDecision && allowed && typeof decision === 'object' && decision.trace) {
      decision.allowed = false;
      decision.trace.decision = 'deny';
      for (const entry of decision.trace.entries || []) {
        if (entry.decision === 'allow' || entry.decision === 'allow-candidate') {
          entry.decision = 'deny';
          entry.reason = 'snapshot-drift-after-match';
        }
      }
    }
    return { matched: true, allowed: allowed && stableAfterDecision, decision };
  } finally {
    manager.clear();
  }
}

module.exports = { createSecurityRawSnapshotManager, evaluateDangerousShellSnapshot };
