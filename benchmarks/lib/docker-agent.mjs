import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Prepend standard Cargo / Rust / Go toolchain directories to container non-interactive shell commands
 * so Rust (`cargo`) and Go (`go`) binaries are always resolved cleanly.
 */
export function wrapDockerCommand(command) {
  return (
    'export PATH="/usr/local/cargo/bin:/root/.cargo/bin:/usr/local/go/bin:/go/bin:/usr/local/bin:$PATH"; ' +
    'if [ -f /usr/local/cargo/env ]; then . /usr/local/cargo/env; fi; ' +
    'if [ -f /root/.cargo/env ]; then . /root/.cargo/env; fi\n' +
    String(command ?? '')
  );
}

export function execDockerSync(args, { timeoutMs = 120000, allowFail = false } = {}) {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    if (allowFail) {
      return (err.stdout?.toString?.() ?? '') + '\n' + (err.stderr?.toString?.() ?? '') + `\n[EXIT ${err.status ?? 1}]`;
    }
    throw err;
  }
}

export function dockerImageExists(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function dockerExecAsync(container, command, { timeoutMs = 60000, workdir = null, maxChars = 160000 } = {}) {
  return new Promise((resolve) => {
    const args = ['exec'];
    if (workdir) args.push('-w', workdir);
    args.push(container, 'sh', '-lc', wrapDockerCommand(command));

    const child = spawn('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let totalLen = 0;
    let timedOut = false;

    const pushChunk = (buf) => {
      const s = buf.toString('utf8');
      if (totalLen < maxChars * 2) {
        chunks.push(s);
        totalLen += s.length;
      }
    };
    child.stdout.on('data', pushChunk);
    child.stderr.on('data', pushChunk);

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      let out = chunks.join('');
      if (out.length > maxChars) {
        const half = Math.floor(maxChars / 2) - 100;
        out = `${out.slice(0, half)}\n\n... [TRUNCATED ${out.length - maxChars} CHARS BY HOST CAP] ...\n\n${out.slice(-half)}`;
      }
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), timedOut, output: out });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, timedOut: false, output: `docker exec spawn error: ${err.message}` });
    });
  });
}

export function startContainer({ image, name, workdir = null, entrypointOverride = true }) {
  const args = ['run', '-d', '--name', name];
  if (workdir) args.push('-w', workdir);
  if (entrypointOverride) args.push('--entrypoint', 'sh');
  args.push(image, '-c', 'while true; do sleep 60; done');
  execDockerSync(args, { timeoutMs: 60000 });
  return name;
}

export function stopContainer(name) {
  try {
    execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 30000, windowsHide: true });
  } catch {}
}

export function copyFileToContainer(container, hostPath, containerPath) {
  execDockerSync(['cp', hostPath, `${container}:${containerPath}`], { timeoutMs: 60000 });
}

export function writeTextIntoContainer(container, contentLf, containerPath, scratchDir = os.tmpdir()) {
  const tmpName = `dcp_${randomUUID().slice(0, 8)}.tmp`;
  fs.mkdirSync(scratchDir, { recursive: true });
  const tmpHost = path.join(scratchDir, tmpName);
  fs.writeFileSync(tmpHost, String(contentLf).replace(/\r\n/g, '\n'), 'utf8');
  try {
    copyFileToContainer(container, tmpHost, containerPath);
  } finally {
    try { fs.unlinkSync(tmpHost); } catch {}
  }
}

export function sanitizeContainerName(raw) {
  return String(raw).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').slice(0, 58);
}

/**
 * Parse a unified diff into tracked modified files vs newly added (`--- /dev/null`) files,
 * reset tracked files to `baseCommit`, remove agent-created conflicting new test files,
 * and apply the hidden evaluation `test_patch` cleanly.
 */
export async function prepareAndApplyTestPatch({
  containerName,
  workdir,
  baseCommit = 'HEAD',
  testPatch = '',
  patchDest = '/tmp/eval_test.patch',
  scratchDir = os.tmpdir(),
}) {
  const trackedTestFiles = [];
  const newTestFiles = [];
  let prevLine = '';
  for (const line of String(testPatch ?? '').split(/\r?\n/)) {
    const m = line.match(/^\+\+\+ b\/(.+)$/);
    if (m) {
      if (prevLine.startsWith('--- /dev/null')) newTestFiles.push(m[1]);
      else trackedTestFiles.push(m[1]);
    }
    prevLine = line;
  }
  const quote = (f) => `'${f.replace(/'/g, "'\\''")}'`;
  if (newTestFiles.length > 0) {
    await dockerExecAsync(containerName, `rm -f ${newTestFiles.map(quote).join(' ')} 2>/dev/null || true`, { timeoutMs: 20000, workdir });
  }
  if (trackedTestFiles.length > 0) {
    const q = trackedTestFiles.map(quote).join(' ');
    await dockerExecAsync(containerName, `git checkout ${baseCommit} -- ${q} 2>/dev/null || git checkout -- ${q} 2>/dev/null || true`, { timeoutMs: 20000, workdir });
  }
  writeTextIntoContainer(containerName, testPatch ?? '', patchDest, scratchDir);
  const applyRes = await dockerExecAsync(containerName, `git apply --whitespace=nowarn ${patchDest}`, { timeoutMs: 30000, workdir });
  return { applyRes, trackedTestFiles, newTestFiles, allTestFiles: [...trackedTestFiles, ...newTestFiles] };
}

/**
 * Extract pytest subtest pass/total counts for continuous partial credit on hard tasks.
 */
export function parsePytestPartialCredit(output) {
  const txt = String(output ?? '');
  const passed = Number(/(\d+)\s+passed\b/i.exec(txt)?.[1] ?? 0);
  const failed = Number(/(\d+)\s+failed\b/i.exec(txt)?.[1] ?? 0);
  const errors = Number(/(\d+)\s+error(?:s)?\b/i.exec(txt)?.[1] ?? 0);
  const total = passed + failed + errors;
  if (total <= 0) return null;
  return { passed, total, pct: Math.round((passed / total) * 10000) / 100 };
}

function inferReadPathFromCmd(cmd) {
  const s = String(cmd ?? '').trim();
  const m = s.match(/^(?:cat|nl\s+-ba|head(?:\s+-n\s*\d+)?|tail(?:\s+-n\s*\d+)?|sed\s+-n\s+['"]?\d+,\d+p['"]?)\s+(?:--\s+)?['"]?([^\s|;&><'"]+)['"]?(?:\s*\|.*)?$/);
  return m ? m[1] : null;
}

export function buildDockerWorkspaceTools({ container, workdir, deadlineMs }) {
  const readPathsSeen = new Map();
  let repeatedFileReads = 0;
  let bashCalls = 0;
  let readCalls = 0;

  const notePathRead = (p) => {
    if (!p) return;
    const prev = readPathsSeen.get(p) ?? 0;
    if (prev >= 1) repeatedFileReads += 1;
    readPathsSeen.set(p, prev + 1);
  };

  const tools = [
    {
      name: 'bash',
      description: 'Execute a shell command inside the isolated Linux Docker container workspace.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
        },
        required: ['command'],
      },
      async execute(args) {
        if (Date.now() > deadlineMs) return { text: 'Container episode deadline reached.', isError: true };
        bashCalls += 1;
        const cmd = String(args?.command ?? '');
        const inferred = inferReadPathFromCmd(cmd);
        if (inferred) notePathRead(inferred);
        const res = await dockerExecAsync(container, cmd, { timeoutMs: 120000, workdir, maxChars: 60000 });
        return { text: `[exit=${res.exitCode}${res.timedOut ? ' TIMED_OUT' : ''}]\n${res.output}`, isError: res.exitCode !== 0 };
      },
    },
    {
      name: 'read_file',
      description: 'Read a text file in the container with optional 1-based line range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to workspace or absolute inside container.' },
          start_line: { type: 'integer', description: 'Optional 1-based start line.' },
          end_line: { type: 'integer', description: 'Optional 1-based end line.' },
        },
        required: ['path'],
      },
      async execute(args) {
        if (Date.now() > deadlineMs) return { text: 'Container episode deadline reached.', isError: true };
        readCalls += 1;
        const p = String(args?.path ?? '');
        notePathRead(p);
        const s = Number.isInteger(args?.start_line) ? Math.max(1, args.start_line) : 1;
        const e = Number.isInteger(args?.end_line) ? Math.max(s, args.end_line) : s + 399;
        const escaped = `'${p.replace(/'/g, "'\\''")}'`;
        const res = await dockerExecAsync(
          container,
          `if [ ! -e ${escaped} ]; then echo "ENOENT: ${p}"; exit 2; fi; nl -ba ${escaped} | sed -n '${s},${e}p'`,
          { timeoutMs: 30000, workdir, maxChars: 60000 },
        );
        return { text: res.output || '(empty)', isError: res.exitCode !== 0 };
      },
    },
  ];

  return {
    tools,
    getStats() {
      return { bashCalls, readCalls, repeatedFileReads, uniqueFilesRead: readPathsSeen.size };
    },
  };
}
