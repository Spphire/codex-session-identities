param(
    [ValidateSet('Start','Stop')][string]$Action='Start',
    [string]$RemoteHost='codex-remote',
    [switch]$NoPause
)
$ErrorActionPreference='Stop'
try {
    if($Action -eq 'Start') {
        Write-Host 'Starting Codex remote network forwarding...'
        & (Join-Path $PSScriptRoot 'Start-RemoteNetworkForward.ps1') -RemoteHost $RemoteHost -CloudWebSocket
        # Verify real HTTPS traffic from the remote machine, not just SSH PIDs.
        $probe=@'
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -AssemblyName System.Net.Http
$failed=@()
foreach($kind in @('http_proxy','codex_cloud')) {
    $handler=New-Object Net.Http.HttpClientHandler
    $handler.UseProxy=($kind -eq 'http_proxy')
    if($handler.UseProxy){$handler.Proxy=New-Object Net.WebProxy('http://127.0.0.1:19091')}
    $client=New-Object Net.Http.HttpClient($handler)
    $client.Timeout=[TimeSpan]::FromSeconds(8)
    try {
        $url=if($kind -eq 'http_proxy'){'https://api.openai.com/v1/models'}else{'https://codex-cloud-backend.chatgpt.com/'}
        for($attempt=1;$attempt -le 3;$attempt++) {
            $response=$null
            try {
                if($kind -eq 'codex_cloud' -and '127.0.0.1' -notin @([Net.Dns]::GetHostAddresses('codex-cloud-backend.chatgpt.com') | ForEach-Object IPAddressToString)) {
                    throw 'Cloud hostname does not resolve to the remote tunnel (127.0.0.1).'
                }
                $response=$client.GetAsync($url).GetAwaiter().GetResult()
                $status=[int]$response.StatusCode
                if($status -lt 200 -or $status -ge 500){throw "Unexpected HTTP status: $status"}
                [pscustomobject]@{probe=$kind;status=$status;attempt=$attempt}|ConvertTo-Json -Compress
                break
            } catch {
                $detail=$_.Exception.GetBaseException().Message
                [pscustomobject]@{probe=$kind;attempt=$attempt;error=$detail}|ConvertTo-Json -Compress
                if($attempt -eq 3){$failed+=$kind}else{Start-Sleep -Seconds 1}
            } finally {
                if($response){$response.Dispose()}
            }
        }
    } finally {
        $client.Dispose()
    }
}
if($failed.Count){Write-Output ('Failed routes: '+($failed -join ', '));exit 2}
'@
        $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probe))
        & ssh.exe -o BatchMode=yes -o ConnectTimeout=8 $RemoteHost powershell -NoProfile -EncodedCommand $encoded
        if($LASTEXITCODE -eq 2){throw 'One or more network routes failed. See the failed route and error above.'}
        if($LASTEXITCODE -ne 0){throw "Could not run verification on Codex remote (SSH exit $LASTEXITCODE)."}
        Write-Host 'SUCCESS: HTTP proxy and Codex cloud forwarding are connected.' -ForegroundColor Green
    } else {
        Write-Host 'Stopping Codex remote network forwarding...'
        & (Join-Path $PSScriptRoot 'Stop-RemoteNetworkForward.ps1') -RemoteHost $RemoteHost -CloudWebSocket
        Write-Host 'SUCCESS: forwarding stopped and its remote hosts entry removed.' -ForegroundColor Green
    }
    if(!$NoPause){[void](Read-Host 'Press Enter to close')}
} catch {
    Write-Host ('FAILED: '+$_.Exception.Message) -ForegroundColor Red
    if(!$NoPause){[void](Read-Host 'Press Enter to close')}
    exit 1
}
