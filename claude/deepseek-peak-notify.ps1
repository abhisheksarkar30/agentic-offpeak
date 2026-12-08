# Windows toast notification on DeepSeek peak-pricing on/off transitions
# (same window as deepseek-peak-guard.sh, deepseek-auto-toggle.cjs and the
# OpenCode plugin's schedule.js: 01:00-04:00 and 06:00-10:00 UTC, Mon-Fri;
# effective 2026-08-16). This is one of several copies of that rule (schedule.js,
# the bash guard, deepseek-auto-toggle.cjs, now this) -- schedule.js carries the
# canonical list; keep them in sync by hand if the schedule ever changes.
#
# Not a Claude Code hook: nothing here reacts to a session event, so it is
# not wired into hooks.json. It is meant to run on a timer (Task Scheduler)
# independent of whether Claude Code is even open, so the notification still
# fires while you're away from the terminal.
#
# Register it through the sibling launcher, never as a powershell.exe action --
# see deepseek-peak-notify.vbs for why that flashes a console window:
#   (cmd.exe) schtasks /create /tn DeepSeekPeakNotify /sc minute /mo 5 /f ^
#     /tr "wscript.exe //B //Nologo \"<path-to-agentic-offpeak>\claude\deepseek-peak-notify.vbs\""
#
# State is remembered in a dotfile next to the other DeepSeek toggle state
# (.provider-override, .deepseek-env.json) so a run that finds no change
# stays silent, and the very first run only primes that file rather than
# firing a notification for a transition nobody witnessed.

$configDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME ".claude" }
$stateFile = Join-Path $configDir ".deepseek-peak-state"

function Test-DeepSeekPeak {
    $now = [DateTime]::UtcNow
    $dow = [int]$now.DayOfWeek # 0=Sunday .. 6=Saturday
    if ($dow -eq 0 -or $dow -eq 6) { return $false }
    $h = $now.Hour
    return (($h -ge 1 -and $h -lt 4) -or ($h -ge 6 -and $h -lt 10))
}

$state = if (Test-DeepSeekPeak) { "peak" } else { "offpeak" }
$isFirstRun = -not (Test-Path $stateFile)
$prev = if ($isFirstRun) { $null } else { "$(Get-Content $stateFile -Raw)".Trim() }

New-Item -ItemType Directory -Force -Path $configDir | Out-Null

if ($isFirstRun -or -not $prev) {
    Set-Content -Path $stateFile -Value $state -NoNewline
    return
}

if ($prev -eq $state) { return }

if ($state -eq "peak") {
    $title = "DeepSeek peak pricing: ON"
    $text  = "2x rate now in effect (01:00-04:00 / 06:00-10:00 UTC, Mon-Fri)."
} else {
    $title = "DeepSeek peak pricing: OFF"
    $text  = "Off-peak rate resumed."
}

# A real WinRT toast, not NotifyIcon.ShowBalloonTip: a balloon is bound to the
# tray icon and vanishes from Notification Center the moment the icon is
# disposed, so it never lands in history. A toast persists there (~3 days) even
# if never clicked. The AppId is PowerShell's own registered AUMID -- an
# unregistered id makes Windows silently drop the toast.
# State is written only after Show() succeeds so a failed toast is retried next run.
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
try {
    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $safeTitle = [System.Security.SecurityElement]::Escape($title)
    $safeText  = [System.Security.SecurityElement]::Escape($text)
    $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$safeTitle</text><text>$safeText</text></binding></visual></toast>")
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
    Set-Content -Path $stateFile -Value $state -NoNewline
} catch { }
