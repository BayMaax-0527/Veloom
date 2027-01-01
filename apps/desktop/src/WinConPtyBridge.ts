import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { mergeProcessEnv, readEnvPath } from "@veloom/shared/WinFsHelpers.js";

export function findPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    join(env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
    join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const pathDirs = readEnvPath(env, "win32").split(";").filter(Boolean);
  for (const dir of pathDirs) {
    for (const bin of ["pwsh.exe", "powershell.exe"]) {
      const full = join(dir, bin);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * Quotes a single argv token according to Windows `CommandLineToArgvW` rules.
 */
export function quoteWin32CommandArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i]!;
    if (ch === "\\") {
      backslashes += 1;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  out += "\\".repeat(backslashes * 2) + '"';
  return out;
}

export function buildWinConPtyCommandLine(shell: string, args?: readonly string[]): string {
  if (args && args.length > 0) {
    return [shell, ...args].map((part) => quoteWin32CommandArg(part)).join(" ");
  }
  const base = basename(shell).toLowerCase();
  const quotedShell = quoteWin32CommandArg(shell);
  if (base === "cmd.exe" || base === "cmd") {
    return `${quotedShell} /k chcp 65001>nul`;
  }
  if (base === "powershell.exe" || base === "powershell" || base === "pwsh.exe" || base === "pwsh") {
    const utf8Init =
      "[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false)";
    return `${quotedShell} -NoExit -Command ${quoteWin32CommandArg(utf8Init)}`;
  }
  return quotedShell;
}

/**
 * Generates a self-contained PowerShell script that hosts a native Windows ConPTY
 * (`CreatePseudoConsole` / `ResizePseudoConsole` / `ClosePseudoConsole`) over
 * kernel32 P/Invoke using the exact same JSON-line stdin protocol (`{ t: "i", d }`
 * and `{ t: "r", c, r }`) and raw UTF-8 stdout stream as Veloom's POSIX PTY bridge.
 *
 * Reads configuration from `VELOOM_CONPTY_CMDLINE` (or fallback `VELOOM_CONPTY_SHELL`),
 * `VELOOM_CONPTY_COLS`, `VELOOM_CONPTY_ROWS` and is invoked via `-EncodedCommand` (UTF-16LE base64)
 * to avoid `-Command` arg concatenation bugs.
 */
export function buildWinConPtyPowerShellScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$cmdLine = $env:VELOOM_CONPTY_CMDLINE",
    "if (-not $cmdLine) { $cmdLine = $env:VELOOM_CONPTY_SHELL }",
    "if (-not $cmdLine) { $cmdLine = 'powershell.exe' }",
    "$cols = [Math]::Max(20, [Math]::Min(400, [int]($env:VELOOM_CONPTY_COLS)))",
    "$rows = [Math]::Max(5, [Math]::Min(200, [int]($env:VELOOM_CONPTY_ROWS)))",
    "$csharp = @'",
    "using System;",
    "using System.ComponentModel;",
    "using System.Globalization;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "using System.Text.RegularExpressions;",
    "using System.Threading;",
    "using Microsoft.Win32.SafeHandles;",
    "public static class VeloomConPty {",
    "  private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;",
    "  private const int STARTF_USESTDHANDLES = 0x00000100;",
    "  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;",
    "  private const uint INFINITE = 0xFFFFFFFF;",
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
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetHandleInformation(SafeFileHandle hObject, uint dwMask, uint dwFlags);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern int ResizePseudoConsole(IntPtr hPC, COORD size);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern void ClosePseudoConsole(IntPtr hPC);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);',
    '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);',
    '  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);',
    "  public static string UnescapeJsonString(string raw) {",
    "    var sb = new StringBuilder(raw.Length);",
    "    for (int i = 0; i < raw.Length; i++) {",
    "      char ch = raw[i];",
    "      if (ch == '\\\\' && i + 1 < raw.Length) {",
    "        char nx = raw[++i];",
    "        if (nx == 'n') sb.Append('\\n');",
    "        else if (nx == 'r') sb.Append('\\r');",
    "        else if (nx == 't') sb.Append('\\t');",
    "        else if (nx == 'b') sb.Append('\\b');",
    "        else if (nx == 'f') sb.Append('\\f');",
    "        else if (nx == '\"') sb.Append('\"');",
    "        else if (nx == '\\\\') sb.Append('\\\\');",
    "        else if (nx == '/') sb.Append('/');",
    "        else if (nx == 'u' && i + 4 < raw.Length) {",
    "          int code;",
    "          if (int.TryParse(raw.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code)) { sb.Append((char)code); i += 4; }",
    "          else sb.Append(nx);",
    "        } else sb.Append(nx);",
    "      } else sb.Append(ch);",
    "    }",
    "    return sb.ToString();",
    "  }",
    "  public static int Run(string cmdLine, int cols, int rows) {",
    "    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };",
    "    SafeFileHandle inRead, inWrite, outRead, outWrite;",
    "    if (!CreatePipe(out inRead, out inWrite, ref sa, 0) || !CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Win32Exception();",
    "    if (!SetHandleInformation(inWrite, 1, 0) || !SetHandleInformation(outRead, 1, 0)) throw new Win32Exception();",
    "    IntPtr hPC;",
    "    int hr = CreatePseudoConsole(new COORD { X = (short)cols, Y = (short)rows }, inRead, outWrite, 0, out hPC);",
    "    if (hr != 0) throw new Win32Exception(hr);",
    "    inRead.Dispose(); outWrite.Dispose();",
    "    IntPtr attrSize = IntPtr.Zero;",
    "    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);",
    "    IntPtr attrList = Marshal.AllocHGlobal(attrSize);",
    "    if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) throw new Win32Exception();",
    "    if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();",
    "    var si = new STARTUPINFOEX { lpAttributeList = attrList };",
    "    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));",
    "    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;",
    "    PROCESS_INFORMATION pi;",
    "    if (!CreateProcessW(null, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, Environment.CurrentDirectory, ref si, out pi)) throw new Win32Exception();",
    "    var writer = new FileStream(inWrite, FileAccess.Write, 4096, false);",
    "    var reader = new FileStream(outRead, FileAccess.Read, 4096, false);",
    "    var stdout = Console.OpenStandardOutput();",
    "    var pumpOut = new Thread(() => { var buf = new byte[8192]; int n; try { while ((n = reader.Read(buf, 0, buf.Length)) > 0) { stdout.Write(buf, 0, n); stdout.Flush(); } } catch {} });",
    "    pumpOut.IsBackground = true; pumpOut.Start();",
    "    var pumpIn = new Thread(() => {",
    "      var stdin = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);",
    "      string line;",
    "      try {",
    "        while ((line = stdin.ReadLine()) != null) {",
    "          if (line.Length == 0) continue;",
    '          if (line.Contains("\\"t\\":\\"i\\"")) {',
    '            var s = line.IndexOf("\\"d\\":\\"");',
    "            if (s >= 0) {",
    '              var e = line.LastIndexOf("\\"}");',
    "              if (e > s + 5) {",
    "                var decoded = UnescapeJsonString(line.Substring(s + 5, e - s - 5));",
    "                var bytes = Encoding.UTF8.GetBytes(decoded);",
    "                writer.Write(bytes, 0, bytes.Length); writer.Flush();",
    "              }",
    "            }",
    '          } else if (line.Contains("\\"t\\":\\"r\\"")) {',
    '            var mc = Regex.Match(line, "\\"c\\":(\\\\d+)");',
    '            var mr = Regex.Match(line, "\\"r\\":(\\\\d+)");',
    "            if (mc.Success && mr.Success) {",
    "              short c = (short)Math.Max(20, Math.Min(400, int.Parse(mc.Groups[1].Value)));",
    "              short r = (short)Math.Max(5, Math.Min(200, int.Parse(mr.Groups[1].Value)));",
    "              ResizePseudoConsole(hPC, new COORD { X = c, Y = r });",
    "            }",
    "          }",
    "        }",
    "      } catch {}",
    "      TerminateProcess(pi.hProcess, 0);",
    "    });",
    "    pumpIn.IsBackground = true; pumpIn.Start();",
    "    WaitForSingleObject(pi.hProcess, INFINITE);",
    "    uint code = 0; GetExitCodeProcess(pi.hProcess, out code);",
    "    ClosePseudoConsole(hPC);",
    "    pumpOut.Join(1000);",
    "    try { stdout.Flush(); } catch {}",
    "    try { writer.Dispose(); } catch {}",
    "    try { reader.Dispose(); } catch {}",
    "    DeleteProcThreadAttributeList(attrList);",
    "    Marshal.FreeHGlobal(attrList);",
    "    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);",
    "    return (int)code;",
    "  }",
    "}",
    "'@",
    "Add-Type -TypeDefinition $csharp -Language CSharp | Out-Null",
    "[Environment]::Exit([VeloomConPty]::Run($cmdLine, $cols, $rows))",
  ].join("\n");
}

export function encodePowerShellCommandUtf16Le(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function spawnWindowsConPty(opts: {
  shell: string;
  args?: readonly string[];
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string | undefined>;
}): ChildProcess | null {
  const psBin = findPowerShellExecutable(opts.env);
  if (!psBin) return null;
  const cmdLine = buildWinConPtyCommandLine(opts.shell, opts.args);
  const encoded = encodePowerShellCommandUtf16Le(buildWinConPtyPowerShellScript());
  return spawn(
    psBin,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    {
      cwd: opts.cwd,
      env: mergeProcessEnv(opts.env, {
        VELOOM_CONPTY_CMDLINE: cmdLine,
        VELOOM_CONPTY_SHELL: opts.shell,
        VELOOM_CONPTY_COLS: String(opts.cols),
        VELOOM_CONPTY_ROWS: String(opts.rows),
      }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }
  );
}
