param([string]$RemoteHost='codex-remote',[int]$ProxyPort=19091,[string]$NodeExecutable=(Join-Path $PSScriptRoot 'node.exe'),[switch]$CloudWebSocket)
$ErrorActionPreference='Stop'
$proxyScript=Join-Path $PSScriptRoot 'local-connect-proxy.mjs';if(!(Test-Path -LiteralPath $proxyScript)){throw 'local-connect-proxy.mjs is missing'}
$ssh=(Get-Command ssh.exe -ErrorAction Stop).Source
$proxy=Get-CimInstance Win32_Process|Where-Object {$_.Name -eq 'node.exe' -and $_.CommandLine -match ('local-connect-proxy\.mjs"?\s+'+[regex]::Escape([string]$ProxyPort)+'(?:\s|$)')}|Select-Object -First 1
if(!$proxy){$proxyProcess=Start-Process -FilePath $NodeExecutable -ArgumentList @($proxyScript,[string]$ProxyPort) -WindowStyle Hidden -PassThru;$proxy=$proxyProcess}
$forward=Get-CimInstance Win32_Process|Where-Object {$_.Name -eq 'ssh.exe' -and $_.CommandLine -like ('*-R 127.0.0.1:'+ $ProxyPort + '*') -and $_.CommandLine -like ('*'+$RemoteHost+'*')}|Select-Object -First 1
if(!$forward){$forwardProcess=Start-Process -FilePath $ssh -ArgumentList @('-N','-T','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3','-R',('127.0.0.1:{0}:127.0.0.1:{0}' -f $ProxyPort),$RemoteHost) -WindowStyle Hidden -PassThru;$forward=$forwardProcess}
Start-Sleep -Milliseconds 500
if($CloudWebSocket){
    # This Desktop release's public durable WebSocket ignores HTTP/Chromium
    # proxies. Preserve its TLS hostname and tunnel only this destination.
    $cloudRoute='127.0.0.1:443:codex-cloud-backend.chatgpt.com:443'
    $cloud=Get-CimInstance Win32_Process|Where-Object {$_.Name -eq 'ssh.exe' -and $_.CommandLine -like ('*'+$cloudRoute+'*') -and $_.CommandLine -like ('*'+$RemoteHost+'*')}|Select-Object -First 1
    if(!$cloud){
        $cloud=Start-Process -FilePath $ssh -ArgumentList @('-N','-T','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3','-R',$cloudRoute,$RemoteHost) -WindowStyle Hidden -PassThru
        Start-Sleep -Milliseconds 1000
        if($cloud.HasExited){throw 'Cloud WebSocket forward failed; remote port 443 may already be occupied'}
    }
    $remoteScript=@'
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$p=Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
$c=[IO.File]::ReadAllText($p)
$entry='127.0.0.1 codex-cloud-backend.chatgpt.com # codex-local-network-forward'
if($c -notmatch '(?m)^'+[regex]::Escape($entry)+'\r?$'){
    if($c -match '(?im)^\s*[^#\r\n]+\s+codex-cloud-backend\.chatgpt\.com(?:\s|$)'){throw 'Existing cloud hostname override requires review'}
    Copy-Item -LiteralPath $p -Destination ($p+'.codex-forward-'+(Get-Date -Format yyyyMMddHHmmss)+'.bak')
    [IO.File]::AppendAllText($p,"`r`n"+$entry+"`r`n",[Text.Encoding]::ASCII)
    Clear-DnsClientCache
}
'@
    $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($remoteScript))
    & $ssh -o BatchMode=yes $RemoteHost powershell -NoProfile -EncodedCommand $encoded
    if($LASTEXITCODE -ne 0){throw 'Cloud hostname setup failed; remote SSH user must be an administrator'}
}
[pscustomobject]@{proxyPid=$(if($proxy.ProcessId){[int]$proxy.ProcessId}else{[int]$proxy.Id});sshPid=$(if($forward.ProcessId){[int]$forward.ProcessId}else{[int]$forward.Id});cloudWebSocket=[bool]$CloudWebSocket;proxyUrl=('http://127.0.0.1:'+ $ProxyPort);remote=$RemoteHost}|ConvertTo-Json -Compress
