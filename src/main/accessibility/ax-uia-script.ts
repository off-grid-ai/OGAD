/**
 * PowerShell + Windows UI Automation scripts - the Windows analogue of the macOS
 * Swift `text-extractor` helper for the accessibility rail. UIA is the OS
 * accessibility API (System.Windows.Automation), so a normal chat model can drive
 * an app by element LABEL with no grounder, exactly like the mac AX rail. Uses
 * PowerShell (no compiled binary), mirroring the Windows semantic rail.
 *
 * Pure string builders, kept Electron-free and unit-tested for the CONTRACT the TS
 * side parses (parseAxElements): a `[WINDOW_TITLE] <title>` line, then one compact
 * JSON object per interactive element - {role,label,value,x,y,w,h,press,enabled}.
 * Coordinates are UIA BoundingRectangle in PHYSICAL screen pixels, which is the
 * space the nut.js actuator uses on Windows - so NO DIP scaling is applied here
 * (unlike the vision rail, whose screenshot is in DIP).
 */

/** Single-quote a value for a PowerShell string literal (embedded quotes doubled).
 *  This is the injection boundary: an app name is only ever a quoted literal. */
export function psQuote(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** What this rail calls a running app: its product, else its process. Windows' own apps all carry one product name, and so
 *  do the Office apps, so those go by the description Task Manager shows (Notepad, Microsoft Excel). */
const APP_NAME_FUNCTION = `
function AppName($process) {
  $name = $process.ProcessName
  try {
    $info = $process.MainModule.FileVersionInfo
    if ($info.ProductName) { $name = $info.ProductName }
    if ($info.FileDescription -and $name -match '^Microsoft\\S* (Windows\\S* Operating System|Office)') {
      $name = $info.FileDescription
    }
  } catch {}
  $name
}`.trim()

/** The name of the app with this process id, as UIA_APPS_SCRIPT lists it. */
export function uiaAppNameScript(processId: number): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
${APP_NAME_FUNCTION}
$process = Get-Process -Id ${Math.trunc(processId)}
if ($process) { Write-Output (AppName $process) }
`.trim()
}

/** `--apps`: one display name per line for every app that owns a foreground window. */
export const UIA_APPS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
${APP_NAME_FUNCTION}
$seen = @{}
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object {
  $name = AppName $_
  if ($name -and -not $seen.ContainsKey($name)) { $seen[$name] = $true; Write-Output $name }
}
`.trim()

/** Finds the target app's windowed process: the one with exactly this name, else one whose process name or window title
 *  holds it - shared by the elements + activate scripts. */
function targetProcessClause(appName: string): string {
  return `${APP_NAME_FUNCTION}
$target = ${psQuote(appName)}
$windowed = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })
$proc = $windowed | Where-Object { $_.ProcessName -eq $target -or (AppName $_) -eq $target } | Select-Object -First 1
if (-not $proc) {
  $proc = $windowed | Where-Object {
    $_.ProcessName -like ('*' + $target + '*') -or $_.MainWindowTitle -like ('*' + $target + '*')
  } | Select-Object -First 1
}`
}

/** `--elements <app>`: walk one app's UIA control tree and emit the ax-elements
 *  contract. Fail-closed: any error emits nothing, so parseAxElements returns an
 *  empty snapshot and the router falls through to the vision rail. */
export function uiaElementsScript(appName: string): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
${targetProcessClause(appName)}
if (-not $proc) { exit }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
if (-not $root) { exit }
Write-Output ('[WINDOW_TITLE] ' + $root.Current.Name)
$wr = $root.Current.BoundingRectangle
$windowContext = [ordered]@{
  pid=$proc.Id; process=$proc.ProcessName; windowId=([string]$proc.MainWindowHandle);
  windowX=[int]$wr.X; windowY=[int]$wr.Y; windowW=[int]$wr.Width; windowH=[int]$wr.Height; revision=0
}
Write-Output ('[WINDOW_CONTEXT] ' + ($windowContext | ConvertTo-Json -Compress))
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$stack = New-Object System.Collections.Stack
$stack.Push($root)
$count = 0
while ($stack.Count -gt 0 -and $count -lt 400) {
  $el = $stack.Pop()
  try {
    $c = $el.Current
    $r = $c.BoundingRectangle
    if (-not $c.IsOffscreen -and $r.Width -ge 3 -and $r.Height -ge 3) {
      $role = ($c.ControlType.ProgrammaticName -replace 'ControlType\\.','')
      $press = $false
      try { $press = ($el.GetSupportedPatterns() -contains [System.Windows.Automation.InvokePattern]::Pattern) } catch {}
      $val = ''
      try {
        if (-not $c.IsPassword) {
          $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          if ($vp) { $val = $vp.Current.Value }
        }
      } catch {}
      $checked = $null
      try {
        $tp = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        if ($tp) { $checked = ($tp.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) }
      } catch {}
      $selected = $null
      try {
        $sp = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        if ($sp) { $selected = $sp.Current.IsSelected }
      } catch {}
      $hasPopup = $false
      try {
        $ep = $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
        if ($ep) { $hasPopup = ($ep.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::LeafNode) }
      } catch {}
      $obj = [ordered]@{ role=$role; label=$c.Name; value=$val; x=[int]$r.X; y=[int]$r.Y; w=[int]$r.Width; h=[int]$r.Height; press=$press; enabled=$c.IsEnabled; focused=$c.HasKeyboardFocus; checked=$checked; selected=$selected; hasPopup=$hasPopup }
      Write-Output ($obj | ConvertTo-Json -Compress)
      $count++
    }
  } catch {}
  try {
    $child = $walker.GetFirstChild($el)
    while ($child) { $stack.Push($child); $child = $walker.GetNextSibling($child) }
  } catch {}
}
`.trim()
}

/** Bring the target app's window to the foreground so synthetic clicks land on it -
 *  the `open -a` equivalent (SW_RESTORE + SetForegroundWindow). Best-effort. */
export function uiaActivateScript(appName: string): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
${targetProcessClause(appName)}
if ($proc) {
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OffGridFg {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
'@
  [OffGridFg]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null
  [OffGridFg]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
}
`.trim()
}
