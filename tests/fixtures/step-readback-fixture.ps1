param(
    [string]$Title = "OrcaStepReadbackWpfFixture",
    [ValidateSet("Normal", "Step2NoChange", "Step2MutateDistractor", "Step2MissingFile", "Step2CorruptJson")]
    [string]$Mode = "Normal",
    [string]$StateFile = "",
    [string]$TruthLogFile = "",
    [string]$VolatileAidSuffix = "v1",
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase

$refs = @(
    [System.Windows.Window].Assembly.Location,
    [System.Windows.UIElement].Assembly.Location,
    [System.Windows.DependencyObject].Assembly.Location,
    [System.Windows.Controls.ContentControl].Assembly.Location,
    [System.Windows.Automation.Peers.FrameworkElementAutomationPeer].Assembly.Location,
    [System.Windows.Interop.WindowInteropHelper].Assembly.Location,
    [System.Object].Assembly.Location,
    [System.Console].Assembly.Location,
    [System.Runtime.InteropServices.DllImportAttribute].Assembly.Location,
    [System.Threading.Tasks.Task].Assembly.Location
) | Select-Object -Unique

Add-Type -ReferencedAssemblies $refs -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation.Peers;
using System.Windows.Controls;

public sealed class StepReadbackGroupContainer : Border {
    public string UiaName { get; set; } = "";
    public string UiaAid { get; set; } = "";
    public AutomationControlType UiaControlType { get; set; } = AutomationControlType.Group;

    protected override AutomationPeer OnCreateAutomationPeer() {
        return new StepReadbackGroupContainerPeer(this);
    }

    private sealed class StepReadbackGroupContainerPeer : FrameworkElementAutomationPeer {
        private readonly StepReadbackGroupContainer _owner;
        public StepReadbackGroupContainerPeer(StepReadbackGroupContainer owner) : base(owner) { _owner = owner; }
        protected override AutomationControlType GetAutomationControlTypeCore() => _owner.UiaControlType;
        protected override string GetNameCore() => _owner.UiaName ?? "";
        protected override string GetAutomationIdCore() => _owner.UiaAid ?? "";
        protected override bool IsControlElementCore() => true;
        protected override bool IsContentElementCore() => true;
    }
}

public static class StepReadbackNative {
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_NOACTIVATE = 0x08000000L;
    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    public static void ApplyNonActivating(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return;
        long ex = GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
        SetWindowLongPtr(hwnd, GWL_EXSTYLE, new IntPtr(ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW));
        SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}
"@

$script:State = [ordered]@{
    mode       = $Mode
    step1_done = $false
    step2_done = $false
    step3_done = $false
    counter    = 0
    distractor = 0
    audit_seq  = 0
}
$script:TruthEvents = New-Object System.Collections.ArrayList
$script:ReadbackBox = $null

function Clone-StateSnapshot {
    return [ordered]@{
        mode       = $script:State.mode
        step1_done = [bool]$script:State.step1_done
        step2_done = [bool]$script:State.step2_done
        step3_done = [bool]$script:State.step3_done
        counter    = [int]$script:State.counter
        distractor = [int]$script:State.distractor
        audit_seq  = [int]$script:State.audit_seq
    }
}

function Write-AtomicUtf8([string]$TargetPath, [string]$Text) {
    if ([string]::IsNullOrWhiteSpace($TargetPath)) { return }
    $dir = [System.IO.Path]::GetDirectoryName($TargetPath)
    if (-not [string]::IsNullOrEmpty($dir)) {
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
    }
    $tmp = "$TargetPath.tmp"
    [System.IO.File]::WriteAllText($tmp, $Text, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::Move($tmp, $TargetPath, $true)
}

function Persist-TruthLog {
    if ([string]::IsNullOrWhiteSpace($TruthLogFile)) { return }
    $payload = [ordered]@{
        mode        = $Mode
        final_state = (Clone-StateSnapshot)
        events      = @($script:TruthEvents)
    }
    $json = $payload | ConvertTo-Json -Depth 6 -Compress
    Write-AtomicUtf8 $TruthLogFile ($json + "`n")
}

function Record-TruthEvent([string]$ActionName, [hashtable]$Before, [hashtable]$After, [string]$FileOutcome) {
    [void]$script:TruthEvents.Add([ordered]@{
        seq          = $script:TruthEvents.Count + 1
        timestamp    = [DateTimeOffset]::UtcNow.ToString("o")
        action       = $ActionName
        before       = $Before
        after        = $After
        file_outcome = $FileOutcome
    })
    Persist-TruthLog
}

function Persist-StateFile([string]$FileMode = "NormalJson") {
    $readoutText = "StepReadback:s1=$($script:State.step1_done);s2=$($script:State.step2_done);s3=$($script:State.step3_done);counter=$($script:State.counter);distractor=$($script:State.distractor)"
    if ($null -ne $script:ReadbackBox) {
        $script:ReadbackBox.Text = $readoutText
        [System.Windows.Automation.AutomationProperties]::SetName($script:ReadbackBox, $readoutText)
    }
    if ([string]::IsNullOrWhiteSpace($StateFile)) { return }
    if ($FileMode -eq "Delete") {
        if (Test-Path -LiteralPath $StateFile) {
            Remove-Item -LiteralPath $StateFile -Force
        }
        return
    }
    if ($FileMode -eq "CorruptJson") {
        Write-AtomicUtf8 $StateFile "{corrupted_json_step2:"
        return
    }
    $json = $script:State | ConvertTo-Json -Compress
    Write-AtomicUtf8 $StateFile ($json + "`n")
}

$win = New-Object System.Windows.Window
$win.Title = $Title
$win.Width = 580
$win.Height = 420
$win.Left = 120
$win.Top = 120
$win.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
$win.ShowActivated = $false
$win.ShowInTaskbar = $false

$rootStack = New-Object System.Windows.Controls.StackPanel
$rootStack.Margin = New-Object System.Windows.Thickness(12)

$script:ReadbackBox = New-Object System.Windows.Controls.TextBox
$script:ReadbackBox.IsReadOnly = $true
$script:ReadbackBox.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetAutomationId($script:ReadbackBox, "stepReadbackBox")
[void]$rootStack.Children.Add($script:ReadbackBox)

# Primary Group (with unnamed Pane to require full ancestor path)
$primaryGroup = New-Object StepReadbackGroupContainer
$primaryGroup.UiaName = "PrimaryFlowGroup"
$primaryGroup.UiaAid = "primaryFlowGroup"
$primaryGroup.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Group
$primaryGroup.Margin = New-Object System.Windows.Thickness(4)

$primaryPane = New-Object StepReadbackGroupContainer
$primaryPane.UiaName = ""
$primaryPane.UiaAid = ""
$primaryPane.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Pane

$primaryStack = New-Object System.Windows.Controls.StackPanel

$btn1 = New-Object System.Windows.Controls.Button
$btn1.Content = "Step1Apply"
$btn1.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetName($btn1, "Step1Apply")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($btn1, "step1Apply")
$btn1.Add_Click({
    $before = Clone-StateSnapshot
    $script:State['step1_done'] = $true
    $script:State['counter'] = [int]$script:State['counter'] + 1
    $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
    Persist-StateFile "NormalJson"
    Record-TruthEvent "Primary.Step1Apply" $before (Clone-StateSnapshot) "json_updated"
})
[void]$primaryStack.Children.Add($btn1)

$btn2 = New-Object System.Windows.Controls.Button
$btn2.Content = "Step2Apply"
$btn2.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetName($btn2, "Step2Apply")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($btn2, "step2Apply")
$btn2.Add_Click({
    $before = Clone-StateSnapshot
    $fileMode = "NormalJson"
    if ($script:State['mode'] -eq 'Step2NoChange') {
        # Deliberately leave step2_done & counter unchanged!
        Persist-StateFile "NormalJson"
        Record-TruthEvent "Primary.Step2Apply" $before (Clone-StateSnapshot) "json_no_change"
        return
    } elseif ($script:State['mode'] -eq 'Step2MutateDistractor') {
        $script:State['step2_done'] = $true
        $script:State['counter'] = [int]$script:State['counter'] + 2
        $script:State['distractor'] = [int]$script:State['distractor'] + 10
        $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
        Persist-StateFile "NormalJson"
        Record-TruthEvent "Primary.Step2Apply" $before (Clone-StateSnapshot) "json_distractor_mutated"
        return
    } elseif ($script:State['mode'] -eq 'Step2MissingFile') {
        $script:State['step2_done'] = $true
        $script:State['counter'] = [int]$script:State['counter'] + 2
        $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
        Persist-StateFile "Delete"
        Record-TruthEvent "Primary.Step2Apply" $before (Clone-StateSnapshot) "file_deleted"
        return
    } elseif ($script:State['mode'] -eq 'Step2CorruptJson') {
        $script:State['step2_done'] = $true
        $script:State['counter'] = [int]$script:State['counter'] + 2
        $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
        Persist-StateFile "CorruptJson"
        Record-TruthEvent "Primary.Step2Apply" $before (Clone-StateSnapshot) "file_corrupted"
        return
    } else {
        $script:State['step2_done'] = $true
        $script:State['counter'] = [int]$script:State['counter'] + 2
        $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
        Persist-StateFile $fileMode
        Record-TruthEvent "Primary.Step2Apply" $before (Clone-StateSnapshot) "json_updated"
    }
})
[void]$primaryStack.Children.Add($btn2)

$btn3 = New-Object System.Windows.Controls.Button
$btn3.Content = "Step3Apply"
$btn3.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetName($btn3, "Step3Apply")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($btn3, "step3Apply")
$btn3.Add_Click({
    $before = Clone-StateSnapshot
    $script:State['step3_done'] = $true
    $script:State['counter'] = [int]$script:State['counter'] + 5
    $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
    Persist-StateFile "NormalJson"
    Record-TruthEvent "Primary.Step3Apply" $before (Clone-StateSnapshot) "json_updated"
})
[void]$primaryStack.Children.Add($btn3)

$primaryPane.Child = $primaryStack
$primaryGroup.Child = $primaryPane
[void]$rootStack.Children.Add($primaryGroup)

# Distractor Group (identical button names in separate ancestor!)
$distGroup = New-Object StepReadbackGroupContainer
$distGroup.UiaName = "DistractorFlowGroup"
$distGroup.UiaAid = "distractorFlowGroup_" + $VolatileAidSuffix
$distGroup.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Group
$distGroup.Margin = New-Object System.Windows.Thickness(4)

$distPane = New-Object StepReadbackGroupContainer
$distPane.UiaName = ""
$distPane.UiaAid = ""
$distPane.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Pane

$distStack = New-Object System.Windows.Controls.StackPanel
foreach ($stepLabel in @("Step1Apply", "Step2Apply", "Step3Apply")) {
    $dBtn = New-Object System.Windows.Controls.Button
    $dBtn.Content = $stepLabel
    $dBtn.Margin = New-Object System.Windows.Thickness(4)
    [System.Windows.Automation.AutomationProperties]::SetName($dBtn, $stepLabel)
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($dBtn, "dist_" + $stepLabel + "_" + $VolatileAidSuffix)
    $capturedLabel = $stepLabel
    $dBtn.Add_Click({
        $before = Clone-StateSnapshot
        $script:State['distractor'] = [int]$script:State['distractor'] + 100
        $script:State['audit_seq'] = [int]$script:State['audit_seq'] + 1
        Persist-StateFile "NormalJson"
        Record-TruthEvent ("Distractor." + $capturedLabel) $before (Clone-StateSnapshot) "json_distractor_target_hit"
    }.GetNewClosure())
    [void]$distStack.Children.Add($dBtn)
}

$distPane.Child = $distStack
$distGroup.Child = $distPane
[void]$rootStack.Children.Add($distGroup)

$win.Content = $rootStack
Persist-StateFile "NormalJson"
Persist-TruthLog

$win.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    [StepReadbackNative]::ApplyNonActivating($helper.Handle)
})

$win.Add_ContentRendered({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    $hwndDec = $helper.Handle.ToInt64()
    [StepReadbackNative]::ApplyNonActivating($helper.Handle)
    Persist-StateFile "NormalJson"
    Persist-TruthLog
    if (-not $Quiet) {
        $info = [ordered]@{
            pid            = $PID
            hwnd           = $hwndDec
            hwnd_hex       = ("0x{0:X}" -f $hwndDec)
            title          = $win.Title
            mode           = $Mode
            state_file     = $StateFile
            truth_log_file = $TruthLogFile
        } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine("READY:" + $info)
        [Console]::Out.Flush()
    }
    [System.Threading.Tasks.Task]::Run([Action]{
        while ($true) {
            $line = [Console]::In.ReadLine()
            if ($null -eq $line -or $line.Trim() -eq 'quit') {
                try {
                    $win.Dispatcher.Invoke([Action]{ $win.Close() })
                } catch {}
                break
            }
        }
    }) | Out-Null
})

$app = New-Object System.Windows.Application
[void]$app.Run($win)
