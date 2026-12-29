# Accept one message box of the test's own uninstaller, optionally after a
# person has left it open for a while. Never target another app's dialogs.
param(
    [Parameter(Mandatory)][uint32]$ProcessId,
    [Parameter(Mandatory)][string]$Text,
    [int]$DelaySeconds = 0,
    [switch]$Close
)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Dialog {
    public delegate bool Visit(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] public static extern bool EnumWindows(Visit visit, IntPtr data);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr data);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
    public static IntPtr Find(uint pid, string text) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((window, data) => {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != pid) return true;
            EnumChildWindows(window, (child, unused) => {
                var label = new StringBuilder(2048);
                GetWindowText(child, label, label.Capacity);
                if (label.ToString().Contains(text)) found = window;
                return found == IntPtr.Zero;
            }, IntPtr.Zero);
            return found == IntPtr.Zero;
        }, IntPtr.Zero);
        return found;
    }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds(30)
do {
    $window = [Dialog]::Find($ProcessId, $Text)
    if ($window -ne [IntPtr]::Zero) {
        Start-Sleep -Seconds $DelaySeconds
        # A queued message alone does not mean the dialog was dismissed.
        # Check this process and text again before every attempt.
        for ($attempt = 0; $attempt -lt 10; $attempt++) {
            if ([Dialog]::Find($ProcessId, $Text) -ne $window) {
                Write-Output "Closed: $Text"
                exit 0
            }
            if ($Close) {
                # The final information box need not have an IDOK control.
                $target = $window
                $message = 0x10 # WM_CLOSE
            } else {
                $target = [Dialog]::GetDlgItem($window, 1)
                if ($target -eq [IntPtr]::Zero) { throw "No OK button: $Text" }
                $message = 0xF5 # BM_CLICK
            }
            if (-not [Dialog]::PostMessage($target, $message, [IntPtr]::Zero, [IntPtr]::Zero)) {
                throw "Cannot dismiss dialog: $Text"
            }
            Start-Sleep -Milliseconds 500
        }
        if ([Dialog]::Find($ProcessId, $Text) -eq $window) { throw "Dialog stayed open: $Text" }
        exit 0
    }
    Start-Sleep -Milliseconds 100
} while ([DateTime]::UtcNow -lt $deadline)
throw "The uninstaller did not show: $Text"
