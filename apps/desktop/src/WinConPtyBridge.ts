import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function findPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    join(env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const pathDirs = (env.PATH ?? env.Path ?? "").split(";").filter(Boolean);
  for (const dir of pathDirs) {
    for (const bin of ["pwsh.exe", "powershell.exe"]) {
      const full = join(dir, bin);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * Generates a self-contained PowerShell script that hosts a native Windows ConPTY
 * (`CreatePseudoConsole` / `ResizePseudoConsole` / `ClosePseudoConsole`) over
 * kernel32 P/Invoke using the exact same JSON-line stdin protocol (`{ t: "i", d }`
 * and `{ t: "r", c, r }`) and raw UTF-8 stdout stream as Veloom's POSIX PTY bridge.
 */
export function buildWinConPtyPowerShellScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$shell = $args[0]",
    "$cols = [Math]::Max(20, [Math]::Min(400, [int]$args[1]))",
    "$rows = [Math]::Max(5, [Math]::Min(200, [int]$args[2]))",
    "$csharp = @'",
    "using System;",
    "using System.ComponentModel;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "using System.Threading;",
    "using Microsoft.Win32.SafeHandles;",
    "public static class VeloomConPty {",
    "  private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;",
    "  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;",
    "  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFOEX {",
    "    public STARTUPINFO StartupInfo;",
    "    public IntPtr lpAttributeList;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFO {",
    "    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;",
    "    public int dwX; public int dwY; public int dwXSize; public int dwYSize;",
    "    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;",
    "    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;",
    "    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION {",
    "    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;",
    "  }",
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern int ResizePseudoConsole(IntPtr hPC, COORD size);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern void ClosePseudoConsole(IntPtr hPC);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);',
    '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);',
    "  public static int Run(string shell, int cols, int rows) {",
    "    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };",
    "    SafeFileHandle inRead, inWrite, outRead, outWrite;",
    "    if (!CreatePipe(out inRead, out inWrite, ref sa, 0) || !CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Win32Exception();",
    "    IntPtr hPC;",
    "    int hr = CreatePseudoConsole(new COORD { X = (short)cols, Y = (short)rows }, inRead, outWrite, 0, out hPC);",
    "    if (hr != 0) throw new Win32Exception(hr);",
    "    IntPtr attrSize = IntPtr.Zero;",
    "    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);",
    "    IntPtr attrList = Marshal.AllocHGlobal(attrSize);",
    "    InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize);",
    "    UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero);",
    "    var si = new STARTUPINFOEX { lpAttributeList = attrList };",
    "    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));",
    "    PROCESS_INFORMATION pi;",
    "    if (!CreateProcessW(null, new StringBuilder(shell), IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, Environment.CurrentDirectory, ref si, out pi)) throw new Win32Exception();",
    "    var writer = new FileStream(inWrite, FileAccess.Write, 4096, false);",
    "    var reader = new FileStream(outRead, FileAccess.Read, 4096, false);",
    "    var stdout = Console.OpenStandardOutput();",
    "    var pumpOut = new Thread(() => { var buf = new byte[8192]; int n; try { while ((n = reader.Read(buf, 0, buf.Length)) > 0) { stdout.Write(buf, 0, n); stdout.Flush(); } } catch {} });",
    "    pumpOut.IsBackground = true; pumpOut.Start();",
    "    var stdin = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);",
    "    string line;",
    "    try {",
    "      while ((line = stdin.ReadLine()) != null) {",
    "        if (line.Length == 0) continue;",
    '        if (line.Contains("\\"t\\":\\"i\\"")) {',
    '          var s = line.IndexOf("\\"d\\":\\"");',
    "          if (s >= 0) {",
    '            var e = line.LastIndexOf("\\"}");',
    "            if (e > s + 5) {",
    '              var raw = line.Substring(s + 5, e - s - 5).Replace("\\\\n", "\\n").Replace("\\\\r", "\\r").Replace("\\\\t", "\\t").Replace("\\\\\\"", "\\"").Replace("\\\\\\\\", "\\\\");',
    "              var bytes = Encoding.UTF8.GetBytes(raw);",
    "              writer.Write(bytes, 0, bytes.Length); writer.Flush();",
    "            }",
    "          }",
    '        } else if (line.Contains("\\"t\\":\\"r\\"")) {',
    '          var mc = System.Text.RegularExpressions.Regex.Match(line, "\\"c\\":(\\\\d+)");',
    '          var mr = System.Text.RegularExpressions.Regex.Match(line, "\\"r\\":(\\\\d+)");',
    "          if (mc.Success && mr.Success) {",
    "            short c = (short)Math.Max(20, Math.Min(400, int.Parse(mc.Groups[1].Value)));",
    "            short r = (short)Math.Max(5, Math.Min(200, int.Parse(mr.Groups[1].Value)));",
    "            ResizePseudoConsole(hPC, new COORD { X = c, Y = r });",
    "          }",
    "        }",
    "      }",
    "    } catch {}",
    "    TerminateProcess(pi.hProcess, 0);",
    "    WaitForSingleObject(pi.hProcess, 1000);",
    "    ClosePseudoConsole(hPC);",
    "    DeleteProcThreadAttributeList(attrList);",
    "    Marshal.FreeHGlobal(attrList);",
    "    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);",
    "    return 0;",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $csharp -Language CSharp | Out-Null",
    "exit [VeloomConPty]::Run($shell, $cols, $rows)",
  ].join("\n");
}

export function spawnWindowsConPty(opts: {
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string | undefined>;
}): ChildProcess | null {
  const psBin = findPowerShellExecutable(opts.env);
  if (!psBin) return null;
  return spawn(
    psBin,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      buildWinConPtyPowerShellScript(),
      opts.shell,
      String(opts.cols),
      String(opts.rows),
    ],
    {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }
  );
}
