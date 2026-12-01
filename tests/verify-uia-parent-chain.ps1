param(
    [Parameter(Mandatory = $true)]
    [long]$Hwnd,

    [Parameter(Mandatory = $true)]
    [string]$SamplesJsonPath
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$samples = Get-Content -LiteralPath $SamplesJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json -Depth 30
if ($samples -isnot [System.Collections.IEnumerable] -or $samples -is [string]) {
    $samples = @($samples)
}

$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
if ($null -eq $root) {
    throw "Could not acquire UIA AutomationElement from HWND $Hwnd"
}

function Normalize-ControlType([System.Windows.Automation.ControlType]$ct) {
    if ($null -eq $ct) { return $null }
    $prog = $ct.ProgrammaticName
    if ($prog -and $prog.StartsWith("ControlType.")) {
        return $prog.Substring("ControlType.".Length)
    }
    return $prog
}

function Get-RuntimeIdString([System.Windows.Automation.AutomationElement]$el) {
    try {
        $rid = $el.GetRuntimeId()
        if ($rid -and $rid.Length -gt 0) {
            return ($rid -join '.')
        }
    } catch {}
    return $null
}

function Find-TargetElement([System.Windows.Automation.AutomationElement]$rootEl, $sample) {
    $targetRid = if ($null -ne $sample.runtime_id) { [string]$sample.runtime_id } else { "" }
    $targetName = if ($null -ne $sample.name) { [string]$sample.name } else { $null }
    $targetAid = if ($null -ne $sample.automation_id) { [string]$sample.automation_id } else { $null }
    $targetType = if ($null -ne $sample.type) { [string]$sample.type } else { $null }

    # Bounded BFS using RawViewWalker (independent of FlaUI and FindAllDescendants)
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $queue = New-Object System.Collections.Generic.Queue[object]
    $queue.Enqueue(@{ El = $rootEl; Depth = -1 })
    $visited = 0
    $maxVisit = 5000
    $fallbackHits = New-Object System.Collections.Generic.List[object]

    while ($queue.Count -gt 0 -and $visited -lt $maxVisit) {
        $cur = $queue.Dequeue()
        $el = $cur.El
        $d = $cur.Depth
        $child = $null
        try { $child = $walker.GetFirstChild($el) } catch { $child = $null }
        while ($null -ne $child -and $visited -lt $maxVisit) {
            $visited++
            $rid = Get-RuntimeIdString $child
            if (-not [string]::IsNullOrEmpty($targetRid) -and $rid -eq $targetRid) {
                return @{ Element = $child; Method = 'runtime_id'; Visited = $visited }
            }
            try {
                $ct = Normalize-ControlType $child.Current.ControlType
                $nm = $child.Current.Name
                $aid = $child.Current.AutomationId
                $ctOk = [string]::IsNullOrEmpty($targetType) -or ($ct -eq $targetType)
                $nmOk = ($null -eq $targetName) -or ($nm -eq $targetName)
                $aidOk = if ([string]::IsNullOrEmpty($targetAid)) { [string]::IsNullOrEmpty($aid) } else { $aid -eq $targetAid }
                if ($ctOk -and $nmOk -and $aidOk) {
                    $fallbackHits.Add($child)
                }
            } catch {}
            $queue.Enqueue(@{ El = $child; Depth = ($d + 1) })
            try { $child = $walker.GetNextSibling($child) } catch { $child = $null }
        }
    }

    if ($fallbackHits.Count -eq 1) {
        return @{ Element = $fallbackHits[0]; Method = 'unique_attributes_fallback'; Visited = $visited }
    }
    return @{ Element = $null; Method = if ($fallbackHits.Count -gt 1) { "ambiguous_$($fallbackHits.Count)" } else { 'not_found' }; Visited = $visited }
}

function Walk-ParentChain([System.Windows.Automation.AutomationElement]$el, [System.Windows.Automation.AutomationElement]$rootEl, [System.Windows.Automation.TreeWalker]$walker) {
    $rootRid = Get-RuntimeIdString $rootEl
    $rootHwnd = 0
    try { $rootHwnd = $rootEl.Current.NativeWindowHandle } catch {}
    $chain = New-Object System.Collections.Generic.List[object]
    $cur = $null
    try { $cur = $walker.GetParent($el) } catch { $cur = $null }
    $guard = 0
    $reachedRoot = $false
    while ($null -ne $cur -and $guard -lt 128) {
        $guard++
        $curRid = Get-RuntimeIdString $cur
        $curHwnd = 0
        try { $curHwnd = $cur.Current.NativeWindowHandle } catch {}
        $ct = $null
        $nm = $null
        $aid = $null
        $off = $null
        try { $ct = Normalize-ControlType $cur.Current.ControlType } catch {}
        try { $nm = if ($null -eq $cur.Current.Name) { "" } else { [string]$cur.Current.Name } } catch { $nm = $null }
        try {
            $rawAid = $cur.Current.AutomationId
            $aid = if ([string]::IsNullOrEmpty($rawAid)) { $null } else { [string]$rawAid }
        } catch { $aid = $null }
        try { $off = [bool]$cur.Current.IsOffscreen } catch { $off = $null }

        $isRoot = ($curHwnd -ne 0 -and $rootHwnd -ne 0 -and $curHwnd -eq $rootHwnd) -or (-not [string]::IsNullOrEmpty($rootRid) -and $curRid -eq $rootRid)
        $chain.Add([ordered]@{
            is_window_root = $isRoot
            automation_id = $aid
            name = $nm
            type = $ct
            is_offscreen = $off
        })
        if ($isRoot) {
            $reachedRoot = $true
            break
        }
        try { $cur = $walker.GetParent($cur) } catch { $cur = $null }
    }
    $chain.Reverse()
    return [ordered]@{
        reached_root = $reachedRoot
        chain = $chain
    }
}

function Convert-WalkToTupleList($walk) {
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($item in $walk.chain) {
        if ($item.is_window_root) { continue }
        $seg = New-Object System.Collections.Generic.List[object]
        $seg.Add($item.automation_id)
        $seg.Add($item.name)
        $seg.Add($item.type)
        $list.Add($seg)
    }
    return $list
}

function Serialize-TupleList($tupleList) {
    if ($null -eq $tupleList -or $tupleList.Count -eq 0) { return "[]" }
    return (ConvertTo-Json -InputObject $tupleList -Depth 10 -Compress)
}

function Normalize-SamplePath($samplePath) {
    $list = New-Object System.Collections.Generic.List[object]
    if ($null -ne $samplePath) {
        foreach ($seg in $samplePath) {
            $s = New-Object System.Collections.Generic.List[object]
            $s.Add($seg[0])
            $s.Add($seg[1])
            $s.Add($seg[2])
            $list.Add($s)
        }
    }
    return $list
}

$results = New-Object System.Collections.Generic.List[object]
foreach ($sample in $samples) {
    $found = Find-TargetElement $root $sample
    if ($null -eq $found.Element) {
        $results.Add([ordered]@{
            id = $sample.id
            name = $sample.name
            type = $sample.type
            runtime_id = $sample.runtime_id
            found = $false
            lookup_method = $found.Method
            visited = $found.Visited
            matched_control_view = $false
            matched_raw_view = $false
            exact_match = $false
        })
        continue
    }

    $rawWalk = Walk-ParentChain $found.Element $root ([System.Windows.Automation.TreeWalker]::RawViewWalker)
    $ctrlWalk = Walk-ParentChain $found.Element $root ([System.Windows.Automation.TreeWalker]::ControlViewWalker)

    $expectedList = Normalize-SamplePath $sample.ancestor_path
    $rawTuples = Convert-WalkToTupleList $rawWalk
    $ctrlTuples = Convert-WalkToTupleList $ctrlWalk

    $expectedJson = Serialize-TupleList $expectedList
    $rawJson = Serialize-TupleList $rawTuples
    $ctrlJson = Serialize-TupleList $ctrlTuples

    $rawMatch = $rawWalk.reached_root -and ($rawJson -eq $expectedJson)
    $ctrlMatch = $ctrlWalk.reached_root -and ($ctrlJson -eq $expectedJson)

    $results.Add([ordered]@{
        id = $sample.id
        name = $sample.name
        type = $sample.type
        runtime_id = $sample.runtime_id
        found = $true
        lookup_method = $found.Method
        visited = $found.Visited
        collector_ancestor_path = $expectedList
        independent_control_view_reached_root = $ctrlWalk.reached_root
        independent_control_view_path = $ctrlTuples
        independent_raw_view_reached_root = $rawWalk.reached_root
        independent_raw_view_path = $rawTuples
        matched_control_view = $ctrlMatch
        matched_raw_view = $rawMatch
        exact_match = ($ctrlMatch -or $rawMatch)
    })
}

$output = [ordered]@{
    hwnd = $Hwnd
    hwnd_hex = ("0x{0:X}" -f $Hwnd)
    sampled_count = $results.Count
    found_count = @($results | Where-Object { $_.found }).Count
    exact_match_count = @($results | Where-Object { $_.exact_match }).Count
    control_view_match_count = @($results | Where-Object { $_.matched_control_view }).Count
    raw_view_match_count = @($results | Where-Object { $_.matched_raw_view }).Count
    items = $results
}

ConvertTo-Json -InputObject $output -Depth 20
