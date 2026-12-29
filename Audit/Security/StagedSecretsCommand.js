const crypto = require('crypto');
const { spawn } = require('child_process');

// @aiep 0090-security-staged-secrets-command-plan#feature/staged-secrets-command
const SECRET_PATTERNS = [
  {
    id: 'hardcoded-secret',
    label: '硬编码密钥/令牌',
    pattern: /\b(api[_-]?key|secret|token|password|passwd|private[_-]?key)\b\s*[:=]\s*['"][^'"\r\n]{16,}['"]/i,
  },
  {
    id: 'authorization-bearer',
    label: 'Authorization Bearer 凭据',
    pattern: /\bauthorization\s*:\s*bearer\s+[A-Za-z0-9._=-]{16,}/i,
  },
  {
    id: 'openai-key',
    label: 'OpenAI API key',
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/i,
  },
  {
    id: 'aws-access-key',
    label: 'AWS access key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    id: 'aws-secret-access-key',
    label: 'AWS secret access key',
    pattern: /\baws_secret_access_key\b\s*[:=]\s*['"][^'"\r\n]{16,}['"]/i,
  },
  {
    id: 'client-secret',
    label: 'client_secret',
    pattern: /\bclient_secret\b\s*[:=]\s*['"][^'"\r\n]{16,}['"]/i,
  },
  {
    id: 'private-key-block',
    label: '明文私钥块',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
];

async function buildStagedSecretsPayload(options = {}) {
  const repoRoot = options.repoRoot;
  const diff = await readStagedDiff(repoRoot);
  if (!diff.ok) {
    return {
      command: 'security staged-secrets',
      ok: false,
      status: 'blocked',
      exitCode: 2,
      category: 'environment_error',
      code: diff.code,
      message: diff.message,
      gitErrorCode: diff.gitErrorCode,
      gitStatus: diff.gitStatus,
      gitSignal: diff.gitSignal,
      summary: { files: 0, addedLines: 0, matches: 0 },
      matches: [],
    };
  }

  const scan = diff.scan;
  return {
    command: 'security staged-secrets',
    ok: scan.matches.length === 0,
    status: scan.matches.length === 0 ? 'passed' : 'failed',
    exitCode: scan.matches.length === 0 ? 0 : 1,
    category: scan.matches.length === 0 ? 'success' : 'findings',
    summary: {
      files: scan.files.size,
      addedLines: scan.addedLines,
      matches: scan.matches.length,
    },
    matches: scan.matches,
    ...(scan.matches.length > 0 ? {
      message: `检测到 staged diff 疑似密钥：${scan.matches.length} 条`,
      code: 'E_STAGED_SECRETS_FOUND',
    } : {}),
  };
}

function readStagedDiff(repoRoot) {
  return new Promise((resolve) => {
    const scan = createDiffScanner();
    const child = spawn('git', ['diff', '--cached', '-U0', '--no-ext-diff', '--', '.'], {
      cwd: repoRoot, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let errorCode = null;
    child.on('error', (error) => { errorCode = error.code || 'UNKNOWN'; });
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    let pending = '';
    child.stdout.on('data', (chunk) => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        let line = pending.slice(0, newline);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        scan.accept(line);
        pending = pending.slice(newline + 1);
      }
    });
    child.stdout.on('end', () => { if (pending) scan.accept(pending); });
    child.stdout.on('error', (error) => { errorCode = error.code || 'UNKNOWN'; child.kill(); });
    child.on('close', (status, signal) => {
      if (errorCode || status !== 0) {
        resolve({
          ok: false, code: 'E_STAGED_DIFF_UNAVAILABLE',
          gitErrorCode: errorCode, gitStatus: status, gitSignal: signal,
          message: `git diff --cached 执行失败：errorCode=${errorCode || 'none'}; status=${status}; signal=${signal || 'none'}`,
        });
      } else resolve({ ok: true, scan: scan.result() });
    });
  });
}

function createDiffScanner() {
  const matches = [];
  const files = new Set();
  let currentFile = '';
  let newLine = 0;
  let addedLines = 0;
  return {
    accept(rawLine) {
      if (rawLine.startsWith('+++ ')) {
        currentFile = normalizeDiffPath(rawLine.slice(4).trim());
        if (currentFile) files.add(currentFile);
        return;
      }
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
      if (hunk) { newLine = Number.parseInt(hunk[1], 10); return; }
      if (!currentFile || rawLine.startsWith('diff --git ') || rawLine.startsWith('--- ')) return;
      if (rawLine.startsWith('+') && !rawLine.startsWith('+++ ')) {
        const content = rawLine.slice(1);
        addedLines += 1;
        const match = matchSecret(content);
        if (match) matches.push({
          file: currentFile, line: newLine, ruleId: match.id, label: match.label,
          fingerprint: fingerprintMatch(currentFile, newLine, match.id, content),
        });
        newLine += 1;
      } else if (!rawLine.startsWith('-') && rawLine && !rawLine.startsWith('\\')) {
        newLine += 1;
      }
    },
    result() { return { files, addedLines, matches }; },
  };
}

function scanStagedDiff(diffText) {
  const scan = createDiffScanner();
  for (const line of String(diffText || '').split(/\r?\n/)) scan.accept(line);
  return scan.result();
}

function matchSecret(content) {
  for (const item of SECRET_PATTERNS) {
    item.pattern.lastIndex = 0;
    if (item.pattern.test(content)) return { id: item.id, label: item.label };
  }
  return null;
}

function normalizeDiffPath(value) {
  if (!value || value === '/dev/null') return '';
  const withoutPrefix = value.replace(/^"?(?:a|b)\//, '').replace(/^"|"$/g, '');
  return withoutPrefix.replace(/\\/g, '/');
}

function fingerprintMatch(file, line, ruleId, content) {
  return `sha256:${crypto
    .createHash('sha256')
    .update(`${file}\n${line}\n${ruleId}\n${content}`, 'utf8')
    .digest('hex')}`;
}

module.exports = {
  buildStagedSecretsPayload,
  scanStagedDiff,
};
