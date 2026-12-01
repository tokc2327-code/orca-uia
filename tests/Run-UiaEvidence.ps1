[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('V-00','V-A1','V-A2','V-B1','V-B2','V-C1','V-C2','V-C3','V-D1','V-R1','V-E1')]
    [string]$Case,

    [Parameter(Mandatory = $true)]
    [string]$OutDir,

    [switch]$AllowLivePointerWrite
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$outRoot = [System.IO.Path]::GetFullPath($OutDir)
$caseDir = Join-Path $outRoot ("cases\" + $Case)
$artifactsDir = Join-Path $caseDir 'artifacts'
$baselineDir = Join-Path $outRoot 'baseline'
$buildDir = Join-Path $outRoot 'build'

New-Item -ItemType Directory -Force -Path $outRoot, $caseDir, $artifactsDir, $baselineDir, $buildDir | Out-Null

$swTotal = [System.Diagnostics.Stopwatch]::StartNew()
$startedAt = [DateTimeOffset]::Now.ToString('o')
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$logLines = New-Object System.Collections.Generic.List[string]
$assertions = New-Object System.Collections.Generic.List[object]
$notes = New-Object System.Collections.Generic.List[string]

function Write-Utf8([string]$path, [string]$text) {
    $parent = Split-Path -Path $path -Parent
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    [System.IO.File]::WriteAllText($path, $text, $utf8NoBom)
}

function Log-Line([string]$msg) {
    $line = "[{0}] {1}" -f ([DateTimeOffset]::Now.ToString('o')), $msg
    $logLines.Add($line)
    Write-Host $line
}

function Add-Assertion([string]$id, [string]$desc, [string]$expected, [string]$actual, [bool]$ok, [string]$evidence) {
    $assertions.Add([ordered]@{
        id       = $id
        desc     = $desc
        expected = $expected
        actual   = $actual
        ok       = $ok
        evidence = $evidence
    })
    $tag = if ($ok) { 'PASS' } else { 'FAIL' }
    Log-Line "$tag [$id] $desc | expected=$expected actual=$actual ($evidence)"
}

function Get-FileSha256Lower([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
}

# --- Freeze candidate baseline (read-only) ----------------------------------
$gitHead = (& git -C $repoRoot rev-parse HEAD 2>$null | Out-String).Trim()
$gitBranch = (& git -C $repoRoot rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
$gitPorcelain = (& git -C $repoRoot status --porcelain=v1 2>$null)
$gitStatusText = ($gitPorcelain -join "`n")
$gitDirty = [bool]$gitStatusText

$csprojPath = Join-Path $repoRoot 'src\OrcaUia.csproj'
$csprojText = Get-Content -LiteralPath $csprojPath -Raw
$projVerMatch = [regex]::Match($csprojText, '<Version>([^<]+)</Version>')
$projectVersion = if ($projVerMatch.Success) { $projVerMatch.Groups[1].Value } else { '' }

$excludeDirs = @('.git', 'bin', 'obj', '.vs', 'node_modules', 'evidence', 'tmp')
$srcFiles = Get-ChildItem -LiteralPath $repoRoot -Recurse -File -Force |
    Where-Object {
        $rel = $_.FullName.Substring($repoRoot.Length).TrimStart('\', '/')
        $parts = $rel -split '[\\/]'
        -not ($parts | Where-Object { $excludeDirs -contains $_ })
    } | Sort-Object FullName

$manifestLines = New-Object System.Collections.Generic.List[string]
foreach ($f in $srcFiles) {
    $rel = $f.FullName.Substring($repoRoot.Length).TrimStart('\', '/') -replace '\\', '/'
    $h = Get-FileSha256Lower $f.FullName
    $manifestLines.Add(("{0}  {1}  {2}" -f $h, $f.Length, $rel))
}
$manifestPath = Join-Path $baselineDir 'source-manifest.sha256'
Write-Utf8 $manifestPath (($manifestLines -join "`n") + "`n")
$manifestSha = Get-FileSha256Lower $manifestPath
Write-Utf8 (Join-Path $baselineDir 'git-status.txt') ($gitStatusText + $(if ($gitStatusText) { "`n" } else { '' }))
Write-Utf8 (Join-Path $baselineDir 'git-head.txt') ("branch: $gitBranch`nHEAD: $gitHead`n")

$dotnetVer = (& dotnet --version 2>&1 | Out-String).Trim()
$envLines = @(
    "timestamp_local: $startedAt",
    "computer: $env:COMPUTERNAME",
    "os: $([System.Runtime.InteropServices.RuntimeInformation]::OSDescription)",
    "pwsh: $($PSVersionTable.PSVersion)",
    "dotnet: $dotnetVer",
    "repo_root: $repoRoot",
    "git_branch: $gitBranch",
    "git_head: $gitHead",
    "git_dirty: $gitDirty",
    "project_version: $projectVersion",
    "manifest_sha256: $manifestSha"
)
Write-Utf8 (Join-Path $outRoot 'env.txt') (($envLines -join "`n") + "`n")

# --- Release build helper ---------------------------------------------------
$releaseExe = Join-Path $repoRoot 'src\bin\Release\net8.0-windows\orca-uia.exe'
$releaseDll = Join-Path $repoRoot 'src\bin\Release\net8.0-windows\orca-uia.dll'
$buildLogPath = Join-Path $buildDir 'build.log'

function Ensure-ReleaseBuild([bool]$forceBuild) {
    if ($forceBuild -or -not (Test-Path -LiteralPath $releaseExe)) {
        Log-Line "Running dotnet build -c Release..."
        $dotnetInfo = (& dotnet --info 2>&1 | Out-String)
        Write-Utf8 (Join-Path $buildDir 'dotnet-info.txt') $dotnetInfo
        $buildOut = (& dotnet build $csprojPath -c Release 2>&1 | Out-String)
        $buildExit = $LASTEXITCODE
        Write-Utf8 $buildLogPath $buildOut
        if ($buildExit -ne 0) {
            throw "dotnet build -c Release failed with exit code $buildExit"
        }
    }
    $exeHash = Get-FileSha256Lower $releaseExe
    $dllHash = Get-FileSha256Lower $releaseDll
    Write-Utf8 (Join-Path $buildDir 'artifact-sha256.txt') "exe=$exeHash`ndll=$dllHash`n"
    return @{
        exe = $releaseExe
        dll = $releaseDll
        exe_sha256 = $exeHash
        dll_sha256 = $dllHash
        build_label = "release|$releaseExe|$exeHash"
    }
}

# --- MCP Client & Fixture Helpers -------------------------------------------
$rawRequests = New-Object System.Collections.Generic.List[object]
$rawResponses = New-Object System.Collections.Generic.List[object]
$rawResponseLines = New-Object System.Collections.Generic.List[string]
$managedProcs = New-Object System.Collections.Generic.List[System.Diagnostics.Process]

function Start-McpClient([string]$exePath, [hashtable]$envOverrides = $null) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exePath
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = $utf8NoBom
    $psi.StandardErrorEncoding = $utf8NoBom
    $psi.CreateNoWindow = $true
    if ($envOverrides) {
        foreach ($k in $envOverrides.Keys) {
            $psi.EnvironmentVariables[$k] = [string]$envOverrides[$k]
        }
    }
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    $managedProcs.Add($p)
    return [pscustomobject]@{
        Proc = $p
        NextId = 1
        ClientTag = ("mcp_" + $p.Id)
    }
}

function Send-McpRpc($client, [string]$method, $paramsObj) {
    $id = $client.NextId
    $client.NextId = $id + 1
    $req = [ordered]@{
        jsonrpc = '2.0'
        id = $id
        method = $method
        params = $paramsObj
    }
    $reqJson = ($req | ConvertTo-Json -Depth 20 -Compress)
    $rawRequests.Add([ordered]@{ seq = ($rawRequests.Count + 1); client = $client.ClientTag; raw = ($reqJson | ConvertFrom-Json -Depth 20) })
    $client.Proc.StandardInput.WriteLine($reqJson)
    $client.Proc.StandardInput.Flush()

    while ($true) {
        $line = $client.Proc.StandardOutput.ReadLine()
        if ($null -eq $line) {
            $errOut = $client.Proc.StandardError.ReadToEnd()
            throw "MCP server exited prematurely while waiting for $method (stderr=$errOut)"
        }
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parsed = $line | ConvertFrom-Json -Depth 30
        if ($null -ne $parsed.id -and [int]$parsed.id -eq $id) {
            $rawResponses.Add([ordered]@{ seq = ($rawResponses.Count + 1); client = $client.ClientTag; raw = $parsed })
            $rawResponseLines.Add($line)
            return $parsed
        }
    }
}

function Send-McpNotification($client, [string]$method, $paramsObj = $null) {
    $req = [ordered]@{ jsonrpc = '2.0'; method = $method }
    if ($null -ne $paramsObj) { $req.params = $paramsObj }
    $reqJson = ($req | ConvertTo-Json -Depth 10 -Compress)
    $rawRequests.Add([ordered]@{ seq = ($rawRequests.Count + 1); client = $client.ClientTag; raw = ($reqJson | ConvertFrom-Json -Depth 10) })
    $client.Proc.StandardInput.WriteLine($reqJson)
    $client.Proc.StandardInput.Flush()
}

function Initialize-Mcp($client, [string]$protocolVersion = '2025-03-26') {
    $init = Send-McpRpc $client 'initialize' @{
        protocolVersion = $protocolVersion
        capabilities = @{}
        clientInfo = @{ name = 'Run-UiaEvidence'; version = '1.0' }
    }
    Send-McpNotification $client 'notifications/initialized'
    return $init
}

function Call-McpTool($client, [string]$toolName, $argsObj = $null) {
    if ($null -eq $argsObj) { $argsObj = @{} }
    $resp = Send-McpRpc $client 'tools/call' @{
        name = $toolName
        arguments = $argsObj
    }
    $res = $resp.result
    $text = if ($res -and $res.content -and $res.content.Count -gt 0) { [string]$res.content[0].text } else { '' }
    $parsedJson = $null
    if ($text -and ($text.TrimStart().StartsWith('{') -or $text.TrimStart().StartsWith('['))) {
        try { $parsedJson = $text | ConvertFrom-Json -Depth 30 } catch {}
    }
    return [pscustomobject]@{
        Seq = $rawResponses.Count
        RawLine = $rawResponseLines[$rawResponseLines.Count - 1]
        Raw = $resp
        Result = $res
        IsError = [bool]($res -and $res.isError)
        Text = $text
        Json = $parsedJson
        Structured = if ($res) { $res.structuredContent } else { $null }
    }
}

function Stop-ProcSafe($p) {
    if ($null -eq $p) { return }
    try {
        if (-not $p.HasExited) {
            try { $p.StandardInput.Close() } catch {}
            if (-not $p.WaitForExit(1500)) {
                $p.Kill($true)
                [void]$p.WaitForExit(1500)
            }
        }
    } catch {}
}

function Start-FixtureProc([string]$scriptPath, [string]$title) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'pwsh'
    $psi.Arguments = "-NoProfile -File `"$scriptPath`" -Title `"$title`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = $utf8NoBom
    $psi.StandardErrorEncoding = $utf8NoBom
    $psi.CreateNoWindow = $true
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    $managedProcs.Add($p)

    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    while ([DateTime]::UtcNow -lt $deadline) {
        $line = $p.StandardOutput.ReadLine()
        if ($null -eq $line) {
            $err = $p.StandardError.ReadToEnd()
            throw "Fixture $scriptPath exited before READY: $err"
        }
        if ($line.StartsWith('READY:')) {
            $payload = $line.Substring(6).Trim()
            $info = if ($payload.StartsWith('{')) { $payload | ConvertFrom-Json -Depth 10 } else { [pscustomobject]@{ raw = $payload; pid = $p.Id } }
            return [pscustomobject]@{ Proc = $p; Info = $info }
        }
    }
    throw "Fixture $scriptPath timed out waiting for READY"
}

function Send-FixtureCmd($fix, [string]$cmd, [string]$expectPrefix = $null) {
    $fix.Proc.StandardInput.WriteLine($cmd)
    $fix.Proc.StandardInput.Flush()
    if (-not $expectPrefix) { return $null }
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ([DateTime]::UtcNow -lt $deadline) {
        $line = $fix.Proc.StandardOutput.ReadLine()
        if ($null -eq $line) { throw "Fixture exited waiting for $expectPrefix" }
        if ($line.StartsWith($expectPrefix)) { return $line.Substring($expectPrefix.Length) }
    }
    throw "Fixture timed out waiting for $expectPrefix"
}

# --- Case Execution ---------------------------------------------------------
$status = 'pass'
$exitCode = 0
$buildMeta = $null
$origSpeedCaptured = $false
$origSpeed = $null
$origRegSpeed = $null
$pointerWriteAttempted = $false
$pointerEvidence = $null
$evidenceFixtureScript = Join-Path $PSScriptRoot 'fixtures\evidence-fixture.ps1'
$ridFixtureScript = Join-Path $PSScriptRoot 'fixtures\runtimeid-conflict-fixture.ps1'
$wpfFixtureScript = Join-Path $PSScriptRoot 'fixtures\wpf-slider-fixture.ps1'

try {
    $buildMeta = Ensure-ReleaseBuild ($Case -eq 'V-00')
    Log-Line "Case=$Case Candidate=$($buildMeta.build_label)"

    switch ($Case) {
        'V-00' {
            $mcp = Start-McpClient $buildMeta.exe
            $init = Initialize-Mcp $mcp
            $toolsResp = Send-McpRpc $mcp 'tools/list' @{}

            # Verify assembly metadata embedded in Release build against compiled src files
            $asm = [System.Reflection.Assembly]::LoadFrom($buildMeta.dll)
            $asmMeta = @{}
            foreach ($attr in $asm.GetCustomAttributes([System.Reflection.AssemblyMetadataAttribute], $false)) {
                $asmMeta[$attr.Key] = $attr.Value
            }
            $verAttr = $asm.GetCustomAttributes([System.Reflection.AssemblyInformationalVersionAttribute], $false) | Select-Object -First 1
            $initVer = [string]$init.result.serverInfo.version
            Add-Assertion 'V-00.1' 'Release serverInfo.version is 0.7.0 and matches csproj <Version> and assembly InformationalVersion' "0.7.0 (csproj=$projectVersion)" "$initVer / $($verAttr.InformationalVersion)" ($projectVersion -eq '0.7.0' -and $initVer -eq '0.7.0' -and $verAttr.InformationalVersion -eq '0.7.0') "cases/V-00/response.json#1"

            $toolNames = @($toolsResp.result.tools | ForEach-Object { [string]$_.name } | Sort-Object)
            $expectedTools = @('app_act','app_attach','app_cdp','app_events','app_launch','app_shot','app_snapshot','app_wait','app_warmup','app_window')
            $toolsOk = ($toolNames.Count -eq 10) -and (($toolNames -join ',') -eq ($expectedTools -join ','))
            Add-Assertion 'V-00.2' 'tools/list returns exactly the 10 expected tools' ($expectedTools -join ',') ($toolNames -join ',') $toolsOk "cases/V-00/response.json#2"

            # Verify each embedded source file hash matches the frozen candidate source-manifest.sha256
            $manifestMap = @{}
            foreach ($ml in $manifestLines) {
                $parts = $ml -split '\s+', 3
                if ($parts.Count -eq 3) { $manifestMap[$parts[2]] = $parts[0] }
            }
            $hashMatches = $true
            $hashDetails = @()
            foreach ($pair in ($asmMeta['OrcaUiaSrcFileHashes'] -split '\|')) {
                $kv = $pair -split '=', 2
                if ($kv.Count -eq 2) {
                    $relSrc = 'src/' + $kv[0]
                    $embedded = $kv[1].ToLowerInvariant()
                    $expectedH = $manifestMap[$relSrc]
                    if ($embedded -ne $expectedH) { $hashMatches = $false }
                    $hashDetails += "$relSrc`:$($embedded -eq $expectedH)"
                }
            }
            $dirtyOk = ($asmMeta['OrcaUiaGitDirty'] -eq $gitDirty.ToString().ToLowerInvariant()) -and ($asmMeta['OrcaUiaGitHead'] -eq $gitHead)
            Add-Assertion 'V-00.3' 'Release build fingerprint traces directly to candidate source manifest and dirty state' "config=Release,dirty=$($gitDirty.ToString().ToLowerInvariant()),allHashesMatch=true" "config=$($asmMeta['OrcaUiaBuildConfig']),dirty=$($asmMeta['OrcaUiaGitDirty']),match=$hashMatches ($($hashDetails -join ';'))" ($hashMatches -and $dirtyOk -and $asmMeta['OrcaUiaBuildConfig'] -eq 'Release') "build/artifact-sha256.txt"
        }

        'V-A1' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VA1'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp '2025-03-26')
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })

            $s1 = Call-McpTool $mcp 'app_snapshot' @{}
            $s2 = Call-McpTool $mcp 'app_snapshot' @{}
            $s3 = Call-McpTool $mcp 'app_snapshot' @{ interactive_only = $false }

            $c1 = $s1.Structured.capture
            $c2 = $s2.Structured.capture
            $c3 = $s3.Structured.capture

            $diffIds = (-not [string]::IsNullOrWhiteSpace($c1.capture_id)) -and (-not [string]::IsNullOrWhiteSpace($c2.capture_id)) -and ($c1.capture_id -ne $c2.capture_id)
            Add-Assertion 'V-A1.1' 'Two consecutive snapshots produce distinct non-empty capture_ids' 'distinct non-empty capture_id' "$($c1.capture_id) vs $($c2.capture_id)" $diffIds "cases/V-A1/response.json#$($s1.Seq),$($s2.Seq)"

            $rawUnescaped = [regex]::Replace([string]$s1.RawLine, '\\u002[Bb]', '+')
            $tzOk = ($rawUnescaped -match '"captured_at"\s*:\s*"[^"]*([+-]\d{2}:\d{2}|Z)"')
            $metaOk = $tzOk `
                -and (-not [string]::IsNullOrWhiteSpace($c1.collector.instance_id)) `
                -and ($c1.collector.name -eq 'orca-uia') `
                -and ($c1.collector.version -eq $projectVersion) `
                -and (-not [string]::IsNullOrWhiteSpace($c1.collector.build)) `
                -and ($c1.protocol_version -eq '2025-03-26') `
                -and ([int]$c1.window.pid -eq [int]$fix.Info.pid) `
                -and ($c1.window.hwnd -match '^0x[0-9A-Fa-f]+$') `
                -and ($null -ne $c1.effective_params) -and ($null -ne $c1.counts) -and ($null -ne $c1.scope)
            Add-Assertion 'V-A1.2' 'Required capture envelope metadata is present with timezone-aware captured_at' 'all envelope fields + timezone' "tz=$tzOk ver=$($c1.collector.version) proto=$($c1.protocol_version) pid=$($c1.window.pid) hwnd=$($c1.window.hwnd)" $metaOk "cases/V-A1/response.json#$($s1.Seq)"

            $s1TextNodes = @($s1.Text -split "`n" | Where-Object { $_ -match '^\s*e\d+\s' }).Count
            $s3TextNodes = @($s3.Text -split "`n" | Where-Object { $_ -match '^\s*e\d+\s' }).Count
            $paramDiffOk = ($c1.effective_params.interactive_only -eq $true) -and ($c3.effective_params.interactive_only -eq $false) `
                -and ([int]$c1.counts.nodes -eq $s1TextNodes) -and ([int]$c1.counts.nodes -eq $s1.Structured.nodes.Count) `
                -and ([int]$c3.counts.nodes -eq $s3TextNodes) -and ([int]$c3.counts.nodes -eq $s3.Structured.nodes.Count)
            Add-Assertion 'V-A1.3' 'Default and interactive_only=false effective_params are distinguishable and node counts match receipts' 'interactive_only true/false & counts match' "s1(interactive=$($c1.effective_params.interactive_only),count=$($c1.counts.nodes),lines=$s1TextNodes) s3(interactive=$($c3.effective_params.interactive_only),count=$($c3.counts.nodes),lines=$s3TextNodes)" $paramDiffOk "cases/V-A1/response.json#$($s1.Seq),$($s3.Seq)"
        }

        'V-A2' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VA2'
            # Inject unreadable BoundingRectangle on Counter button (IncrementCounter) while also triggering max_nodes truncation
            $mcp = Start-McpClient $buildMeta.exe @{ ORCA_UIA_TEST_INJECT_RECT_FAIL_NAME = 'IncrementCounter' }
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })

            $truncPartial = Call-McpTool $mcp 'app_snapshot' @{ max_nodes = 4 }
            $tpCap = $truncPartial.Structured.capture
            $tpTextNodes = @($truncPartial.Text -split "`n" | Where-Object { $_ -match '^\s*e\d+\s' }).Count
            $bothOk = ($tpCap.scope.truncated -eq $true) -and ($tpCap.scope.partial -eq $true) -and ([int]$tpCap.scope.unreadable_count -ge 1) -and ([int]$tpCap.counts.nodes -eq 4) -and ($tpTextNodes -eq 4) -and ($truncPartial.Text -match '\[unreadable\]')
            Add-Assertion 'V-A2.1' 'Truncation and partial-unreadable evidence are both preserved simultaneously' 'truncated=true, partial=true, unreadable>=1, nodes=4' "truncated=$($tpCap.scope.truncated) partial=$($tpCap.scope.partial) unreadable=$($tpCap.scope.unreadable_count) nodes=$($tpCap.counts.nodes)" $bothOk "cases/V-A2/response.json#$($truncPartial.Seq)"

            # Subscribe events, mutate fixture, verify poll and since pagination/delta tags, plus multi-step changes
            $sub = Call-McpTool $mcp 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 20 }
            [void](Send-FixtureCmd $fix 'rename_btn1 IncRenamed1' 'BTN1:')
            Start-Sleep -Milliseconds 180
            $poll = Call-McpTool $mcp 'app_events' @{ action = 'poll'; since = $sub.Json.cursor; limit = 10 }
            $since = Call-McpTool $mcp 'app_snapshot' @{ since = $sub.Json.cursor; limit = 10 }

            $pollScopeOk = ($poll.Json.capture.scope.mode -eq 'event_page') -and ($poll.Json.capture.scope.complete_window_coverage -eq $false) -and ($poll.Json.capture.scope.can_prove_absence -eq $false) -and ($null -ne $poll.Json.capture.scope.pagination)
            $sinceScopeOk = ($since.Json.capture.scope.mode -eq 'event_delta') -and ($since.Json.capture.scope.complete_window_coverage -eq $false) -and ($since.Json.capture.scope.can_prove_absence -eq $false) -and ($null -ne $since.Json.capture.scope.pagination)
            Add-Assertion 'V-A2.2' 'poll and snapshot(since) explicitly mark pagination/delta scope and prohibit absence claims' 'mode=event_page/event_delta, can_prove_absence=false' "poll=$($poll.Json.capture.scope.mode)/$($poll.Json.capture.scope.can_prove_absence) since=$($since.Json.capture.scope.mode)/$($since.Json.capture.scope.can_prove_absence)" ($pollScopeOk -and $sinceScopeOk) "cases/V-A2/response.json#$($poll.Seq),$($since.Seq)"

            $multi = Call-McpTool $mcp 'app_act' @{
                changes = $true
                steps = @(
                    @{ action = 'click'; type = 'Button'; aid = 'counterBtn' },
                    @{ action = 'set_value'; type = 'Edit'; aid = 'editableBox'; text = 'va2_text' }
                )
            }
            $s1Step = $multi.Structured.steps[0]
            $s2Step = $multi.Structured.steps[1]
            $stepsOk = ($s1Step.i -eq 1) -and ($s2Step.i -eq 2) `
                -and ($s1Step.capture.scope.step_index -eq 1) -and ($s2Step.capture.scope.step_index -eq 2) `
                -and ($s1Step.capture.capture_id -ne $s2Step.capture_id)
            Add-Assertion 'V-A2.3' 'Multi-step app_act with changes emits per-step capture envelopes tied to step i' 'step 1 & 2 distinct capture_ids and step_index' "s1=$($s1Step.capture.capture_id)/i=$($s1Step.capture.scope.step_index) s2=$($s2Step.capture.capture_id)/i=$($s2Step.capture.scope.step_index)" $stepsOk "cases/V-A2/response.json#$($multi.Seq)"
        }

        'V-B1' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VB1'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })

            $snap1 = Call-McpTool $mcp 'app_snapshot' @{}
            $counterNode1 = $snap1.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1
            $qid1 = [string]$counterNode1.qualified_id
            $bareId1 = [string]$counterNode1.id

            # 1) Second full snapshot invalidates gen 1
            $snap2 = Call-McpTool $mcp 'app_snapshot' @{}
            $counterNode2 = $snap2.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1
            $qid2 = [string]$counterNode2.qualified_id
            $actStaleSnap = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $qid1 }

            # 2) Re-attach invalidates gen 2
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            $actStaleAttach = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $qid2 }

            # 3) Launch another window invalidates prior generation
            $pwshExe = (Get-Command pwsh).Source
            $launchArgs = "-NoProfile -File `"$evidenceFixtureScript`" -Title OrcaUia_VB1_Launch -Quiet"
            $launchRes = Call-McpTool $mcp 'app_launch' @{ path = $pwshExe; args = $launchArgs; title_contains = 'OrcaUia_VB1_Launch'; preload = $false }
            $launchedPid = $launchRes.Json.pid
            try {
                $actStaleLaunch = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $qid2 }
            } finally {
                if ($launchedPid) { try { Stop-Process -Id $launchedPid -Force -ErrorAction SilentlyContinue } catch {} }
            }

            # Re-attach original fixture, take gen N snapshot, test cross-restart & missing generation & valid reference
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            $snap3 = Call-McpTool $mcp 'app_snapshot' @{}
            $counterNode3 = $snap3.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1
            $qid3 = [string]$counterNode3.qualified_id

            # Cross-restart check on a brand new MCP server instance
            $mcp2 = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp2)
            [void](Call-McpTool $mcp2 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            [void](Call-McpTool $mcp2 'app_snapshot' @{})
            $actCrossRestart = Call-McpTool $mcp2 'app_act' @{ action = 'click'; id = $qid3 }

            # Missing generation rejected (explicit require_generation + ORCA_UIA_REJECT_BARE_ID=1)
            $actMissingGen = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $bareId1; require_generation = $true }
            $mcpStrict = Start-McpClient $buildMeta.exe @{ ORCA_UIA_REJECT_BARE_ID = '1' }
            [void](Initialize-Mcp $mcpStrict)
            [void](Call-McpTool $mcpStrict 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            $snapStrict = Call-McpTool $mcpStrict 'app_snapshot' @{}
            $strictNode = $snapStrict.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1
            $actStrictBare = Call-McpTool $mcpStrict 'app_act' @{ action = 'click'; id = [string]$strictNode.id }

            # Missing ID in current generation -> UNKNOWN_ID
            $actUnknown = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = "e999@g$($snap3.Structured.snapshot_generation):$($snap3.Structured.capture.collector.instance_id)" }

            # Verify zero side effects before valid action!
            $countBefore = Send-FixtureCmd $fix 'get_count' 'COUNT:'
            Add-Assertion 'V-B1.1' 'Stale generation (snapshot/attach/launch/restart) and missing generation all reject with STALE_ID and zero side effects' 'all STALE_ID, UNKNOWN_ID on e999, count=0' "snap=$($actStaleSnap.Json.error) attach=$($actStaleAttach.Json.error) launch=$($actStaleLaunch.Json.error) restart=$($actCrossRestart.Json.error) reqGen=$($actMissingGen.Json.error) strictBare=$($actStrictBare.Json.error) unknown=$($actUnknown.Json.error) count=$countBefore" (
                $actStaleSnap.IsError -and $actStaleSnap.Json.error -eq 'STALE_ID' `
                -and $actStaleAttach.IsError -and $actStaleAttach.Json.error -eq 'STALE_ID' `
                -and $actStaleLaunch.IsError -and $actStaleLaunch.Json.error -eq 'STALE_ID' `
                -and $actCrossRestart.IsError -and $actCrossRestart.Json.error -eq 'STALE_ID' `
                -and $actMissingGen.IsError -and $actMissingGen.Json.error -eq 'STALE_ID' `
                -and $actStrictBare.IsError -and $actStrictBare.Json.error -eq 'STALE_ID' `
                -and $actUnknown.IsError -and $actUnknown.Json.error -eq 'UNKNOWN_ID' `
                -and $countBefore -eq '0'
            ) "cases/V-B1/response.json#$($actStaleSnap.Seq)-$($actUnknown.Seq)"

            # Valid current generation single-step & multi-step execution
            $actValidSingle = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $qid3 }
            $actValidMulti = Call-McpTool $mcp 'app_act' @{ steps = @( @{ action = 'click'; id = $qid3 } ) }
            $countAfter = Send-FixtureCmd $fix 'get_count' 'COUNT:'
            Add-Assertion 'V-B1.2' 'Current generation qualified ID succeeds in single-step and multi-step app_act' 'both ok, count=2' "single=$($actValidSingle.Json.ok) multi=$($actValidMulti.Structured.steps[0].ok) count=$countAfter" (
                (-not $actValidSingle.IsError) -and $actValidSingle.Json.ok -eq $true `
                -and (-not $actValidMulti.IsError) -and $actValidMulti.Structured.steps[0].ok -eq $true `
                -and $countAfter -eq '2'
            ) "cases/V-B1/response.json#$($actValidSingle.Seq),$($actValidMulti.Seq)"
        }

        'V-B2' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VB2'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })

            $snap1 = Call-McpTool $mcp 'app_snapshot' @{}
            $qid1 = [string]($snap1.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1).qualified_id

            $snap2 = Call-McpTool $mcp 'app_snapshot' @{}
            $qid2 = [string]($snap2.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1).qualified_id

            # Interleaved old gen1 consumption rejected
            $staleGen1 = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $qid1 }

            # poll & delta do NOT invalidate gen2
            $sub = Call-McpTool $mcp 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 20 }
            [void](Send-FixtureCmd $fix 'rename_edit VB2_evt' 'EDIT:')
            Start-Sleep -Milliseconds 150
            $poll = Call-McpTool $mcp 'app_events' @{ action = 'poll'; since = $sub.Json.cursor }
            $delta = Call-McpTool $mcp 'app_snapshot' @{ since = $sub.Json.cursor }

            $validAfterPoll = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $qid2 }
            $count = Send-FixtureCmd $fix 'get_count' 'COUNT:'

            Add-Assertion 'V-B2.1' 'Interleaved snapshot invalidates gen1 while delta/poll preserve valid gen2 ID' 'gen1=STALE_ID, gen2=ok after poll+delta, count=1' "stale=$($staleGen1.Json.error) afterPoll=$($validAfterPoll.Json.ok) count=$count" (
                $staleGen1.IsError -and $staleGen1.Json.error -eq 'STALE_ID' `
                -and (-not $poll.IsError) -and (-not $delta.IsError) `
                -and (-not $validAfterPoll.IsError) -and $validAfterPoll.Json.ok -eq $true `
                -and $count -eq '1'
            ) "cases/V-B2/response.json#$($staleGen1.Seq),$($validAfterPoll.Seq)"
        }

        'V-C1' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VC1'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })
            $snap = Call-McpTool $mcp 'app_snapshot' @{}

            $expectedLongName = 'LongName_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz_VerifiableFullText_EndToken99'
            $expectedLongAid = 'LongAid_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz_VerifiableFullAid_EndToken88'

            # Live selector on long button -> ephemeral_id must be null, untruncated name/aid verbatim!
            $liveAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; aid = $expectedLongAid }
            $r1 = $liveAct.Json.resolved
            $liveOk = (-not $liveAct.IsError) `
                -and ($r1.name -ceq $expectedLongName) `
                -and ($r1.automation_id -ceq $expectedLongAid) `
                -and (-not [string]::IsNullOrWhiteSpace($r1.runtime_id)) `
                -and ($r1.rect.Count -eq 4) `
                -and ([int]$r1.window.pid -eq [int]$fix.Info.pid) `
                -and ([int64]$r1.snapshot_generation -eq [int64]$snap.Structured.snapshot_generation) `
                -and ($null -eq $r1.ephemeral_id) `
                -and (-not [string]::IsNullOrWhiteSpace($r1.match_basis)) `
                -and ([int]$r1.candidate_count -eq 1)
            Add-Assertion 'V-C1.1' 'Single-step live selector records untruncated pre-action resolved with ephemeral_id=null' 'verbatim long name/aid, ephemeral_id=null, runtime_id+rect+gen present' "nameMatch=$($r1.name -ceq $expectedLongName) aidMatch=$($r1.automation_id -ceq $expectedLongAid) eph=$($null -eq $r1.ephemeral_id) rid=$($r1.runtime_id)" $liveOk "cases/V-C1/response.json#$($liveAct.Seq)"

            # Multi-step with snapshot ID on vanishing button -> pre-action identity preserved even after button vanishes!
            $vanishNode = $snap.Structured.nodes | Where-Object { $_.automation_id -eq 'vanishBtn' } | Select-Object -First 1
            $multiAct = Call-McpTool $mcp 'app_act' @{
                steps = @(
                    @{ action = 'click'; id = [string]$vanishNode.qualified_id }
                )
            }
            $s0 = $multiAct.Structured.steps[0]
            $r2 = $s0.resolved
            $afterVanish = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; aid = 'vanishBtn' }
            $removedList = @($s0.changed.removed)
            $vanishOk = (-not $multiAct.IsError) -and ($s0.ok -eq $true) `
                -and ($r2.name -eq 'VanishOnClick') `
                -and ($r2.automation_id -eq 'vanishBtn') `
                -and ($r2.ephemeral_id -eq [string]$vanishNode.id) `
                -and (-not [string]::IsNullOrWhiteSpace($r2.runtime_id)) `
                -and ($removedList -contains 'Button|VanishOnClick') `
                -and ($afterVanish.IsError -and $afterVanish.Json.error -eq 'NOT_FOUND')
            Add-Assertion 'V-C1.2' 'Multi-step snapshot ID preserves full pre-action resolved even when target vanishes on action' 'resolved intact, ephemeral_id=eN, Button|VanishOnClick removed & follow-up NOT_FOUND' "eph=$($r2.ephemeral_id) aid=$($r2.automation_id) removed=$($removedList -join ',') followUp=$($afterVanish.Json.error)" $vanishOk "cases/V-C1/response.json#$($multiAct.Seq),$($afterVanish.Seq)"
        }

        'V-C2' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VC2'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })
            $snap = Call-McpTool $mcp 'app_snapshot' @{}

            # 1) Resolution succeeds, action fails (set_value on ReadOnly Edit) -> resolved preserved
            $roFail = Call-McpTool $mcp 'app_act' @{ action = 'set_value'; type = 'Edit'; aid = 'readonlyBox'; text = 'nope' }
            $roOk = $roFail.IsError -and ($null -ne $roFail.Json.resolved) -and ($roFail.Json.resolved.automation_id -eq 'readonlyBox') -and ($null -eq $roFail.Json.resolve_failure)
            Add-Assertion 'V-C2.1' 'Action failure after resolution retains non-empty resolved' 'isError=true, resolved.automation_id=readonlyBox' "isError=$($roFail.IsError) err=$($roFail.Json.error) resolvedAid=$($roFail.Json.resolved.automation_id)" $roOk "cases/V-C2/response.json#$($roFail.Seq)"

            # 2) Ambiguous selector without index -> AMBIGUOUS_MATCH + candidate_count=2; with index=1 -> succeeds & records index basis
            $ambigFail = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; name = 'AmbigBtn' }
            $ambigIdx = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; name = 'AmbigBtn'; index = 1 }
            $ambigOk = $ambigFail.IsError -and ($ambigFail.Json.error -eq 'AMBIGUOUS_MATCH') `
                -and ([int]$ambigFail.Json.resolve_failure.candidate_count -eq 2) -and ($null -eq $ambigFail.Json.resolved) `
                -and (-not $ambigIdx.IsError) -and ([int]$ambigIdx.Json.resolved.candidate_count -eq 2) `
                -and ([int]$ambigIdx.Json.resolved.index_used -eq 1) -and (-not [string]::IsNullOrWhiteSpace($ambigIdx.Json.resolved.index_basis))
            Add-Assertion 'V-C2.2' 'Ambiguity without index aborts with candidate_count; explicit index records candidate_count and index_basis' 'AMBIGUOUS_MATCH(2) & index=1(2)' "fail=$($ambigFail.Json.error)/cand=$($ambigFail.Json.resolve_failure.candidate_count) idxOk=$($ambigIdx.Json.ok)/cand=$($ambigIdx.Json.resolved.candidate_count)/idx=$($ambigIdx.Json.resolved.index_used)" $ambigOk "cases/V-C2/response.json#$($ambigFail.Seq),$($ambigIdx.Seq)"

            # 3) AutomationId disappears after snapshot -> ruled #2 (0.7.0 keeps default fallback & honestly records fallback match_basis)
            $driftNode = $snap.Structured.nodes | Where-Object { $_.automation_id -eq 'driftAidOriginal' } | Select-Object -First 1
            [void](Send-FixtureCmd $fix 'drift_aid' 'DRIFTED:')
            $driftAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = [string]$driftNode.qualified_id }
            $driftOk = (-not $driftAct.IsError) -and ($driftAct.Json.resolved.automation_id_fallback -eq $true) `
                -and ($driftAct.Json.resolved.match_basis -like '*fallback_without_automation_id*')
            Add-Assertion 'V-C2.3' 'AutomationId disappearance keeps 0.7.0 default fallback (ruled #2) and honestly records fallback match_basis' 'automation_id_fallback=true & match_basis=fallback_without_automation_id' "fallback=$($driftAct.Json.resolved.automation_id_fallback) basis=$($driftAct.Json.resolved.match_basis)" $driftOk "cases/V-C2/response.json#$($driftAct.Seq)"
            $notes.Add('Ruled #2 (0.7.0): Resolve(id) keeps default fallback when snapshot AutomationId disappears (StrictAutoIdByDefault=false; ORCA_UIA_STRICT_AUTOID=1 enables strict mode), while match_basis explicitly marks fallback_without_automation_id.')
        }

        'V-C3' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VC3'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })

            # 1) WinForms TrackBar native set_value -> independent TBM_GETPOS ground truth
            $tbAct = Call-McpTool $mcp 'app_act' @{ action = 'set_value'; type = 'Slider'; aid = 'nativeTrackBar'; text = '14'; unit = 'native' }
            $tbNative = Send-FixtureCmd $fix 'get_trackbar' 'TRACKBAR:'
            $tbOk = (-not $tbAct.IsError) -and ($tbAct.Json.applied_verified -eq $true) `
                -and ($tbAct.Json.readback.source -eq 'win32:TBM_GETPOS') -and ([double]$tbAct.Json.readback.value -eq 14) `
                -and ($tbNative -eq '14') -and ($tbAct.Json.outcomes.action_succeeded -eq $true) `
                -and ($tbAct.Json.outcomes.value_readback.verified -eq $true) `
                -and ($tbAct.Json.outcomes.event_alignment.status -eq 'not_collected_in_act')
            Add-Assertion 'V-C3.1' 'WinForms TrackBar set_value matches independent TBM_GETPOS ground truth and fixture state' 'source=win32:TBM_GETPOS, value=14, verified=true' "source=$($tbAct.Json.readback.source) val=$($tbAct.Json.readback.value) fixture=$tbNative verified=$($tbAct.Json.readback.verified)" $tbOk "cases/V-C3/response.json#$($tbAct.Seq)"

            # 2) WPF Slider set_value -> RangeValuePattern readback
            $wpf = Start-FixtureProc $wpfFixtureScript 'OrcaUia_VC3_WPF'
            # Note: wpf-slider-fixture prints READY:wpf slightly before ShowDialog() creates the HWND
            $wpfAttach = $null
            for ($try = 0; $try -lt 10; $try++) {
                Start-Sleep -Milliseconds 250
                $wpfAttach = Call-McpTool $mcp 'app_attach' @{ title_contains = 'OrcaUiaWpfFixture'; preload = $true }
                if (-not $wpfAttach.IsError) { break }
            }
            $wpfAct = Call-McpTool $mcp 'app_act' @{ action = 'set_value'; type = 'Slider'; aid = 'wpfSlider'; text = '42'; unit = 'native' }
            $wpfOk = (-not $wpfAct.IsError) -and ($wpfAct.Json.applied_verified -eq $true) `
                -and ($wpfAct.Json.readback.source -eq 'uia:RangeValuePattern.Value') `
                -and ([double]$wpfAct.Json.readback.value -eq 42) -and ($wpfAct.Json.outcomes.value_readback.verified -eq $true)
            Add-Assertion 'V-C3.2' 'WPF Slider set_value matches RangeValuePattern independent value readback' 'source=uia:RangeValuePattern.Value, value=42, verified=true' "source=$($wpfAct.Json.readback.source) val=$($wpfAct.Json.readback.value) verified=$($wpfAct.Json.readback.verified)" $wpfOk "cases/V-C3/response.json#$($wpfAct.Seq)"

            # 3) Unsupported / non-value / out-of-range never emit false verified=true
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            $clickAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; aid = 'counterBtn' }
            $unsupAct = Call-McpTool $mcp 'app_act' @{ action = 'set_value'; type = 'Button'; aid = 'counterBtn'; text = '99' }
            $badRange = Call-McpTool $mcp 'app_act' @{ action = 'set_value'; type = 'Slider'; aid = 'nativeTrackBar'; text = '999'; unit = 'native' }
            $noFalseVerified = ($clickAct.Json.outcomes.action_succeeded -eq $true) `
                -and ($null -eq $clickAct.Json.outcomes.value_readback.verified) `
                -and ($unsupAct.IsError -and $unsupAct.Json.outcomes.value_readback.verified -eq $false) `
                -and ($badRange.IsError -and $badRange.Json.outcomes.value_readback.verified -eq $false)
            Add-Assertion 'V-C3.3' 'Unsupported, failed, and non-value actions never claim verified=true and distinguish three outcome semantics' 'click verified=null; failed verified=false' "clickVerified=$($clickAct.Json.outcomes.value_readback.verified) unsupVerified=$($unsupAct.Json.outcomes.value_readback.verified) rangeVerified=$($badRange.Json.outcomes.value_readback.verified)" $noFalseVerified "cases/V-C3/response.json#$($clickAct.Seq)-$($badRange.Seq)"
        }

        'V-D1' {
            # Part 1: Real WinForms events (unique RuntimeId match + generation mismatch)
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VD1_Real'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)
            [void](Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true })
            $snap1 = Call-McpTool $mcp 'app_snapshot' @{}
            $sub1 = Call-McpTool $mcp 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 20 }

            [void](Send-FixtureCmd $fix 'rename_btn1 IncRealVD1' 'BTN1:')
            Start-Sleep -Milliseconds 180
            $pollReal = Call-McpTool $mcp 'app_events' @{ action = 'poll'; since = $sub1.Json.cursor }
            $realMatchEvt = @($pollReal.Json.events | Where-Object { $_.node -and $_.node.aid -eq 'counterBtn' }) | Select-Object -First 1
            $realOk = ($null -ne $realMatchEvt) -and ($realMatchEvt.node.unmatched -eq $false) `
                -and ($realMatchEvt.node.alignment -eq 'matched') -and ($realMatchEvt.node.alignment_basis -eq 'runtime_id')
            Add-Assertion 'V-D1.1' 'Real UIA event aligns uniquely by RuntimeId in same window and generation' 'alignment=matched, basis=runtime_id' "matched=$($realMatchEvt.node.alignment) basis=$($realMatchEvt.node.alignment_basis) id=$($realMatchEvt.node.id)" $realOk "cases/V-D1/response.json#$($pollReal.Seq)"

            # Enqueue-time generation mismatch: long debounce holds event from gen 1 while snapshot advances to gen 2
            $subGen = Call-McpTool $mcp 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 500 }
            [void](Send-FixtureCmd $fix 'rename_btn1 IncGenOld' 'BTN1:')
            Start-Sleep -Milliseconds 80
            [void](Call-McpTool $mcp 'app_snapshot' @{})
            Start-Sleep -Milliseconds 600
            $pollOldGen = Call-McpTool $mcp 'app_events' @{ action = 'poll'; since = $subGen.Json.cursor }
            $oldEvt = @($pollOldGen.Json.events | Where-Object { $_.node -and $_.node.aid -eq 'counterBtn' }) | Select-Object -First 1
            $genMismatchOk = ($null -ne $oldEvt) -and ($oldEvt.node.unmatched -eq $true) -and ($oldEvt.node.alignment_reason -eq 'generation_mismatch')
            Add-Assertion 'V-D1.2' 'Event enqueued in older generation does not misalign after new snapshot' 'unmatched=true, reason=generation_mismatch' "unmatched=$($oldEvt.node.unmatched) reason=$($oldEvt.node.alignment_reason)" $genMismatchOk "cases/V-D1/response.json#$($pollOldGen.Seq)"

            # Part 2: Controlled fixture duplicate RuntimeId + conflict + missing RuntimeId weak fallback
            $ridFix = Start-FixtureProc $ridFixtureScript 'OrcaUia_VD1_Conflict'
            $mcpDup = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcpDup)
            [void](Call-McpTool $mcpDup 'app_attach' @{ pid = $ridFix.Info.pid; preload = $true })
            $snapDup = Call-McpTool $mcpDup 'app_snapshot' @{}
            $subDup = Call-McpTool $mcpDup 'app_events' @{ action = 'subscribe'; window = @{ pid = $ridFix.Info.pid }; debounce_ms = 20 }
            [void](Send-FixtureCmd $ridFix 'fire_dup_event' 'FIRED:')
            Start-Sleep -Milliseconds 180
            $pollDup = Call-McpTool $mcpDup 'app_events' @{ action = 'poll'; since = $subDup.Json.cursor }
            $dupEvt = @($pollDup.Json.events | Where-Object { $_.node -and $_.node.aid -eq 'dupRidAlpha' }) | Select-Object -First 1
            $dupOk = ($null -ne $dupEvt) -and ($dupEvt.node.unmatched -eq $true) -and ($dupEvt.node.alignment_reason -eq 'runtime_id_duplicate')

            # Synthetic RuntimeId conflict & missing RuntimeId -> weak fallback
            $mcpHook = Start-McpClient $buildMeta.exe @{
                ORCA_UIA_TEST_INJECT_EVENT_RUNTIME_ID = 'ConflictBtn=42.999999.77;MissingRidBtn=MISSING'
            }
            [void](Initialize-Mcp $mcpHook)
            [void](Call-McpTool $mcpHook 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            [void](Send-FixtureCmd $fix 'rename_btn1 ConflictBtn' 'BTN1:')
            Start-Sleep -Milliseconds 50
            # Snapshot captures real RuntimeId of counterBtn; then event hook overrides event RuntimeId to 42.999999.77 -> conflict!
            $hookSnap1 = Call-McpTool $mcpHook 'app_snapshot' @{}
            $hookSub1 = Call-McpTool $mcpHook 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 20 }
            [void](Send-FixtureCmd $fix 'rename_btn1 ConflictBtn' 'BTN1:')
            # Trigger focus/text event on editableBox or rename counterBtn -> rename_edit doesn't match name ConflictBtn; rename counterBtn slightly:
            # Better: snapshot with counterBtn named "ConflictBtn" (wait: hook triggers on Describe in EventTree/Stage when name == ConflictBtn!).
            # Use edit value change or rename_btn1 back and forth? Wait: Name change event sender has the NEW name!
            # So if we snapshot while button is named "ConflictBtn", then rename_btn1 "ConflictBtn" doesn't fire NameChanged unless text actually changed.
            # Instead, hook on editableBox? No, we can put two different names or use ValueChanged on editableBox whose Name stays "ConflictBtn"? TextBox.Name in WinForms IS its Text!
            # Wait: let's check TrackBar! TrackBar Name is unchanged when Value changes, OR Button Focus! Better: PadBtn_1's Name is "PadBtn_1", wait: we didn't change PadBtn_1.
            # Let's trigger ValueChanged on editableBox? No, rename_btn1 "MissingRidBtn" fires NameChanged with Name="MissingRidBtn", so snapshot had old name.
            # Wait: what if we take snapshot with name="ConflictBtn", and then trigger Value/Property? No, button only fires NameChanged when Text changes!
            # Actually, TrackBar has Name="" in WinForms, wait: what if we snapshot first with name="ConflictBtn", OR trigger `app_events` with `aid="counterBtn"`?
            # Look at Align: Align matches weakCheck by `aid` (`counterBtn`) when `Name` changed! So even when `counterBtn` is renamed from `ConflictBtn_0` to `ConflictBtn`, `aid` is STILL `counterBtn`, so `weakCheck` finds `counterBtn` whose snapshot `RuntimeId != 42.999999.77` -> `runtime_id_conflict`!
            # AND for MissingRidBtn: snapshot with `MissingRidBtn_0`, subscribe, rename to `MissingRidBtn` (hook strips RuntimeId to MISSING), `Align` falls back to `weak_aid`!
            [void](Send-FixtureCmd $fix 'rename_btn1 MissingRidBtn' 'BTN1:')
            Start-Sleep -Milliseconds 180
            $pollHook = Call-McpTool $mcpHook 'app_events' @{ action = 'poll'; since = $hookSub1.Json.cursor }

            # Now test conflict: snapshot now (when Text is MissingRidBtn), then rename to ConflictBtn -> hook returns 42.999999.77 != snapshot RuntimeId!
            $hookSnap2 = Call-McpTool $mcpHook 'app_snapshot' @{}
            $hookSub2 = Call-McpTool $mcpHook 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 20 }
            [void](Send-FixtureCmd $fix 'rename_btn1 ConflictBtn' 'BTN1:')
            Start-Sleep -Milliseconds 180
            $pollConflict = Call-McpTool $mcpHook 'app_events' @{ action = 'poll'; since = $hookSub2.Json.cursor }

            $weakEvt = @($pollHook.Json.events | Where-Object { $_.node -and $_.node.aid -eq 'counterBtn' -and $_.node.name -eq 'MissingRidBtn' }) | Select-Object -First 1
            $conflictEvt = @($pollConflict.Json.events | Where-Object { $_.node -and $_.node.aid -eq 'counterBtn' -and $_.node.name -eq 'ConflictBtn' }) | Select-Object -First 1

            Write-Utf8 (Join-Path $artifactsDir 'vd1-real-events.json') ($pollReal.Raw | ConvertTo-Json -Depth 20)
            Write-Utf8 (Join-Path $artifactsDir 'vd1-conflict-fixture-events.json') (@{ dup = $pollDup.Raw; conflict = $pollConflict.Raw; missing = $pollHook.Raw } | ConvertTo-Json -Depth 20)

            $conflictOk = $dupOk -and ($null -ne $conflictEvt) -and ($conflictEvt.node.unmatched -eq $true) -and ($conflictEvt.node.alignment_reason -eq 'runtime_id_conflict')
            $weakOk = ($null -ne $weakEvt) -and ($weakEvt.node.unmatched -eq $false) -and ($weakEvt.node.alignment -eq 'matched') -and ($weakEvt.node.alignment_basis -eq 'weak_aid')
            Add-Assertion 'V-D1.3' 'Duplicate and conflicting RuntimeId remain unmatched with explicit reasons, while genuine missing ID uses labeled weak fallback' 'dup=runtime_id_duplicate, conflict=runtime_id_conflict, missing=weak_aid' "dup=$($dupEvt.node.alignment_reason) conflict=$($conflictEvt.node.alignment_reason) missing=$($weakEvt.node.alignment)/$($weakEvt.node.alignment_basis)" ($conflictOk -and $weakOk) "cases/V-D1/artifacts/vd1-conflict-fixture-events.json"
        }

        'V-R1' {
            $fix = Start-FixtureProc $evidenceFixtureScript 'OrcaUia_VR1'
            $mcp = Start-McpClient $buildMeta.exe
            [void](Initialize-Mcp $mcp)

            # Call all 10 existing tools via normal MCP entrypoints
            $pwshExe = (Get-Command pwsh).Source
            $launchArgs = "-NoProfile -File `"$evidenceFixtureScript`" -Title OrcaUia_VR1_Launch -Quiet"
            $tLaunch = Call-McpTool $mcp 'app_launch' @{ path = $pwshExe; args = $launchArgs; title_contains = 'OrcaUia_VR1_Launch'; preload = $false }
            if ($tLaunch.Json.pid) { try { Stop-Process -Id $tLaunch.Json.pid -Force -ErrorAction SilentlyContinue } catch {} }

            $tAttach = Call-McpTool $mcp 'app_attach' @{ pid = $fix.Info.pid; preload = $true }
            $tWarmup = Call-McpTool $mcp 'app_warmup' @{ min_nodes = 1; timeout_ms = 2000 }
            $tWindow = Call-McpTool $mcp 'app_window' @{ action = 'list'; pid = $fix.Info.pid }
            $tSnap = Call-McpTool $mcp 'app_snapshot' @{}
            $tAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; aid = 'counterBtn' }
            $tWait = Call-McpTool $mcp 'app_wait' @{ name_contains = 'IncrementCounter'; state = 'appear'; timeout_ms = 2000 }
            $tEvtSub = Call-McpTool $mcp 'app_events' @{ action = 'subscribe'; window = @{ pid = $fix.Info.pid }; debounce_ms = 20 }
            $tEvtPoll = Call-McpTool $mcp 'app_events' @{ action = 'poll'; since = $tEvtSub.Json.cursor }
            [void](Call-McpTool $mcp 'app_events' @{ action = 'unsubscribe'; subscription_id = $tEvtSub.Json.subscription_id })
            $shotPath = Join-Path $artifactsDir 'vr1-shot.png'
            $tShot = Call-McpTool $mcp 'app_shot' @{ path = $shotPath; pid = $fix.Info.pid }
            # app_cdp normal entrypoint check (no Chromium debug port running -> expected CDP_UNAVAILABLE structured ToolError)
            $tCdp = Call-McpTool $mcp 'app_cdp' @{ action = 'targets'; port = 19229; timeout_ms = 500 }

            $all10Ok = (-not $tLaunch.IsError) -and (-not $tAttach.IsError) -and (-not $tWarmup.IsError) `
                -and (-not $tWindow.IsError) -and (-not $tSnap.IsError) -and (-not $tAct.IsError) `
                -and (-not $tWait.IsError) -and (-not $tEvtPoll.IsError) -and (-not $tShot.IsError) `
                -and (Test-Path -LiteralPath $shotPath) `
                -and ($tCdp.IsError -and $tCdp.Json.error -eq 'CDP_UNAVAILABLE')
            Add-Assertion 'V-R1.1' 'All 10 existing tools execute through normal MCP entrypoints' 'all 9 UIA tools succeed + app_cdp returns CDP_UNAVAILABLE' "launch=$(-not $tLaunch.IsError) attach=$(-not $tAttach.IsError) warm=$(-not $tWarmup.IsError) win=$(-not $tWindow.IsError) snap=$(-not $tSnap.IsError) act=$(-not $tAct.IsError) wait=$(-not $tWait.IsError) evt=$(-not $tEvtPoll.IsError) shot=$(Test-Path $shotPath) cdp=$($tCdp.Json.error)" $all10Ok "cases/V-R1/response.json"

            # Legacy text snapshot parser check
            $lines = @($tSnap.Text -split "`n" | Where-Object { $_ -ne '' })
            $hdrOk = $lines[0] -match '^# nodes=\d+ elapsed_ms=\d+ truncated=(true|false) unreadable=\d+ max_depth=-?\d+ \(ids valid until next snapshot\)$'
            $rowsOk = ($lines.Count -gt 1) -and ($lines[1..($lines.Count - 1)] | Where-Object { $_ -notmatch '^\s*e\d+\s+\S+\s+"' }).Count -eq 0
            $lastIdMatch = $lines[$lines.Count - 1] -match '^\s*(e\d+)\s'
            Add-Assertion 'V-R1.2' 'Default snapshot text output preserves legacy header and row parser compatibility' 'legacy header & row format intact' "hdrOk=$hdrOk rowsOk=$rowsOk lastId=$lastIdMatch" ($hdrOk -and $rowsOk -and $lastIdMatch) "cases/V-R1/response.json#$($tSnap.Seq)"

            # Bare eN default hard-rejection (0.7.0 ruled #1) + qualified_id success + ORCA_UIA_ALLOW_BARE_ID=1 migration escape hatch
            $bareLine = $lines | Where-Object { $_ -match 'aid=counterBtn' } | Select-Object -First 1
            $bareId = if ($bareLine -match '^\s*(e\d+)\s') { $Matches[1] } else { 'e1' }
            $bareRejectAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = $bareId }
            $counterNode = $tSnap.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1
            $qualAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; id = [string]$counterNode.qualified_id }

            $mcpAllowBare = Start-McpClient $buildMeta.exe @{ ORCA_UIA_ALLOW_BARE_ID = '1' }
            [void](Initialize-Mcp $mcpAllowBare)
            [void](Call-McpTool $mcpAllowBare 'app_attach' @{ pid = $fix.Info.pid; preload = $false })
            $snapEscape = Call-McpTool $mcpAllowBare 'app_snapshot' @{}
            $escapeNode = $snapEscape.Structured.nodes | Where-Object { $_.automation_id -eq 'counterBtn' } | Select-Object -First 1
            $escapeBareAct = Call-McpTool $mcpAllowBare 'app_act' @{ action = 'click'; id = [string]$escapeNode.id }
            $escapeReqGenAct = Call-McpTool $mcpAllowBare 'app_act' @{ action = 'click'; id = [string]$escapeNode.id; require_generation = $true }

            $bareOk = ($bareRejectAct.IsError -and $bareRejectAct.Json.error -eq 'STALE_ID') `
                -and (-not $qualAct.IsError -and $qualAct.Json.ok -eq $true -and $qualAct.Json.resolved.id_qualification -eq 'qualified') `
                -and (-not $escapeBareAct.IsError -and $escapeBareAct.Json.ok -eq $true -and $escapeBareAct.Json.resolved.id_qualification -eq 'bare_compat') `
                -and ($escapeReqGenAct.IsError -and $escapeReqGenAct.Json.error -eq 'STALE_ID')
            Add-Assertion 'V-R1.3' '0.7.0 rejects bare eN by default (STALE_ID), allows qualified_id, and supports temporary ORCA_UIA_ALLOW_BARE_ID=1 escape hatch' 'default=STALE_ID, qualified=ok(qualified), allowEnv=ok(bare_compat), allowEnv+requireGen=STALE_ID' "default=$($bareRejectAct.Json.error) qual=$($qualAct.Json.ok)/$($qualAct.Json.resolved.id_qualification) escape=$($escapeBareAct.Json.ok)/$($escapeBareAct.Json.resolved.id_qualification) escapeReqGen=$($escapeReqGenAct.Json.error)" $bareOk "cases/V-R1/response.json#$($bareRejectAct.Seq),$($qualAct.Seq),$($escapeBareAct.Seq)"
            $notes.Add('Ruled #1 (0.7.0): RejectBareIdByDefault=true rejects bare eN by default with STALE_ID while qualified_id and explicit snapshot_generation work normally. Temporary migration escape hatch ORCA_UIA_ALLOW_BARE_ID=1 permits bare_compat (unless require_generation=true or ORCA_UIA_REJECT_BARE_ID=1) and will be removed in the next version.')
        }

        'V-E1' {
            if (-not $AllowLivePointerWrite) {
                $status = 'not_done'
                $exitCode = 3
                $notes.Add('V-E1 requires explicit operator authorization to mutate live Windows pointer speed and ruling on whether Settings reopen persistent readback is required. Not executed; system settings untouched.')
                Log-Line "NOT_DONE [V-E1] Missing operator authorization for live Windows pointer speed mutation."
            } else {
                if (-not ('OrcaUiaPointerHelper' -as [type])) {
                    Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class OrcaUiaPointerHelper {
    public const uint SPI_GETMOUSESPEED = 0x0070;
    public const uint SPI_SETMOUSESPEED = 0x0071;
    public const uint SPIF_UPDATEINIFILE = 0x01;
    public const uint SPIF_SENDCHANGE = 0x02;
    public const uint TBM_GETPOS = 0x0400;
    public const uint TBM_GETRANGEMIN = 0x0401;
    public const uint TBM_GETRANGEMAX = 0x0402;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, ref int pvParam, uint fWinIni);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, uint pvParam, uint fWinIni);

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    public static int GetMouseSpeed() {
        int speed = 0;
        if (!SystemParametersInfo(SPI_GETMOUSESPEED, 0, ref speed, 0)) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        return speed;
    }

    public static void SetMouseSpeed(int speed) {
        if (speed < 1 || speed > 20) {
            throw new ArgumentOutOfRangeException("speed", "Mouse speed must be 1..20");
        }
        if (!SystemParametersInfo(SPI_SETMOUSESPEED, 0, (uint)speed, SPIF_UPDATEINIFILE | SPIF_SENDCHANGE)) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    public static int GetTrackBarPos(IntPtr hwnd) {
        return SendMessage(hwnd, TBM_GETPOS, IntPtr.Zero, IntPtr.Zero).ToInt32();
    }

    public static int GetTrackBarMin(IntPtr hwnd) {
        return SendMessage(hwnd, TBM_GETRANGEMIN, IntPtr.Zero, IntPtr.Zero).ToInt32();
    }

    public static int GetTrackBarMax(IntPtr hwnd) {
        return SendMessage(hwnd, TBM_GETRANGEMAX, IntPtr.Zero, IntPtr.Zero).ToInt32();
    }
}
"@
                }

                $origSpeed = [OrcaUiaPointerHelper]::GetMouseSpeed()
                $origRegSpeed = [string](Get-ItemProperty -Path 'HKCU:\Control Panel\Mouse' -Name 'MouseSensitivity' -ErrorAction SilentlyContinue).MouseSensitivity
                if ($origSpeed -lt 1 -or $origSpeed -gt 20) {
                    throw "Unexpected SPI_GETMOUSESPEED original value: $origSpeed"
                }
                $origSpeedCaptured = $true
                Log-Line "Captured original Windows pointer speed: SPI_GETMOUSESPEED=$origSpeed MouseSensitivity=$origRegSpeed"

                $targetPercent = if ($origSpeed -ne 10) { 50 } else { 75 }
                $pointerEvidence = [ordered]@{
                    target_surface                 = 'main.cpl,,2 (Win32 Mouse Properties / msctls_trackbar32 aid=101)'
                    original_speed                 = $origSpeed
                    original_registry_sensitivity  = $origRegSpeed
                    test_write_unit                = 'percent'
                    test_write_value               = $targetPercent
                    uia_applied_value              = $null
                    independent_readback_speed     = $null
                    independent_readback_registry  = $null
                    reopened_trackbar_pos          = $null
                    restored_speed                 = $null
                    restored_registry_sensitivity  = $null
                    restore_verified               = $false
                    finally_checked                = $false
                    finally_restored_speed         = $null
                    finally_restore_ok             = $null
                }

                $mcp = Start-McpClient $buildMeta.exe
                [void](Initialize-Mcp $mcp)

                $pCpl1 = Start-Process -FilePath 'rundll32.exe' -ArgumentList 'shell32.dll,Control_RunDLL main.cpl,,2' -PassThru
                $managedProcs.Add($pCpl1)
                $att1 = $null
                for ($try = 0; $try -lt 15; $try++) {
                    Start-Sleep -Milliseconds 200
                    $att1 = Call-McpTool $mcp 'app_attach' @{ pid = $pCpl1.Id; preload = $true }
                    if (-not $att1.IsError) { break }
                }
                if ($att1.IsError) { throw "Failed to attach main.cpl,,2 (pid=$($pCpl1.Id)): $($att1.Text)" }

                $preSnap = Call-McpTool $mcp 'app_snapshot' @{ format = 'json' }
                $preSlider = $preSnap.Structured.nodes | Where-Object { $_.automation_id -eq '101' -and $_.type -eq 'Slider' } | Select-Object -First 1
                if ($null -eq $preSlider) { throw "Pointer speed slider (aid=101) not found in main.cpl,,2 snapshot." }
                if ($preSlider.runtime_id -notmatch '^42\.(\d+)$') { throw "Unexpected runtime_id for main.cpl,,2 slider: $($preSlider.runtime_id)" }
                $preSliderHwnd = [IntPtr][int64]$Matches[1]
                $tbmMin = [OrcaUiaPointerHelper]::GetTrackBarMin($preSliderHwnd)
                $tbmMax = [OrcaUiaPointerHelper]::GetTrackBarMax($preSliderHwnd)
                $origTbmPos = [OrcaUiaPointerHelper]::GetTrackBarPos($preSliderHwnd)
                $expectedReopenPos = [int][Math]::Round($targetPercent * ($tbmMax - $tbmMin) / 100.0) + $tbmMin
                $pointerEvidence['tbm_min'] = $tbmMin
                $pointerEvidence['tbm_max'] = $tbmMax
                $pointerEvidence['original_tbm_pos'] = $origTbmPos
                $pointerEvidence['expected_reopened_tbm_pos'] = $expectedReopenPos

                $pointerWriteAttempted = $true
                $setAct = Call-McpTool $mcp 'app_act' @{
                    action = 'set_value'
                    type   = 'Slider'
                    aid    = '101'
                    text   = [string]$targetPercent
                    unit   = 'percent'
                }
                $pointerEvidence.uia_applied_value = $setAct.Json.applied
                $setOk = (-not $setAct.IsError) -and ($setAct.Json.ok -eq $true) `
                    -and ($setAct.Json.applied_verified -eq $true) `
                    -and ($setAct.Json.readback.source -eq 'uia:RangeValuePattern.Value') `
                    -and ([double]$setAct.Json.readback.value -eq [double]$targetPercent)
                Add-Assertion 'V-E1.1' 'app_act set_value mutates live main.cpl pointer speed slider with verified RangeValuePattern readback' "ok=true, source=uia:RangeValuePattern.Value, value=$targetPercent, verified=true" "ok=$($setAct.Json.ok) source=$($setAct.Json.readback.source) val=$($setAct.Json.readback.value) verified=$($setAct.Json.readback.verified)" $setOk "cases/V-E1/response.json#$($setAct.Seq)"

                $okAct = Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; aid = '1' }
                if ($okAct.IsError -or $okAct.Json.ok -ne $true) {
                    throw "Clicking OK (aid=1) on main.cpl,,2 failed: $($okAct.Text)"
                }
                [void]$pCpl1.WaitForExit(3000)
                Start-Sleep -Milliseconds 250

                $readbackSpeed = [OrcaUiaPointerHelper]::GetMouseSpeed()
                $readbackRegSpeed = [string](Get-ItemProperty -Path 'HKCU:\Control Panel\Mouse' -Name 'MouseSensitivity' -ErrorAction SilentlyContinue).MouseSensitivity
                $pointerEvidence.independent_readback_speed = $readbackSpeed
                $pointerEvidence.independent_readback_registry = $readbackRegSpeed
                $osWriteOk = ($readbackSpeed -ne $origSpeed) -and ($readbackSpeed -ge 1) -and ($readbackSpeed -le 20) -and ($readbackRegSpeed -eq [string]$readbackSpeed)
                Add-Assertion 'V-E1.2' 'Independent Win32 SPI_GETMOUSESPEED and registry MouseSensitivity confirm live OS pointer speed changed from original' "changed!=orig($origSpeed), 1..20, reg==spi" "orig=$origSpeed readback_spi=$readbackSpeed readback_reg=$readbackRegSpeed" $osWriteOk 'cases/V-E1/artifacts/ve1-pointer-speed.json'

                # Reopen main.cpl,,2 to verify persistent UI readback
                $pCpl2 = Start-Process -FilePath 'rundll32.exe' -ArgumentList 'shell32.dll,Control_RunDLL main.cpl,,2' -PassThru
                $managedProcs.Add($pCpl2)
                $att2 = $null
                for ($try = 0; $try -lt 15; $try++) {
                    Start-Sleep -Milliseconds 200
                    $att2 = Call-McpTool $mcp 'app_attach' @{ pid = $pCpl2.Id; preload = $true }
                    if (-not $att2.IsError) { break }
                }
                if ($att2.IsError) { throw "Failed to re-attach main.cpl,,2 (pid=$($pCpl2.Id)): $($att2.Text)" }

                $reopenSnap = Call-McpTool $mcp 'app_snapshot' @{ format = 'json' }
                $reopenSlider = $reopenSnap.Structured.nodes | Where-Object { $_.automation_id -eq '101' -and $_.type -eq 'Slider' } | Select-Object -First 1
                $reopenPos = $null
                if ($reopenSlider -and ($reopenSlider.runtime_id -match '^42\.(\d+)$')) {
                    $sliderHwnd = [IntPtr][int64]$Matches[1]
                    $reopenPos = [OrcaUiaPointerHelper]::GetTrackBarPos($sliderHwnd)
                }
                $pointerEvidence.reopened_trackbar_pos = $reopenPos
                $reopenOk = ($null -ne $reopenSlider) -and ($reopenPos -eq $expectedReopenPos) -and ($reopenPos -ne $origTbmPos)
                Add-Assertion 'V-E1.3' 'Reopened main.cpl,,2 pointer speed slider independently persists the updated notch on its TrackBar scale' "reopen_TBM_GETPOS=$expectedReopenPos (scale $tbmMin..$tbmMax, orig=$origTbmPos)" "reopen_TBM_GETPOS=$reopenPos (spi=$readbackSpeed)" $reopenOk "cases/V-E1/response.json#$($reopenSnap.Seq)"

                [void](Call-McpTool $mcp 'app_act' @{ action = 'click'; type = 'Button'; aid = '2' })
                [void]$pCpl2.WaitForExit(3000)
                Stop-ProcSafe $pCpl2

                # Restore original pointer speed and independently verify restoration
                [OrcaUiaPointerHelper]::SetMouseSpeed($origSpeed)
                Start-Sleep -Milliseconds 150
                $restoredSpeed = [OrcaUiaPointerHelper]::GetMouseSpeed()
                $restoredRegSpeed = [string](Get-ItemProperty -Path 'HKCU:\Control Panel\Mouse' -Name 'MouseSensitivity' -ErrorAction SilentlyContinue).MouseSensitivity
                $pointerEvidence.restored_speed = $restoredSpeed
                $pointerEvidence.restored_registry_sensitivity = $restoredRegSpeed
                $restoreOk = ($restoredSpeed -eq $origSpeed) -and ($restoredRegSpeed -eq [string]$origSpeed)
                $pointerEvidence.restore_verified = $restoreOk
                Add-Assertion 'V-E1.4' 'Live Windows pointer speed is restored to original value and independently verified via SPI_GETMOUSESPEED and registry' "restored_spi=$origSpeed, restored_reg=$origSpeed" "restored_spi=$restoredSpeed restored_reg=$restoredRegSpeed" $restoreOk 'cases/V-E1/artifacts/ve1-pointer-speed.json'

                Write-Utf8 (Join-Path $artifactsDir 've1-pointer-speed.json') (($pointerEvidence | ConvertTo-Json -Depth 10) + "`n")
                $notes.Add("V-E1 pointer speed record: original_speed=$origSpeed (reg=$origRegSpeed, tbm=$origTbmPos/$tbmMin..$tbmMax), test_write=$targetPercent% (unit=percent, uia_applied=$($setAct.Json.applied)), independent_readback=$readbackSpeed (reg=$readbackRegSpeed, reopened_tbm_getpos=$reopenPos/$tbmMin..$tbmMax), restored_speed=$restoredSpeed (reg=$restoredRegSpeed, restore_verified=$restoreOk).")
                $notes.Add('V-E1 environment note: inside the sandboxed exebox Win32 desktop, UWP ms-settings:mousetouchpad activates on WinSta0\Default and is invisible to EnumWindows/UIA; V-E1 exercises Windows built-in main.cpl,,2 (msctls_trackbar32 aid=101), which writes the identical live Win32 SPI_SETMOUSESPEED / HKCU\Control Panel\Mouse\MouseSensitivity setting.')
            }
        }
    }
}
catch {
    $status = 'error'
    $exitCode = 1
    Log-Line "ERROR: $($_.Exception.ToString())"
    $notes.Add("Execution error: $($_.Exception.Message)")
}
finally {
    foreach ($p in $managedProcs) {
        Stop-ProcSafe $p
    }
    if ($Case -eq 'V-E1' -and $AllowLivePointerWrite -and $origSpeedCaptured -and $pointerWriteAttempted) {
        try {
            $currentBeforeFinally = [OrcaUiaPointerHelper]::GetMouseSpeed()
            if ($currentBeforeFinally -ne $origSpeed) {
                [OrcaUiaPointerHelper]::SetMouseSpeed($origSpeed)
                Start-Sleep -Milliseconds 100
                Log-Line "FINALLY [V-E1] Restored SPI_GETMOUSESPEED from $currentBeforeFinally back to original $origSpeed."
            }
            $finallyVerifiedSpeed = [OrcaUiaPointerHelper]::GetMouseSpeed()
            $finallyRestored = ($finallyVerifiedSpeed -eq $origSpeed)
            if ($pointerEvidence) {
                $pointerEvidence.finally_checked = $true
                $pointerEvidence.finally_restored_speed = $finallyVerifiedSpeed
                $pointerEvidence.finally_restore_ok = $finallyRestored
                Write-Utf8 (Join-Path $artifactsDir 've1-pointer-speed.json') (($pointerEvidence | ConvertTo-Json -Depth 10) + "`n")
            }
            $notes.Add("V-E1 finally safeguard verified SPI_GETMOUSESPEED=$finallyVerifiedSpeed (expected original=$origSpeed, ok=$finallyRestored).")
            if (-not $finallyRestored) {
                Log-Line "ERROR [V-E1] finally restore verification failed: expected=$origSpeed actual=$finallyVerifiedSpeed"
                if ($status -eq 'pass') { $status = 'fail'; $exitCode = 1 }
            }
        } catch {
            Log-Line "ERROR [V-E1] finally restore exception: $($_.Exception.Message)"
            $notes.Add("V-E1 finally restore exception: $($_.Exception.Message)")
            if ($status -eq 'pass') { $status = 'fail'; $exitCode = 1 }
        }
    }
}

# Save raw MCP requests & responses verbatim
Write-Utf8 (Join-Path $caseDir 'request.json') (($rawRequests | ConvertTo-Json -Depth 30) + "`n")
Write-Utf8 (Join-Path $caseDir 'response.json') (($rawResponses | ConvertTo-Json -Depth 30) + "`n")

$failures = @($assertions | Where-Object { -not $_.ok } | ForEach-Object { [ordered]@{ id = $_.id; desc = $_.desc; expected = $_.expected; actual = $_.actual } })
if ($status -eq 'pass' -and ($assertions.Count -eq 0 -or $failures.Count -gt 0)) {
    $status = 'fail'
    $exitCode = 1
}

$summary = [ordered]@{
    schema     = 'uia-evidence/1'
    case       = $Case
    status     = $status
    exit_code  = $exitCode
    started_at = $startedAt
    elapsed_ms = $swTotal.ElapsedMilliseconds
    candidate  = [ordered]@{
        git_head        = $gitHead
        git_dirty       = $gitDirty
        project_version = $projectVersion
        manifest_sha256 = $manifestSha
        build_label     = if ($buildMeta) { $buildMeta.build_label } else { '' }
    }
    env = [ordered]@{
        computer = $env:COMPUTERNAME
        os       = [System.Runtime.InteropServices.RuntimeInformation]::OSDescription
        pwsh     = [string]$PSVersionTable.PSVersion
        dotnet   = $dotnetVer
    }
    assertions = $assertions
    failures   = $failures
    notes      = $notes
}
if ($pointerEvidence) {
    $summary['pointer_speed'] = $pointerEvidence
}

Write-Utf8 (Join-Path $outRoot 'SUMMARY.json') (($summary | ConvertTo-Json -Depth 20) + "`n")

$md = New-Object System.Text.StringBuilder
[void]$md.AppendLine("# UIA Evidence Summary: $Case")
[void]$md.AppendLine("")
[void]$md.AppendLine("- Status: **$status** (exit_code=$exitCode)")
[void]$md.AppendLine("- Version: ``$projectVersion`` | HEAD: ``$gitHead`` | Dirty: ``$gitDirty``")
[void]$md.AppendLine("- Manifest SHA-256: ``$manifestSha``")
[void]$md.AppendLine("- Build: ``$($summary.candidate.build_label)``")
[void]$md.AppendLine("")
[void]$md.AppendLine("| Assertion | OK | Expected | Actual |")
[void]$md.AppendLine("|---|---|---|---|")
foreach ($a in $assertions) {
    [void]$md.AppendLine("| $($a.id) | $($a.ok) | $($a.expected) | $($a.actual) |")
}
if ($notes.Count -gt 0) {
    [void]$md.AppendLine("")
    [void]$md.AppendLine("## Notes")
    foreach ($n in $notes) { [void]$md.AppendLine("- $n") }
}
Write-Utf8 (Join-Path $outRoot 'SUMMARY.md') $md.ToString()
Write-Utf8 (Join-Path $outRoot 'run.log') (($logLines -join "`n") + "`n")

Log-Line "Completed Case=$Case status=$status exit_code=$exitCode elapsed_ms=$($swTotal.ElapsedMilliseconds)"
exit $exitCode
