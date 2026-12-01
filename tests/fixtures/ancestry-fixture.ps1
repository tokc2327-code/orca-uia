param(
    [string]$Title = "OrcaUiaAncestryFixture",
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
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation.Peers;
using System.Windows.Controls;
using System.Windows.Interop;

public sealed class AncestryGroupContainer : Border {
    public string UiaName { get; set; } = "";
    public string UiaAid { get; set; } = "";
    public AutomationControlType UiaControlType { get; set; } = AutomationControlType.Group;
    public bool ForceOffscreen { get; set; } = false;

    protected override AutomationPeer OnCreateAutomationPeer() {
        return new AncestryGroupContainerPeer(this);
    }

    private sealed class AncestryGroupContainerPeer : FrameworkElementAutomationPeer {
        private readonly AncestryGroupContainer _owner;
        public AncestryGroupContainerPeer(AncestryGroupContainer owner) : base(owner) { _owner = owner; }
        protected override AutomationControlType GetAutomationControlTypeCore() => _owner.UiaControlType;
        protected override string GetNameCore() => _owner.UiaName ?? "";
        protected override string GetAutomationIdCore() => _owner.UiaAid ?? "";
        protected override bool IsControlElementCore() => true;
        protected override bool IsContentElementCore() => true;
        protected override bool IsOffscreenCore() => _owner.ForceOffscreen;
    }
}

public static class AncestryFixtureNative {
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

function New-Btn([string]$label, [string]$aid = "") {
    $b = New-Object System.Windows.Controls.Button
    $b.Content = $label
    $b.Margin = New-Object System.Windows.Thickness(4)
    $b.Padding = New-Object System.Windows.Thickness(8, 3, 8, 3)
    [System.Windows.Automation.AutomationProperties]::SetName($b, $label)
    if ($aid) {
        [System.Windows.Automation.AutomationProperties]::SetAutomationId($b, $aid)
    }
    return $b
}

function New-Container([string]$name, [string]$aid, [System.Windows.Automation.Peers.AutomationControlType]$ct, [bool]$offscreen = $false) {
    $c = New-Object AncestryGroupContainer
    $c.UiaName = $name
    $c.UiaAid = $aid
    $c.UiaControlType = $ct
    $c.ForceOffscreen = $offscreen
    $c.Margin = New-Object System.Windows.Thickness(4)
    return $c
}

$win = New-Object System.Windows.Window
$win.Title = $Title
$win.Width = 560
$win.Height = 460
$win.Left = 60
$win.Top = 60
$win.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
$win.ShowActivated = $false
$win.ShowInTaskbar = $false

# Root StackPanel is non-UIAutomation-peer layout container in WPF, so its children appear directly under Window!
$rootStack = New-Object System.Windows.Controls.StackPanel
$rootStack.Margin = New-Object System.Windows.Thickness(10)

# 1. Direct child of Window (depth 0)
$rootDirectBtn = New-Btn "RootDirectBtn" "rootDirectAid"
[void]$rootStack.Children.Add($rootDirectBtn)

# 2. Branch Alpha: Window -> Group "BranchAlpha" (named, filtered under interactive_only=true)
#    -> Pane "" (confirmed system unnamed, filtered under both interactive_only=true/false)
#    -> Button "SharedAction" (no AutomationId) + Text "AlphaNote" (non-interactive)
$alphaGroup = New-Container "BranchAlpha" "branchAlphaGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $false
$alphaUnnamed = New-Container "" "" ([System.Windows.Automation.Peers.AutomationControlType]::Pane) $false
$alphaInner = New-Object System.Windows.Controls.StackPanel
$alphaBtn = New-Btn "SharedAction" ""
$alphaLabel = New-Object System.Windows.Controls.TextBlock
$alphaLabel.Text = "AlphaNote"
[void]$alphaInner.Children.Add($alphaBtn)
[void]$alphaInner.Children.Add($alphaLabel)
$alphaUnnamed.Child = $alphaInner
$alphaGroup.Child = $alphaUnnamed
[void]$rootStack.Children.Add($alphaGroup)

# 3. Branch Beta: Window -> Group "BranchBeta" (named, filtered under interactive_only=true)
#    -> Pane "" (confirmed system unnamed, identical immediate parent to Branch Alpha!)
#    -> Button "SharedAction" (same name & type, no AutomationId -> disambiguated only by full ancestry!)
$betaGroup = New-Container "BranchBeta" "branchBetaGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $false
$betaUnnamed = New-Container "" "" ([System.Windows.Automation.Peers.AutomationControlType]::Pane) $false
$betaInner = New-Object System.Windows.Controls.StackPanel
$betaBtn = New-Btn "SharedAction" ""
[void]$betaInner.Children.Add($betaBtn)
$betaUnnamed.Child = $betaInner
$betaGroup.Child = $betaUnnamed
[void]$rootStack.Children.Add($betaGroup)

# 4. Offscreen Ancestor Branch: Window -> Group "OffscreenAncestor" (ForceOffscreen=true, filtered by exclude_offscreen!)
#    -> Button "ChildUnderOffscreen" (visible on screen, IsOffscreen=false -> emitted!)
$offscreenGroup = New-Container "OffscreenAncestor" "offscreenAncestorGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $true
$offscreenChild = New-Btn "ChildUnderOffscreen" ""
$offscreenGroup.Child = $offscreenChild
[void]$rootStack.Children.Add($offscreenGroup)

# 5. Ambiguous Siblings Branch: Window -> Group "AmbiguousGroup" -> two identical Button "DuplicateSibling" (no Aid)
$ambigGroup = New-Container "AmbiguousGroup" "ambiguousGroup" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $false
$ambigInner = New-Object System.Windows.Controls.StackPanel
[void]$ambigInner.Children.Add((New-Btn "DuplicateSibling" ""))
[void]$ambigInner.Children.Add((New-Btn "DuplicateSibling" ""))
$ambigGroup.Child = $ambigInner
[void]$rootStack.Children.Add($ambigGroup)

# 6. Deep Branch (depth 3 leaf): Window -> DeepLevel1 (d0) -> DeepLevel2 (d1) -> DeepLevel3 (d2) -> Button "DeepLeafBtn" (d3)
$deep1 = New-Container "DeepLevel1" "deepLevel1" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $false
$deep2 = New-Container "DeepLevel2" "deepLevel2" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $false
$deep3 = New-Container "DeepLevel3" "deepLevel3" ([System.Windows.Automation.Peers.AutomationControlType]::Group) $false
$deepLeaf = New-Btn "DeepLeafBtn" ""
$deep3.Child = $deepLeaf
$deep2.Child = $deep3
$deep1.Child = $deep2
[void]$rootStack.Children.Add($deep1)

$win.Content = $rootStack

$win.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    [AncestryFixtureNative]::ApplyNonActivating($helper.Handle)
})

$win.Add_ContentRendered({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    $hwndDec = $helper.Handle.ToInt64()
    [AncestryFixtureNative]::ApplyNonActivating($helper.Handle)
    if (-not $Quiet) {
        $info = [ordered]@{
            pid = $PID
            hwnd = $hwndDec
            hwnd_hex = ("0x{0:X}" -f $hwndDec)
            title = $win.Title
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
