param([int]$EveryMs = 1000, [int]$HeartbeatMs = 5000)
$ErrorActionPreference = 'Stop'
# Read only Windows window metadata (2026-11-11, PRODUCT_RULES "The recall review"): whether the window in front
# belongs to League's game process and is not minimised. One line per change and a periodic heartbeat while running:
# "<unix ms> 1" (League in front) or "<unix ms> 0" (anything else); never another window's or process's name.
# No game memory, pixels or injection.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RekapGameFront {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  public static int Front(uint[] league) {
    var hwnd = GetForegroundWindow();
    if (hwnd == IntPtr.Zero || IsIconic(hwnd)) return 0;
    uint pid;
    GetWindowThreadProcessId(hwnd, out pid);
    return Array.IndexOf(league, pid) >= 0 ? 1 : 0;
  }
}
'@
$last = -1
$lastSent = [long]0
$league = [uint32[]]@()
$listed = [DateTime]::MinValue
while ($true) {
  # League's processes are listed once a second; the window in front is read at each turn.
  if (([DateTime]::UtcNow - $listed).TotalMilliseconds -ge 1000) {
    $league = [uint32[]]@(Get-Process -Name 'League of Legends' -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })
    $listed = [DateTime]::UtcNow
  }
  $front = [RekapGameFront]::Front($league)
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ($front -ne $last -or ($now - $lastSent) -ge $HeartbeatMs) {
    [Console]::Out.WriteLine(("{0} {1}" -f $now, $front))
    [Console]::Out.Flush()
    $last = $front
    $lastSent = $now
  }
  Start-Sleep -Milliseconds $EveryMs
}
