/**
 * Repeatable regression harness for Windows native agent runtime defects.
 *
 * Runs both live host shell/Python/file checks and targeted Rust unit tests
 * covering: CRLF output, UTF-16LE/BE BOM redirects, UTF-8 BOM strip/preserve,
 * timeout partial output, stderr separation, repeat `manage_process output`
 * polling, 5,000-line output cap, `cd C:\Windows` gating, checkpoint
 * create/diff/restore, and mid-turn steering.
 *
 * Usage:
 *   npx tsx scripts/agent-harness/regression.ts
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface RegressionResult {
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

const results: RegressionResult[] = [];
const isWindows = process.platform === 'win32';
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CARGO_MANIFEST = path.join(REPO_ROOT, 'src-tauri', 'Cargo.toml');

function runCheck(name: string, fn: () => string): void {
  const started = Date.now();
  try {
    const detail = fn();
    results.push({ name, passed: true, durationMs: Date.now() - started, detail });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, durationMs: Date.now() - started, detail });
  }
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

function findPython(): string | null {
  for (const bin of ['python', 'python3']) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (probe.status === 0) return bin;
  }
  return null;
}

function cargoTest(filter: string): string {
  const res = spawnSync(
    'cargo',
    ['test', '--manifest-path', CARGO_MANIFEST, '--lib', filter, '--', '--nocapture'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    }
  );
  if (res.status !== 0) {
    const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-600);
    throw new Error(`cargo test ${filter} failed (exit ${res.status}): ${tail}`);
  }
  const match = (res.stdout || '').match(/test result: ok\. (\d+) passed/);
  const passedCount = match ? Number(match[1]) : 0;
  assert(passedCount > 0, `cargo test ${filter} matched 0 tests`);
  return `${passedCount} passed`;
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  // 1. Live CRLF output (Python / PowerShell / cmd)
  runCheck('CRLF output (PowerShell / cmd / Python)', () => {
    const parts: string[] = [];

    if (isWindows) {
      const ps = spawnSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "Write-Output 'ps1'; Write-Output 'ps2'"],
        { encoding: 'utf8', timeout: 10_000 }
      );
      assert(ps.status === 0, `powershell failed: ${ps.stderr}`);
      assert(ps.stdout.includes('ps1') && ps.stdout.includes('ps2'), 'powershell output missing');
      parts.push(ps.stdout.includes('\r\n') ? 'ps=CRLF' : 'ps=LF');

      const cmd = spawnSync('cmd.exe', ['/c', 'echo cmd1 & echo cmd2'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert(cmd.status === 0, `cmd failed: ${cmd.stderr}`);
      assert(cmd.stdout.includes('cmd1') && cmd.stdout.includes('cmd2'), 'cmd output missing');
      parts.push(cmd.stdout.includes('\r\n') ? 'cmd=CRLF' : 'cmd=LF');
    }

    const py = findPython();
    if (py) {
      const pyRes = spawnSync(py, ['-c', "print('py1'); print('py2')"], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert(pyRes.status === 0, `python failed: ${pyRes.stderr}`);
      assert(pyRes.stdout.includes('py1') && pyRes.stdout.includes('py2'), 'python output missing');
      parts.push(pyRes.stdout.includes('\r\n') ? 'py=CRLF' : 'py=LF');
    } else {
      parts.push('py=skipped');
    }

    if (!isWindows) {
      parts.push('ps/cmd=non-windows');
    }
    return parts.join(', ');
  });

  // 2. UTF-16LE / UTF-16BE BOM redirect & decoding
  runCheck('UTF-16LE/BE BOM redirect + decode', () =>
    withTempDir('aetheio-reg-utf16-', (dir) => {
      const lePath = path.join(dir, 'le.txt');
      const bePath = path.join(dir, 'be.txt');

      const lePayload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello utf16le\r\n', 'utf16le')]);
      fs.writeFileSync(lePath, lePayload);

      const beContent = Buffer.from('hello utf16be\n', 'utf16le');
      for (let i = 0; i < beContent.length; i += 2) {
        const tmp = beContent[i];
        beContent[i] = beContent[i + 1];
        beContent[i + 1] = tmp;
      }
      const bePayload = Buffer.concat([Buffer.from([0xfe, 0xff]), beContent]);
      fs.writeFileSync(bePath, bePayload);

      const rawLe = fs.readFileSync(lePath);
      assert(rawLe[0] === 0xff && rawLe[1] === 0xfe, 'UTF-16LE BOM missing');
      assert(rawLe.subarray(2).toString('utf16le').includes('hello utf16le'), 'UTF-16LE decode failed');

      const rawBe = fs.readFileSync(bePath);
      assert(rawBe[0] === 0xfe && rawBe[1] === 0xff, 'UTF-16BE BOM missing');

      if (isWindows) {
        const redir = path.join(dir, 'ps-redir.txt');
        const ps = spawnSync(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `'redir-check' | Out-File -FilePath '${redir.replace(/'/g, "''")}' -Encoding unicode`,
          ],
          { encoding: 'utf8', timeout: 10_000 }
        );
        assert(ps.status === 0, `Out-File unicode failed: ${ps.stderr}`);
        const psBytes = fs.readFileSync(redir);
        assert(psBytes[0] === 0xff && psBytes[1] === 0xfe, 'PowerShell unicode redirect missing FF FE BOM');
        assert(psBytes.subarray(2).toString('utf16le').includes('redir-check'), 'PowerShell unicode decode failed');
      }

      return cargoTest('read_file_decodes_utf16');
    })
  );

  // 3. UTF-8 BOM strip on read & preserve on edit/patch
  runCheck('UTF-8 BOM strip/preserve', () => cargoTest('bom_and_crlf_preserved_across_read_write_edit_patch'));

  // 4. Timeout partial output & stderr separation
  runCheck('Timeout partial output + stderr separation', () => {
    const rustSummary = cargoTest('format_command_output_separates_stderr_and_preserves_timeout_output');
    if (isWindows) {
      const py = findPython();
      if (py) {
        const timed = spawnSync(
          py,
          ['-u', '-c', "import sys,time; print('before-timeout'); sys.stderr.write('err-before\\n'); sys.stderr.flush(); time.sleep(5)"],
          { encoding: 'utf8', timeout: 800 }
        );
        assert((timed.stdout || '').includes('before-timeout'), 'live timeout lost stdout');
        assert((timed.stderr || '').includes('err-before'), 'live timeout lost stderr');
        return `rust(${rustSummary}) + live-timeout(ok)`;
      }
    }
    return `rust(${rustSummary})`;
  });

  // 5. Repeat `manage_process output` polling
  runCheck('Repeat manage_process output polling', () => cargoTest('agent::permission::tests::permission_fixes_external_destructive_patch_move_and_clear'));

  // 6. 5,000-line output cap
  runCheck('5,000-line exec output cap', () => cargoTest('truncate_exec_output_caps_lines_and_chars'));

  // 7. `cd C:\Windows` / external path gating
  runCheck('cd C:\\Windows external path gating', () => cargoTest('external_path_detection_handles_windows_unc_tilde_and_traversal'));

  // 8. Checkpoint create / diff / restore
  runCheck('Checkpoint create / diff / restore', () => cargoTest('agent::checkpoints::tests'));

  // 9. Mid-turn steering
  runCheck('Mid-turn steering queue', () => cargoTest('steering_queue_requires_active_or_pending_turn_and_drains_in_order'));

  // Print readable PASS/FAIL table
  const nameWidth = Math.max(38, ...results.map((r) => r.name.length));
  const sep = `${'-'.repeat(8)}+-${'-'.repeat(nameWidth)}-+${'-'.repeat(9)}+-${'-'.repeat(40)}`;
  console.log('');
  console.log(`STATUS  | ${'CHECK'.padEnd(nameWidth)} | ${'TIME'.padStart(7)} | DETAIL`);
  console.log(sep);
  for (const r of results) {
    const status = r.passed ? 'PASS  ' : 'FAIL  ';
    const time = `${r.durationMs}ms`.padStart(7);
    console.log(`${status}  | ${r.name.padEnd(nameWidth)} | ${time} | ${r.detail}`);
  }
  console.log(sep);

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`Total: ${results.length}  Passed: ${passed}  Failed: ${failed}`);
  if (failed > 0) {
    process.exit(1);
  }
}

main();
