param(
    [string]$Title = "OrcaUiaSemanticDriftFixture",
    [ValidateSet("Normal", "SemanticDrift", "MissingTarget", "UntrustedReadback")]
    [string]$Mode = "Normal",
    [string]$StateFile = "",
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

public sealed class SemanticGroupContainer : Border {
    public string UiaName { get; set; } = "";
    public string UiaAid { get; set; } = "";
    public AutomationControlType UiaControlType { get; set; } = AutomationControlType.Group;

    protected override AutomationPeer OnCreateAutomationPeer() {
        return new SemanticGroupContainerPeer(this);
    }

    private sealed class SemanticGroupContainerPeer : FrameworkElementAutomationPeer {
        private readonly SemanticGroupContainer _owner;
        public SemanticGroupContainerPeer(SemanticGroupContainer owner) : base(owner) { _owner = owner; }
        protected override AutomationControlType GetAutomationControlTypeCore() => _owner.UiaControlType;
        protected override string GetNameCore() => _owner.UiaName ?? "";
        protected override string GetAutomationIdCore() => _owner.UiaAid ?? "";
        protected override bool IsControlElementCore() => true;
        protected override bool IsContentElementCore() => true;
    }
}

public static class SemanticFixtureNative {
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
    mode        = $Mode
    applied     = 0
    side_effect = 0
    clicks      = 0
}
$script:ReadbackBox = $null

function Save-SemanticState {
    $readoutText = if ($script:State.mode -eq 'UntrustedReadback') {
        'SemanticReadback:MASKED_UNTRUSTED'
    } else {
        "SemanticReadback:applied=$($script:State.applied);side_effect=$($script:State.side_effect)"
    }
    if ($null -ne $script:ReadbackBox) {
        $script:ReadbackBox.Text = $readoutText
        [System.Windows.Automation.AutomationProperties]::SetName($script:ReadbackBox, $readoutText)
    }
    if (-not [string]::IsNullOrWhiteSpace($StateFile)) {
        $dir = [System.IO.Path]::GetDirectoryName($StateFile)
        if (-not [string]::IsNullOrEmpty($dir)) {
            [System.IO.Directory]::CreateDirectory($dir) | Out-Null
        }
        $json = $script:State | ConvertTo-Json -Compress
        $tmp = "$StateFile.tmp"
        [System.IO.File]::WriteAllText($tmp, $json + "`n", [System.Text.UTF8Encoding]::new($false))
        [System.IO.File]::Move($tmp, $StateFile, $true)
    }
}

$win = New-Object System.Windows.Window
$win.Title = $Title
$win.Width = 520
$win.Height = 320
$win.Left = 90
$win.Top = 90
$win.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
$win.ShowActivated = $false
$win.ShowInTaskbar = $false

$rootStack = New-Object System.Windows.Controls.StackPanel
$rootStack.Margin = New-Object System.Windows.Thickness(12)

$script:ReadbackBox = New-Object System.Windows.Controls.TextBox
$script:ReadbackBox.IsReadOnly = $true
$script:ReadbackBox.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetAutomationId($script:ReadbackBox, "semanticReadbackBox")
[void]$rootStack.Children.Add($script:ReadbackBox)

$group = New-Object SemanticGroupContainer
$group.UiaName = "SemanticControlGroup"
$group.UiaAid = "semanticControlGroup"
$group.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Group
$group.Margin = New-Object System.Windows.Thickness(4)

$pane = New-Object SemanticGroupContainer
$pane.UiaName = ""
$pane.UiaAid = ""
$pane.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Pane

$inner = New-Object System.Windows.Controls.StackPanel
if ($Mode -ne 'MissingTarget') {
    $btn = New-Object System.Windows.Controls.Button
    $btn.Content = "ApplySemanticAction"
    $btn.Margin = New-Object System.Windows.Thickness(4)
    $btn.Padding = New-Object System.Windows.Thickness(10, 4, 10, 4)
    [System.Windows.Automation.AutomationProperties]::SetName($btn, "ApplySemanticAction")
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($btn, "applySemanticAction")
    $btn.Add_Click({
        $script:State['clicks'] = [int]$script:State['clicks'] + 1
        if ($script:State['mode'] -eq 'SemanticDrift') {
            # Semantic drift: UIA Invoke succeeds on the exact same control, but expected 'applied' does NOT increment and wrong 'side_effect' increments!
            $script:State['side_effect'] = [int]$script:State['side_effect'] + 1
        } else {
            $script:State['applied'] = [int]$script:State['applied'] + 1
        }
        Save-SemanticState
    })
    [void]$inner.Children.Add($btn)
}

# Distractor button with same label in a separate group (proving path selector disambiguation!)
$distractorGroup = New-Object SemanticGroupContainer
$distractorGroup.UiaName = "SemanticDistractorGroup"
$distractorGroup.UiaAid = "semanticDistractorGroup"
$distractorGroup.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Group
$distractorGroup.Margin = New-Object System.Windows.Thickness(4)
$distractorBtn = New-Object System.Windows.Controls.Button
$distractorBtn.Content = "ApplySemanticAction"
$distractorBtn.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetName($distractorBtn, "ApplySemanticAction")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($distractorBtn, "distractorSemanticAction")
$distractorBtn.Add_Click({
    $script:State['side_effect'] = [int]$script:State['side_effect'] + 10
    Save-SemanticState
})
$distractorGroup.Child = $distractorBtn

$pane.Child = $inner
$group.Child = $pane
[void]$rootStack.Children.Add($group)
[void]$rootStack.Children.Add($distractorGroup)

$win.Content = $rootStack
Save-SemanticState

$win.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    [SemanticFixtureNative]::ApplyNonActivating($helper.Handle)
})

$win.Add_ContentRendered({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    $hwndDec = $helper.Handle.ToInt64()
    [SemanticFixtureNative]::ApplyNonActivating($helper.Handle)
    Save-SemanticState
    if (-not $Quiet) {
        $info = [ordered]@{
            pid        = $PID
            hwnd       = $hwndDec
            hwnd_hex   = ("0x{0:X}" -f $hwndDec)
            title      = $win.Title
            mode       = $Mode
            state_file = $StateFile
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
