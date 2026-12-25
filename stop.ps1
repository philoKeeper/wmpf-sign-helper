# Stop the helper started from this folder (ASCII only so Windows PowerShell 5.1 reads it safely).
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$runtimePrefix = Join-Path $root 'runtime'
$killed = 0
Get-CimInstance Win32_Process | ForEach-Object {
    $cmd = $_.CommandLine
    $exe = $_.ExecutablePath
    if (-not $cmd -or -not $exe) { return }
    # Only processes whose executable lives in this folder's bundled runtime.
    if (-not $exe.StartsWith($runtimePrefix, [System.StringComparison]::OrdinalIgnoreCase)) { return }
    $name = $_.Name
    if ($name -ine 'node.exe' -and $name -ine 'python.exe') { return }
    if ($cmd -notmatch 'server\.mjs|wmpf_watch\.py') { return }
    Write-Host ('  stop pid ' + $_.ProcessId + '  ' + $name)
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    $killed++
}
if ($killed -eq 0) { Write-Host '  nothing to stop (helper is not running from this folder).' }
