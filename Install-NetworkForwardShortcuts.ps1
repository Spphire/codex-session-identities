param([string]$DesktopDirectory=[Environment]::GetFolderPath('Desktop'))
$ErrorActionPreference='Stop'
$control=Join-Path $PSScriptRoot 'Control-RemoteNetworkForward.ps1'
if(!(Test-Path -LiteralPath $control)){throw 'Network forwarding control script is missing'}
$shell=New-Object -ComObject WScript.Shell
foreach($action in @('Start','Stop')) {
    $name=if($action -eq 'Start'){'Codex remote 开启网络中转.lnk'}else{'Codex remote 关闭网络中转.lnk'}
    $link=$shell.CreateShortcut((Join-Path $DesktopDirectory $name))
    $link.TargetPath=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments='-NoProfile -ExecutionPolicy Bypass -File "'+$control+'" -Action '+$action
    $link.WorkingDirectory=$PSScriptRoot
    $link.Description=if($action -eq 'Start'){'Start and verify Codex remote HTTP and Codex cloud forwarding'}else{'Stop Codex remote forwarding and remove its hosts override'}
    $link.IconLocation=(Join-Path $env:SystemRoot 'System32\shell32.dll')+$(if($action -eq 'Start'){',13'}else{',131'})
    $link.Save()
    Write-Output (Join-Path $DesktopDirectory $name)
}
