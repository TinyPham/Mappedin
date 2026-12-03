param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$settingsCli = Join-Path $PSScriptRoot 'appSettingsCli.cjs'
$startupJson = & node.exe $settingsCli portal-startup
if ($LASTEXITCODE -ne 0) { throw 'Portal startup configuration is invalid.' }
$startup = $startupJson | ConvertFrom-Json
$portalOrigin = $startup.origin
$backendPort = $startup.internalPort
$portalPort = $startup.externalPort
$backendOrigin = "http://127.0.0.2:$backendPort"
$local = Join-Path $env:LOCALAPPDATA 'MappedinPortalLocal'
$launcher = Join-Path $local 'Start-PortalProduction.ps1'
$proxyDll = Join-Path $local 'proxy/bin/Debug/net10.0/LocalPortalProxy.dll'
$backendLog = Join-Path $local 'production-run-error.log'
$proxyLog = Join-Path $local 'portal-npm-proxy-error.log'
$curl = (Get-Command curl.exe).Source

function Test-PortalReady($Origin) {
    try {
        $body = & $curl --noproxy '*' --fail --silent --max-time 4 "$Origin/healthz"
        if ($LASTEXITCODE -ne 0) { return $false }
        $health = $body | ConvertFrom-Json
        return $health.status -eq 'ready' -and $health.mode -eq 'operational-production' -and
            $health.database -eq 'MappedIn3DModels' -and $health.portalV3 -eq $true
    } catch {
        return $false
    }
}

function Test-PortalAdmin($Origin, $ForwardedHost) {
    if ($ForwardedHost) {
        & $curl --noproxy '*' --fail --silent --max-time 4 --output NUL -H "Host: $ForwardedHost" -H 'X-Forwarded-Proto: https' "$Origin/admin"
    } else {
        & $curl --noproxy '*' --fail --silent --max-time 4 --output NUL "$Origin/admin"
    }
    return $LASTEXITCODE -eq 0
}

function Test-Listening($Address, $Port) {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        return $client.ConnectAsync($Address, $Port).Wait(300) -and $client.Connected
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Wait-PortalReady($Origin, $Process) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($Process -and $Process.HasExited) { return $false }
        if (Test-PortalReady $Origin) { return $true }
        Start-Sleep -Milliseconds 300
    } while ($watch.Elapsed.TotalSeconds -lt 30)
    return $false
}

function Start-ConfiguredBackend([switch]$Validate) {
    $profile = $startup.portalEnvironment
    $defaultAssets = Join-Path $env:LOCALAPPDATA 'MappedinPortal/ProductionAssets'
    $variables = @{
        PORTAL_OPERATIONAL_ENABLED = '1'
        PORTAL_DEPLOYMENT_TARGET = 'production'
        PORTAL_PRODUCTION_ACTIVATION = 'approved'
        PORTAL_DB_SERVER = '127.0.0.1'
        PORTAL_DB_USER = 'mappedin_portal_local'
        PORTAL_DB_TLS_SERVER_NAME = 'SSL_Self_Signed_Fallback'
        PORTAL_DB_TLS_CA_FILE = Join-Path $local 'sql-local.pem'
        PORTAL_ASSET_ROOT = $defaultAssets
        PORTAL_HTTPS_ORIGIN = $portalOrigin
        PORTAL_PORT = [string]$backendPort
    }
    foreach ($setting in $profile.PSObject.Properties) {
        $variables[$setting.Name] = [string]$setting.Value
    }
    if (!$variables.PORTAL_DEPLOYMENT_ID) {
        $marker = Join-Path $variables.PORTAL_ASSET_ROOT '.portal-deployment-id'
        $variables.PORTAL_DEPLOYMENT_ID = (Get-Content -LiteralPath $marker -Raw).Trim()
    }

    $variables.PORTAL_DB_PASSWORD = $env:PORTAL_DB_PASSWORD
    $variables.PORTAL_JWT_SECRET = $env:PORTAL_JWT_SECRET
    if (!$startup.hasSqlPassword -or !$startup.hasJwtSecret) {
        Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security')
        $storeFile = Join-Path $local 'production-runtime.dpapi.json'
        $stored = Get-Content -LiteralPath $storeFile -Raw | ConvertFrom-Json
        if (!$startup.hasSqlPassword) {
            $sqlCredential = [pscredential]::new($variables.PORTAL_DB_USER, (ConvertTo-SecureString $stored.sqlPassword))
            $variables.PORTAL_DB_PASSWORD = $sqlCredential.GetNetworkCredential().Password
        }
        if (!$startup.hasJwtSecret) {
            $jwtCredential = [pscredential]::new('portal', (ConvertTo-SecureString $stored.jwtSecret))
            $variables.PORTAL_JWT_SECRET = $jwtCredential.GetNetworkCredential().Password
        }
    }

    $previous = @{}
    $entry = Join-Path $PSScriptRoot 'portalOperational.mjs'
    $node = (Get-Command node.exe).Source
    try {
        foreach ($key in $variables.Keys) {
            $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
            [Environment]::SetEnvironmentVariable($key, $variables[$key], 'Process')
        }
        if ($Validate) {
            & $node $entry --check
            if ($LASTEXITCODE -ne 0) { throw 'Portal preflight failed.' }
            return
        }
        $startOptions = @{
            FilePath = $node
            ArgumentList = '"' + $entry + '"'
            WorkingDirectory = $repoRoot
            WindowStyle = 'Hidden'
            PassThru = $true
            RedirectStandardOutput = Join-Path $local 'production-run-out.log'
            RedirectStandardError = $backendLog
        }
        return Start-Process @startOptions
    } finally {
        foreach ($key in $previous.Keys) {
            [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
        }
    }
}

function Start-LocalProxy($Dotnet, $ProxyDll) {
    $settings = @{
        EMAP_LOCAL_PROXY_ORIGIN = $portalOrigin
        EMAP_LOCAL_PROXY_BACKEND_PORT = [string]$backendPort
        EMAP_LOCAL_PROXY_CERT_THUMBPRINT = $startup.certificateThumbprint
    }
    $previous = @{}
    try {
        if ($startup.useConfiguredProxy) {
            foreach ($key in $settings.Keys) {
                $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
                [Environment]::SetEnvironmentVariable($key, $settings[$key], 'Process')
            }
        }
        $startOptions = @{
            FilePath = $Dotnet
            ArgumentList = '"' + $ProxyDll + '"'
            WindowStyle = 'Hidden'
            PassThru = $true
            RedirectStandardOutput = Join-Path $local 'portal-npm-proxy-out.log'
            RedirectStandardError = $proxyLog
        }
        return Start-Process @startOptions
    } finally {
        foreach ($key in $previous.Keys) {
            [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
        }
    }
}
if ($CheckOnly) {
    if ($startup.useSharedPortalSettings) {
        Start-ConfiguredBackend -Validate
    } else {
        Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security')
        & $launcher -CheckOnly
    }
    return
}

$lock = [Threading.Mutex]::new($false, 'Local\MappedinPortalStartup')
$ownsLock = $false
$ready = $false
$backend = $null
$proxy = $null
try {
    try {
        $ownsLock = $lock.WaitOne([TimeSpan]::FromSeconds(60))
    } catch [Threading.AbandonedMutexException] {
        $ownsLock = $true
    }
    if (!$ownsLock) { throw 'Portal startup is already in progress.' }

    if ((Test-PortalReady $portalOrigin) -and (Test-PortalAdmin $portalOrigin)) {
        Write-Host "Portal V3 is already running at $portalOrigin/admin"
        return
    }

    if (!(Test-Listening '127.0.0.2' $backendPort)) {
        Write-Host 'Starting Portal V3 backend...'
        if ($startup.useSharedPortalSettings) {
            $backend = Start-ConfiguredBackend
        } else {
            if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Missing Production launcher: $launcher" }
            # npm can inherit the PowerShell 7 module path when launching Windows PowerShell.
            Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security')
            $backendId = & $launcher -Background
            $backend = Get-Process -Id $backendId -ErrorAction SilentlyContinue
        }
        if (!$backend) { throw "Portal backend exited during startup. See $backendLog" }
    }
    if (!(Wait-PortalReady $backendOrigin $backend)) {
        throw "Portal backend on port $backendPort is not ready. See $backendLog"
    }

    if (!(Test-PortalAdmin $backendOrigin ([uri]$portalOrigin).Authority)) {
        throw 'The running Portal backend does not accept the configured HTTPS origin. Restart that backend before retrying.'
    }

    if (!(Test-Listening '127.0.0.1' $portalPort)) {
        $dotnet = (Get-Command dotnet.exe).Source
        if ($startup.useConfiguredProxy) {
            $proxyProject = Join-Path $repoRoot 'tools/portal-proxy/LocalPortalProxy.csproj'
            $proxyOutput = Join-Path $local 'configured-proxy'
            & $dotnet build $proxyProject --nologo --output $proxyOutput | Out-Host
            if ($LASTEXITCODE -ne 0) { throw 'Configured HTTPS proxy build failed.' }
            $proxyDll = Join-Path $proxyOutput 'LocalPortalProxy.dll'
        }
        if (!(Test-Path -LiteralPath $proxyDll -PathType Leaf)) { throw "Missing HTTPS proxy: $proxyDll" }
        Write-Host 'Starting the HTTPS proxy...'
        $proxy = Start-LocalProxy $dotnet $proxyDll
    }
    $ready = (Wait-PortalReady $portalOrigin $proxy) -and (Test-PortalAdmin $portalOrigin)
    if (!$ready) { throw "The HTTPS Portal on port $portalPort is not ready. See $proxyLog" }
    Write-Host "Portal V3 is ready at $portalOrigin/admin"
} finally {
    if (!$ready) {
        foreach ($process in @($proxy, $backend)) {
            if ($process -and !$process.HasExited) { Stop-Process -InputObject $process -ErrorAction SilentlyContinue }
        }
    }
    if ($ownsLock) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
