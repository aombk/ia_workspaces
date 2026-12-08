/**
 * Puts the session host, and so everything it ever starts, into one Windows
 * job object that dies with it.
 *
 * The problem this solves: a shell only knows its direct children. A build
 * that starts a dev server, or an agent that backgrounds a job, leaves a
 * grandchild that outlives the process that started it, and Windows does not
 * hand it to anybody — it runs on with a dead parent, invisible to closing the
 * pane, to `taskkill /T`, and to ending the host. Those were the orphans left
 * "here and there".
 *
 * A job object is the container Windows keeps for exactly this. Membership is
 * inherited by every process created inside it, whatever happens to its
 * parent, and a job marked "kill on close" ends every member when its last
 * handle closes. The host holds that last handle. So quitting the app leaves
 * everything running, as before, and ending the host — `iaw host stop`, End
 * all sessions, or Task Manager — ends all of it, wherever it got to.
 *
 * Node has no way to call the job APIs, and taking on a native dependency for
 * five system calls was declined. So a short C# helper does it, through
 * PowerShell's `Add-Type`: it creates the job, puts the host in it, copies the
 * job handle into the host, and exits. The compiled helper is cached next to
 * the host's other files, so the compiler runs once, not at every start.
 *
 * Best effort by design. A machine where PowerShell or `Add-Type` is blocked
 * (Constrained Language Mode, some antivirus) gets the host it had before,
 * uncontained, and says so in the log. It must never be the reason shells do
 * not start.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

/** Changes with the C# below, so a cached helper from an older build is rebuilt. */
const HELPER_VERSION = 1

/**
 * The helper. Layouts are the x64 and arm64 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`
 * with sequential packing, which puts the padding where Windows has it.
 */
const SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
public static class IawJob${HELPER_VERSION} {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong A, B, C, D, E, F; }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Basic BasicLimitInformation; public Io IoInfo;
    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  const int ExtendedLimitInformation = 9;
  const uint KillOnJobClose = 0x2000;
  const uint ProcessTerminate = 0x0001, ProcessDupHandle = 0x0040, ProcessSetQuota = 0x0100;
  const uint DuplicateSameAccess = 0x0002;

  public static string Contain(int pid) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return "CreateJobObject " + Marshal.GetLastWin32Error();
    Extended info = new Extended();
    info.BasicLimitInformation.LimitFlags = KillOnJobClose;
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(Extended))))
      return "SetInformationJobObject " + Marshal.GetLastWin32Error();
    IntPtr process = OpenProcess(ProcessTerminate | ProcessDupHandle | ProcessSetQuota, false, pid);
    if (process == IntPtr.Zero) return "OpenProcess " + Marshal.GetLastWin32Error();
    // The handle goes into the host first: once it is assigned, the job must
    // already have an owner that is not this helper, which exits in a moment.
    IntPtr copied;
    if (!DuplicateHandle(GetCurrentProcess(), job, process, out copied, 0, false, DuplicateSameAccess))
      return "DuplicateHandle " + Marshal.GetLastWin32Error();
    if (!AssignProcessToJobObject(job, process)) return "AssignProcessToJobObject " + Marshal.GetLastWin32Error();
    CloseHandle(process);
    CloseHandle(job);
    return "ok";
  }
}
`

/**
 * PowerShell that loads (building once) the helper and contains `pid`; with no
 * pid, it only builds and caches the helper.
 */
function script(pid: number | null, dll: string): string {
  const quoted = (s: string) => `'${s.replace(/'/g, "''")}'`
  if (pid === null) {
    return [
      `$ErrorActionPreference = 'Stop'`,
      `$src = @'\n${SOURCE}\n'@`,
      `Add-Type -TypeDefinition $src -OutputAssembly ${quoted(dll)}`,
    ].join('\n')
  }
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$dll = ${quoted(dll)}`,
    `$src = @'\n${SOURCE}\n'@`,
    // A cached helper that will not load (cut short while it was written) is
    // thrown away and built again in memory, rather than failing every start.
    `if (Test-Path -LiteralPath $dll) { try { Add-Type -LiteralPath $dll } catch { Remove-Item -LiteralPath $dll -ErrorAction SilentlyContinue; Add-Type -TypeDefinition $src } }`,
    `else { try { Add-Type -TypeDefinition $src -OutputAssembly $dll; Add-Type -LiteralPath $dll } catch { Add-Type -TypeDefinition $src } }`,
    `[Console]::Out.Write([IawJob${HELPER_VERSION}]::Contain(${pid}))`,
  ].join('\n')
}

export interface ContainResult {
  ok: boolean
  /** Why not, when it did not work. */
  error?: string
  ms: number
}

/**
 * How long the host waits to be contained before it starts without. It must stay
 * well under the app's 8 s wait for the host to answer, or the app gives up on
 * it and runs its shells in-process instead.
 */
const CONTAIN_TIMEOUT_MS = 6000

/**
 * The C# compiler on a cold machine can take longer than the host can wait (a
 * fresh CI runner measured over 6 s). That start goes uncontained, and the
 * build carries on on its own so that the next one loads the cached helper in
 * half a second.
 */
function buildInBackground(dll: string): void {
  try {
    const encoded = Buffer.from(script(null, dll), 'utf16le').toString('base64')
    // Not `detached`: a PowerShell with no console at all never finished the
    // build (measured). The host does not wait for it either way.
    spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      stdio: 'ignore',
      windowsHide: true,
    }).unref()
  } catch {
    /* best effort, like the rest */
  }
}

/**
 * Contains `pid` (normally this process) in a kill-on-close job. Resolves, never
 * rejects; gives up after `timeoutMs` and reports why.
 */
export function containInJob(pid: number, cacheDir: string, timeoutMs?: number): Promise<ContainResult> {
  const started = Date.now()
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'not Windows', ms: 0 })
  try {
    mkdirSync(cacheDir, { recursive: true })
  } catch {
    /* the helper falls back to compiling in memory */
  }
  const dll = path.join(cacheDir, `iaw-job-${HELPER_VERSION}-${process.arch}.dll`)
  // Passed encoded, not as a -Command argument: Windows command-line quoting
  // and a here-string full of C# do not mix.
  const encoded = Buffer.from(script(pid, dll), 'utf16le').toString('base64')
  const limit = timeoutMs ?? CONTAIN_TIMEOUT_MS
  const cached = existsSync(dll)
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: limit, windowsHide: true },
      (err, stdout, stderr) => {
        const ms = Date.now() - started
        const out = String(stdout).trim()
        if (out === 'ok') resolve({ ok: true, ms })
        else if (err?.killed) {
          if (!cached) buildInBackground(dll)
          resolve({ ok: false, error: `timed out after ${limit} ms${cached ? '' : '; building the helper for next time'}`, ms })
        }
        else resolve({ ok: false, error: out || String(stderr).trim().split('\n')[0] || err?.message || 'no answer', ms })
      }
    )
  })
}
