/**
 * The Windows half of `iaw screen`: a PowerShell helper that looks at the
 * screen and moves the mouse and keyboard, one JSON line in and one out.
 *
 * The same arrangement as the window driver in `windowctl/win32.ts`, and for
 * the same reason: no native module. Every coordinate here is a physical pixel
 * of the whole desktop.
 *
 * ASCII only, in both directions into it: PowerShell 5 reads a script without
 * a byte-order mark in the machine's own code page.
 */
export const SCREEN_HELPER = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class IawScreen {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L; public int T; public int R; public int B; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUT { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEIN { public int dx; public int dy; public int data; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYIN { public ushort vk; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEIN m; [FieldOffset(0)] public KEYIN k; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  delegate bool EnumProc(IntPtr hwnd, IntPtr param);

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr param);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetInt(IntPtr hwnd, int attr, out int value, int size);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUT info);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

  public static void BeDpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  public class Win {
    public string hwnd; public uint pid; public string title; public string app;
    public int x; public int y; public int w; public int h; public bool minimized; public bool front;
  }
  public class Display { public int x; public int y; public int w; public int h; public bool primary; }

  static string NameOf(uint pid) {
    try { return Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }
  }
  static Win Describe(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return null;
    uint pid; GetWindowThreadProcessId(hwnd, out pid);
    var text = new StringBuilder(512);
    GetWindowText(hwnd, text, text.Capacity);
    RECT r;
    // The frame as drawn; GetWindowRect includes invisible resize borders.
    if (DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(hwnd, out r);
    return new Win { hwnd = hwnd.ToInt64().ToString(), pid = pid, title = text.ToString(), app = NameOf(pid),
      x = r.L, y = r.T, w = r.R - r.L, h = r.B - r.T, minimized = IsIconic(hwnd), front = hwnd == GetForegroundWindow() };
  }
  public static List<Win> Windows() {
    var found = new List<Win>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr p) {
      if (!IsWindowVisible(hwnd)) return true;
      int cloaked;
      if (DwmGetInt(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      var w = Describe(hwnd);
      if (w.title.Length == 0 || (!w.minimized && (w.w < 2 || w.h < 2))) return true;
      found.Add(w);
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // Everything on screen, front to back, titled or not: four corners and the
  // process of each. What a screenshot showed at a point is the first that
  // holds it.
  public static List<int[]> Stack() {
    var found = new List<int[]>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr p) {
      if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
      int cloaked;
      if (DwmGetInt(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      RECT r;
      if (DwmGetWindowAttribute(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(hwnd, out r);
      uint pid; GetWindowThreadProcessId(hwnd, out pid);
      found.Add(new int[] { r.L, r.T, r.R, r.B, (int)pid });
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static Win Front() { return Describe(GetForegroundWindow()); }
  public static Win At(int x, int y) { return Describe(GetAncestor(WindowFromPoint(new PT { X = x, Y = y }), 2)); }

  public static List<Display> Displays() {
    var list = new List<Display>();
    foreach (var s in System.Windows.Forms.Screen.AllScreens) {
      var d = new Display { x = s.Bounds.X, y = s.Bounds.Y, w = s.Bounds.Width, h = s.Bounds.Height, primary = s.Primary };
      if (d.primary) list.Insert(0, d); else list.Add(d);
    }
    return list;
  }

  // Input to a program running as administrator is dropped by Windows without
  // a word. Its token cannot be opened from here, and that is how it shows.
  public static bool OutOfReach(uint pid) {
    IntPtr p = OpenProcess(0x1000, false, pid);
    if (p == IntPtr.Zero) return true;
    IntPtr token; bool ok = OpenProcessToken(p, 8, out token);
    if (ok) CloseHandle(token);
    CloseHandle(p);
    return !ok;
  }

  public static void Capture(int x, int y, int w, int h, int ow, int oh, string file) {
    using (var full = new Bitmap(w, h, PixelFormat.Format32bppRgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, h));
      if (ow == w && oh == h) { full.Save(file, ImageFormat.Png); return; }
      using (var small = new Bitmap(ow, oh, PixelFormat.Format32bppRgb)) {
        using (var g = Graphics.FromImage(small)) {
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(full, new Rectangle(0, 0, ow, oh));
        }
        small.Save(file, ImageFormat.Png);
      }
    }
  }

  // ---- whose turn it is
  static uint own;
  static uint LastInput() {
    var i = new LASTINPUT(); i.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUT));
    GetLastInputInfo(ref i);
    return i.dwTime;
  }
  static void Mark() { Thread.Sleep(15); own = LastInput(); }
  // Waits until the person has left the mouse and keyboard alone for a moment.
  public static bool WaitForTurn(int quiet, int max) {
    int start = Environment.TickCount;
    while (true) {
      uint last = LastInput();
      uint ago = unchecked((uint)Environment.TickCount - last);
      if (last == own || ago >= quiet) { own = last; return true; }
      if (unchecked(Environment.TickCount - start) > max) return false;
      Thread.Sleep(100);
    }
  }

  // Asked again in the instant before anything is sent. Between a screenshot
  // and now the person may have put another window there, and what was meant
  // for one program would go into another.
  static void MineNow() {
    if (LastInput() != own) throw new Exception("the person started using the mouse or keyboard; nothing was sent");
  }
  static uint PidAt(int x, int y) {
    uint pid; GetWindowThreadProcessId(GetAncestor(WindowFromPoint(new PT { X = x, Y = y }), 2), out pid); return pid;
  }
  static void Over(int x, int y, uint pid) {
    if (PidAt(x, y) != pid) throw new Exception("another window is there now; nothing was clicked. Take a new screenshot");
  }
  static uint FrontPid() { uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return pid; }
  static void InFront(uint pid) {
    if (FrontPid() != pid) throw new Exception("another window came to the front; nothing was typed");
  }

  // ---- doing
  static void Send(params INPUT[] inputs) {
    if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length)
      throw new Exception("Windows refused the input (a locked screen or an administrator prompt may be up)");
  }
  static INPUT M(uint flags, int data) { var i = new INPUT(); i.type = 0; i.u.m.flags = flags; i.u.m.data = data; return i; }
  static INPUT K(ushort vk, bool up) {
    var i = new INPUT(); i.type = 1; i.u.k.vk = vk; i.u.k.scan = (ushort)MapVirtualKey(vk, 0);
    bool ext = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5D;
    i.u.k.flags = (up ? 2u : 0u) | (ext ? 1u : 0u);
    return i;
  }
  static INPUT U(char c, bool up) { var i = new INPUT(); i.type = 1; i.u.k.scan = c; i.u.k.flags = 4u | (up ? 2u : 0u); return i; }

  public static void Move(int x, int y) {
    if (!SetCursorPos(x, y)) throw new Exception("Windows would not move the pointer there");
    Send(M(1, 0));
    Mark();
  }
  static uint Down(string b) { return b == "right" ? 8u : b == "middle" ? 0x20u : 2u; }
  public static void Click(int x, int y, string button, int times, uint pid) {
    MineNow(); Over(x, y, pid);
    Move(x, y);
    Thread.Sleep(40);
    MineNow(); Over(x, y, pid);
    for (int i = 0; i < times; i++) {
      Send(M(Down(button), 0)); Thread.Sleep(30); Send(M(Down(button) * 2, 0));
      if (i + 1 < times) Thread.Sleep(60);
    }
    Mark();
  }
  public static void Drag(int x, int y, int tx, int ty, uint pid, uint toPid) {
    MineNow(); Over(x, y, pid); Over(tx, ty, toPid);
    Move(x, y);
    Thread.Sleep(60);
    MineNow(); Over(x, y, pid);
    Send(M(2, 0));
    try {
      for (int i = 1; i <= 20; i++) {
        Thread.Sleep(15);
        SetCursorPos(x + (tx - x) * i / 20, y + (ty - y) * i / 20);
        Send(M(1, 0));
      }
      Thread.Sleep(80);
    } finally { Send(M(4, 0)); }
    Mark();
  }
  public static void Scroll(int x, int y, int dx, int dy, uint pid) {
    MineNow(); Over(x, y, pid);
    Move(x, y);
    // A notch at a time: some programs take only the sign of a big one.
    for (int i = 0; i < Math.Abs(dy); i++) { Send(M(0x800, dy > 0 ? -120 : 120)); Thread.Sleep(12); }
    for (int i = 0; i < Math.Abs(dx); i++) { Send(M(0x1000, dx > 0 ? 120 : -120)); Thread.Sleep(12); }
    Mark();
  }
  public static void Press(int[] vks, uint pid) {
    MineNow(); InFront(pid);
    var down = new List<ushort>();
    try {
      foreach (int vk in vks) { Send(K((ushort)vk, false)); down.Add((ushort)vk); Thread.Sleep(12); }
    } finally {
      down.Reverse();
      foreach (ushort vk in down) Send(K(vk, true));
    }
    Mark();
  }
  // Returns how many characters went in. Stops when another window comes to
  // the front or the person touches the mouse or keyboard: what is left would
  // land somewhere nobody meant.
  public static int Type(string text, uint pid) {
    MineNow(); InFront(pid);
    IntPtr into = GetForegroundWindow();
    for (int i = 0; i < text.Length; i++) {
      if (i % 8 == 0 && i > 0) {
        Mark();
        Thread.Sleep(16);
        if (GetForegroundWindow() != into || LastInput() != own) return i;
      }
      char c = text[i];
      if (c == '\r') continue;
      if (c == '\n') Send(K(0x0D, false), K(0x0D, true));
      else if (c == '\t') Send(K(0x09, false), K(0x09, true));
      else Send(U(c, false), U(c, true));
    }
    Mark();
    return text.Length;
  }
  public static bool Focus(long handle) {
    IntPtr hwnd = new IntPtr(handle);
    if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
    for (int i = 0; i < 4; i++) {
      SetForegroundWindow(hwnd);
      Thread.Sleep(80);
      if (GetForegroundWindow() == hwnd) { Thread.Sleep(120); return true; }
      // A background program may not take the front until it has sent input;
      // letting go of an Alt that is not held is input that does nothing.
      Send(K(0x12, true));
      Mark();
    }
    return false;
  }
}
"@
[IawScreen]::BeDpiAware()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = -1
  try {
    $r = $line | ConvertFrom-Json
    $id = $r.id
    $value = $null
    switch ($r.op) {
      'windows'  { $value = @{ windows = @([IawScreen]::Windows()); displays = @([IawScreen]::Displays()) } }
      'stack'    { $value = @([IawScreen]::Stack()) }
      'front'    { $value = [IawScreen]::Front() }
      'at'       { $value = [IawScreen]::At($r.x, $r.y) }
      'reach'    { $value = -not [IawScreen]::OutOfReach($r.pid) }
      'turn'     { $value = [IawScreen]::WaitForTurn($r.quiet, $r.max) }
      'capture'  { [IawScreen]::Capture($r.x, $r.y, $r.w, $r.h, $r.ow, $r.oh, $r.file); $value = $true }
      'move'     { [IawScreen]::Move($r.x, $r.y); $value = $true }
      'click'    { [IawScreen]::Click($r.x, $r.y, $r.button, $r.times, $r.pid); $value = $true }
      'drag'     { [IawScreen]::Drag($r.x, $r.y, $r.tx, $r.ty, $r.pid, $r.toPid); $value = $true }
      'scroll'   { [IawScreen]::Scroll($r.x, $r.y, $r.dx, $r.dy, $r.pid); $value = $true }
      'press'    { [IawScreen]::Press([int[]]$r.vks, $r.pid); $value = $true }
      'type'     { $value = [IawScreen]::Type($r.text, $r.pid) }
      'focus'    { $value = [IawScreen]::Focus([long]$r.hwnd) }
      default    { throw 'unknown op' }
    }
    $reply = @{ id = $id; value = $value }
  } catch {
    $e = $_.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    $reply = @{ id = $id; error = $e.Message }
  }
  [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress -Depth 5))
}
`
