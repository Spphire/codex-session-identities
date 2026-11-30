param([int]$ProxyPort=19091,[string]$RemoteHost='codex-remote',[switch]$CloudWebSocket)
$ErrorActionPreference='Stop'
if($CloudWebSocket){
    # Remove our exact hosts entry before stopping its listener. Keep unrelated
    # user entries intact, including any concurrent hosts-file edits.
    $remoteScript=@'
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$p=Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
$c=[IO.File]::ReadAllText($p)
$updated=[regex]::Replace($c,'(?m)^127\.0\.0\.1 codex-cloud-backend\.chatgpt\.com # codex-local-network-forward\r?\n?','')
if($updated -ne $c){[IO.File]::WriteAllText($p,$updated,(New-Object Text.UTF8Encoding($false)));Clear-DnsClientCache}
'@
    $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($remoteScript))
    & ssh.exe -o BatchMode=yes $RemoteHost powershell -NoProfile -EncodedCommand $encoded
    if($LASTEXITCODE -ne 0){throw 'Cloud hostname cleanup failed; tunnel left running'}
    $cloudTargets=Get-CimInstance Win32_Process|Where-Object {$_.Name -eq 'ssh.exe' -and $_.CommandLine -like '*127.0.0.1:443:codex-cloud-backend.chatgpt.com:443*' -and $_.CommandLine -like ('*'+$RemoteHost+'*')}
    foreach($target in $cloudTargets){Stop-Process -Id $target.ProcessId -Force}
}
$targets=Get-CimInstance Win32_Process|Where-Object {($_.Name -eq 'node.exe' -and $_.CommandLine -match ('local-connect-proxy\.mjs"?\s+'+[regex]::Escape([string]$ProxyPort)+'(?:\s|$)')) -or ($_.Name -eq 'ssh.exe' -and $_.CommandLine -like ('*-R 127.0.0.1:'+ $ProxyPort + '*') -and $_.CommandLine -like ('*'+$RemoteHost+'*'))}
foreach($target in $targets){$current=Get-CimInstance Win32_Process -Filter ('ProcessId='+$target.ProcessId);if($current -and $current.CreationDate -eq $target.CreationDate -and $current.ExecutablePath -eq $target.ExecutablePath){Stop-Process -Id $target.ProcessId -Force}}
[pscustomobject]@{stopped=@($targets.ProcessId)}|ConvertTo-Json -Compress
