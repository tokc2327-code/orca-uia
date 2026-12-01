param(
    [string]$Title = "OrcaUiaPathFixture",
    [string]$VolatileAidSuffix = "v1",
    [string]$CountsFile = "",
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
using System.Windows.Interop;

public sealed class PathGroupContainer : Border {
    public string UiaName { get; set; } = "";
    public string UiaAid { get; set; } = "";
    public AutomationControlType UiaControlType { get; set; } = AutomationControlType.Group;

    protected override AutomationPeer OnCreateAutomationPeer() {
        return new PathGroupContainerPeer(this);
    }

    private sealed class PathGroupContainerPeer : FrameworkElementAutomationPeer {
        private readonly PathGroupContainer _owner;
        public PathGroupContainerPeer(PathGroupContainer owner) : base(owner) { _owner = owner; }
        protected override AutomationControlType GetAutomationControlTypeCore() => _owner.UiaControlType;
        protected override string GetNameCore() => _owner.UiaName ?? "";
        protected override string GetAutomationIdCore() => _owner.UiaAid ?? "";
        protected override bool IsControlElementCore() => true;
        protected override bool IsContentElementCore() => true;
    }
}

public static class PathFixtureNative {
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

$script:Counts = [ordered]@{
    root_direct         = 0
    alpha_shared        = 0
    beta_shared         = 0
    volatile_target     = 0
    volatile_distractor = 0
    dup_sibling_1       = 0
    dup_sibling_2       = 0
    deep_leaf           = 0
    total_clicks        = 0
}

$script:StatusBox = $null

function Save-Counts {
    $summaryLine = "root=$($script:Counts.root_direct);alpha=$($script:Counts.alpha_shared);beta=$($script:Counts.beta_shared);vtarget=$($script:Counts.volatile_target);vdistract=$($script:Counts.volatile_distractor);dup1=$($script:Counts.dup_sibling_1);dup2=$($script:Counts.dup_sibling_2);deep=$($script:Counts.deep_leaf);total=$($script:Counts.total_clicks)"
    if ($null -ne $script:StatusBox) {
        $script:StatusBox.Text = $summaryLine
    }
    if (-not [string]::IsNullOrWhiteSpace($CountsFile)) {
        $dir = [System.IO.Path]::GetDirectoryName($CountsFile)
        if (-not [string]::IsNullOrEmpty($dir)) {
            [System.IO.Directory]::CreateDirectory($dir) | Out-Null
        }
        $json = $script:Counts | ConvertTo-Json -Compress
        $tmp = "$CountsFile.tmp"
        [System.IO.File]::WriteAllText($tmp, $json + "`n", [System.Text.UTF8Encoding]::new($false))
        [System.IO.File]::Move($tmp, $CountsFile, $true)
    }
}

function New-TrackedBtn([string]$label, [string]$countKey, [string]$aid = "") {
    $b = New-Object System.Windows.Controls.Button
    $b.Content = $label
    $b.Tag = $countKey
    $b.Margin = New-Object System.Windows.Thickness(4)
    $b.Padding = New-Object System.Windows.Thickness(8, 3, 8, 3)
    [System.Windows.Automation.AutomationProperties]::SetName($b, $label)
    if (-not [string]::IsNullOrEmpty($aid)) {
        [System.Windows.Automation.AutomationProperties]::SetAutomationId($b, $aid)
    }
    $b.Add_Click({
        param($sender, $e)
        $k = [string]$sender.Tag
        $script:Counts[$k] = [int]$script:Counts[$k] + 1
        $script:Counts['total_clicks'] = [int]$script:Counts['total_clicks'] + 1
        Save-Counts
    })
    return $b
}

function New-Container([string]$name, [string]$aid, [System.Windows.Automation.Peers.AutomationControlType]$ct) {
    $c = New-Object PathGroupContainer
    $c.UiaName = $name
    $c.UiaAid = $aid
    $c.UiaControlType = $ct
    $c.Margin = New-Object System.Windows.Thickness(3)
    return $c
}

$win = New-Object System.Windows.Window
$win.Title = $Title
$win.Width = 600
$win.Height = 520
$win.Left = 80
$win.Top = 80
$win.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
$win.ShowActivated = $false
$win.ShowInTaskbar = $false

$rootStack = New-Object System.Windows.Controls.StackPanel
$rootStack.Margin = New-Object System.Windows.Thickness(10)

# Status readback textbox (read-only)
$script:StatusBox = New-Object System.Windows.Controls.TextBox
$script:StatusBox.IsReadOnly = $true
$script:StatusBox.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetName($script:StatusBox, "PathFixtureCounts")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($script:StatusBox, "pathFixtureCounts")
[void]$rootStack.Children.Add($script:StatusBox)

# 1. Direct child of Window (depth 0)
$rootDirectBtn = New-TrackedBtn "RootDirectBtn" "root_direct" "rootDirectAid"
[void]$rootStack.Children.Add($rootDirectBtn)

# 2. Same-name Branch Alpha: Window -> Group "BranchAlpha" -> Pane "" -> Button "SharedAction"
$alphaGroup = New-Container "BranchAlpha" "branchAlphaGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$alphaUnnamed = New-Container "" "" ([System.Windows.Automation.Peers.AutomationControlType]::Pane)
$alphaInner = New-Object System.Windows.Controls.StackPanel
[void]$alphaInner.Children.Add((New-TrackedBtn "SharedAction" "alpha_shared" ""))
$alphaUnnamed.Child = $alphaInner
$alphaGroup.Child = $alphaUnnamed
[void]$rootStack.Children.Add($alphaGroup)

# 3. Same-name Branch Beta: Window -> Group "BranchBeta" -> Pane "" -> Button "SharedAction"
$betaGroup = New-Container "BranchBeta" "branchBetaGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$betaUnnamed = New-Container "" "" ([System.Windows.Automation.Peers.AutomationControlType]::Pane)
$betaInner = New-Object System.Windows.Controls.StackPanel
[void]$betaInner.Children.Add((New-TrackedBtn "SharedAction" "beta_shared" ""))
$betaUnnamed.Child = $betaInner
$betaGroup.Child = $betaUnnamed
[void]$rootStack.Children.Add($betaGroup)

# 4. Volatile AutomationId Target Branch (AutomationId changes across windows/processes!)
$vTargetGroup = New-Container "VolatileTargetGroup" ("volatileTargetGroup_" + $VolatileAidSuffix) ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$vTargetUnnamed = New-Container "" "" ([System.Windows.Automation.Peers.AutomationControlType]::Pane)
$vTargetInner = New-Object System.Windows.Controls.StackPanel
[void]$vTargetInner.Children.Add((New-TrackedBtn "VolatileAction" "volatile_target" ("volatileAction_" + $VolatileAidSuffix)))
$vTargetUnnamed.Child = $vTargetInner
$vTargetGroup.Child = $vTargetUnnamed
[void]$rootStack.Children.Add($vTargetGroup)

# 5. Volatile AutomationId Distractor Branch (identical button Name "VolatileAction" under a different ancestor)
$vDistractGroup = New-Container "VolatileDistractorGroup" ("volatileDistractorGroup_" + $VolatileAidSuffix) ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$vDistractUnnamed = New-Container "" "" ([System.Windows.Automation.Peers.AutomationControlType]::Pane)
$vDistractInner = New-Object System.Windows.Controls.StackPanel
[void]$vDistractInner.Children.Add((New-TrackedBtn "VolatileAction" "volatile_distractor" ("volatileDistractor_" + $VolatileAidSuffix)))
$vDistractUnnamed.Child = $vDistractInner
$vDistractGroup.Child = $vDistractUnnamed
[void]$rootStack.Children.Add($vDistractGroup)

# 6. Ambiguous Siblings Branch (two identical buttons at the exact same path)
$ambigGroup = New-Container "AmbiguousGroup" "ambiguousGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$ambigInner = New-Object System.Windows.Controls.StackPanel
[void]$ambigInner.Children.Add((New-TrackedBtn "DuplicateSibling" "dup_sibling_1" ""))
[void]$ambigInner.Children.Add((New-TrackedBtn "DuplicateSibling" "dup_sibling_2" ""))
$ambigGroup.Child = $ambigInner
[void]$rootStack.Children.Add($ambigGroup)

# 7. Deep Branch (depth 3 leaf)
$deep1 = New-Container "DeepLevel1" "deepLevel1" ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$deep2 = New-Container "DeepLevel2" "deepLevel2" ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$deep3 = New-Container "DeepLevel3" "deepLevel3" ([System.Windows.Automation.Peers.AutomationControlType]::Group)
$deep3.Child = (New-TrackedBtn "DeepLeafBtn" "deep_leaf" "deepLeafBtn")
$deep2.Child = $deep3
$deep1.Child = $deep2
[void]$rootStack.Children.Add($deep1)

$win.Content = $rootStack
Save-Counts

$win.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    [PathFixtureNative]::ApplyNonActivating($helper.Handle)
})

$win.Add_ContentRendered({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    $hwndDec = $helper.Handle.ToInt64()
    [PathFixtureNative]::ApplyNonActivating($helper.Handle)
    Save-Counts
    if (-not $Quiet) {
        $info = [ordered]@{
            pid                 = $PID
            hwnd                = $hwndDec
            hwnd_hex            = ("0x{0:X}" -f $hwndDec)
            title               = $win.Title
            volatile_aid_suffix = $VolatileAidSuffix
            counts_file         = $CountsFile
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
