param(
    [string]$Title = "OrcaGenericSkillWpfFixture",
    [ValidateSet("Normal", "SemanticDrift", "UntrustedReadback", "MissingTarget", "AmbiguousTarget", "DisabledTarget")]
    [string]$Mode = "Normal",
    [string]$StateFile = "",
    [string]$OutputFile = "",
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

public sealed class GenericSkillGroupContainer : Border {
    public string UiaName { get; set; } = "";
    public string UiaAid { get; set; } = "";
    public AutomationControlType UiaControlType { get; set; } = AutomationControlType.Group;

    protected override AutomationPeer OnCreateAutomationPeer() {
        return new GenericSkillGroupContainerPeer(this);
    }

    private sealed class GenericSkillGroupContainerPeer : FrameworkElementAutomationPeer {
        private readonly GenericSkillGroupContainer _owner;
        public GenericSkillGroupContainerPeer(GenericSkillGroupContainer owner) : base(owner) { _owner = owner; }
        protected override AutomationControlType GetAutomationControlTypeCore() => _owner.UiaControlType;
        protected override string GetNameCore() => _owner.UiaName ?? "";
        protected override string GetAutomationIdCore() => _owner.UiaAid ?? "";
        protected override bool IsControlElementCore() => true;
        protected override bool IsContentElementCore() => true;
    }
}

public static class GenericFixtureNative {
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
    mode             = $Mode
    applied          = 0
    distractor       = 0
    file_writes      = 0
    last_entry_text  = ""
}
$script:ReadbackBox = $null
$script:EntryBox = $null

function Save-GenericState {
    $readoutText = if ($script:State.mode -eq 'UntrustedReadback') {
        'GenericReadback:MASKED_UNTRUSTED'
    } else {
        "GenericReadback:applied=$($script:State.applied);distractor=$($script:State.distractor);file_writes=$($script:State.file_writes)"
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
$win.Width = 560
$win.Height = 380
$win.Left = 100
$win.Top = 100
$win.WindowStartupLocation = [System.Windows.WindowStartupLocation]::Manual
$win.ShowActivated = $false
$win.ShowInTaskbar = $false

$rootStack = New-Object System.Windows.Controls.StackPanel
$rootStack.Margin = New-Object System.Windows.Thickness(12)

$script:ReadbackBox = New-Object System.Windows.Controls.TextBox
$script:ReadbackBox.IsReadOnly = $true
$script:ReadbackBox.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetAutomationId($script:ReadbackBox, "genericReadbackBox")
[void]$rootStack.Children.Add($script:ReadbackBox)

# Primary Group (with unnamed Pane to require full ancestor path)
$primaryGroup = New-Object GenericSkillGroupContainer
$primaryGroup.UiaName = "PrimaryWorkGroup"
$primaryGroup.UiaAid = "primaryWorkGroup"
$primaryGroup.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Group
$primaryGroup.Margin = New-Object System.Windows.Thickness(4)

$primaryPane = New-Object GenericSkillGroupContainer
$primaryPane.UiaName = ""
$primaryPane.UiaAid = ""
$primaryPane.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Pane

$primaryStack = New-Object System.Windows.Controls.StackPanel

if ($Mode -ne 'MissingTarget') {
    $script:EntryBox = New-Object System.Windows.Controls.TextBox
    $script:EntryBox.Margin = New-Object System.Windows.Thickness(4)
    $script:EntryBox.Text = ""
    $script:EntryBox.IsEnabled = ($Mode -ne 'DisabledTarget')
    [System.Windows.Automation.AutomationProperties]::SetName($script:EntryBox, "EntryInput")
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($script:EntryBox, "entryInput")
    [void]$primaryStack.Children.Add($script:EntryBox)

    $commitBtn = New-Object System.Windows.Controls.Button
    $commitBtn.Content = "CommitEntry"
    $commitBtn.Margin = New-Object System.Windows.Thickness(4)
    $commitBtn.IsEnabled = ($Mode -ne 'DisabledTarget')
    [System.Windows.Automation.AutomationProperties]::SetName($commitBtn, "CommitEntry")
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($commitBtn, "commitEntry")
    $commitBtn.Add_Click({
        $txt = if ($null -ne $script:EntryBox) { [string]$script:EntryBox.Text } else { "" }
        $script:State['last_entry_text'] = $txt
        if ($script:State['mode'] -eq 'SemanticDrift') {
            $script:State['distractor'] = [int]$script:State['distractor'] + 1
            if (-not [string]::IsNullOrWhiteSpace($OutputFile)) {
                $outDir = [System.IO.Path]::GetDirectoryName($OutputFile)
                if (-not [string]::IsNullOrEmpty($outDir)) {
                    [System.IO.Directory]::CreateDirectory($outDir) | Out-Null
                }
                [System.IO.File]::WriteAllText($OutputFile, "DRIFT_WRONG_OUTPUT", [System.Text.UTF8Encoding]::new($false))
                $script:State['file_writes'] = [int]$script:State['file_writes'] + 1
            }
        } else {
            $script:State['applied'] = [int]$script:State['applied'] + 1
            if (-not [string]::IsNullOrWhiteSpace($OutputFile)) {
                $outDir = [System.IO.Path]::GetDirectoryName($OutputFile)
                if (-not [string]::IsNullOrEmpty($outDir)) {
                    [System.IO.Directory]::CreateDirectory($outDir) | Out-Null
                }
                [System.IO.File]::WriteAllText($OutputFile, $txt, [System.Text.UTF8Encoding]::new($false))
                $script:State['file_writes'] = [int]$script:State['file_writes'] + 1
            }
        }
        Save-GenericState
    })
    [void]$primaryStack.Children.Add($commitBtn)

    if ($Mode -eq 'AmbiguousTarget') {
        $dupEntryBox = New-Object System.Windows.Controls.TextBox
        $dupEntryBox.Margin = New-Object System.Windows.Thickness(4)
        $dupEntryBox.Text = ""
        [System.Windows.Automation.AutomationProperties]::SetName($dupEntryBox, "EntryInput")
        [System.Windows.Automation.AutomationProperties]::SetAutomationId($dupEntryBox, "entryInput")
        [void]$primaryStack.Children.Add($dupEntryBox)

        $dupCommitBtn = New-Object System.Windows.Controls.Button
        $dupCommitBtn.Content = "CommitEntry"
        $dupCommitBtn.Margin = New-Object System.Windows.Thickness(4)
        [System.Windows.Automation.AutomationProperties]::SetName($dupCommitBtn, "CommitEntry")
        [System.Windows.Automation.AutomationProperties]::SetAutomationId($dupCommitBtn, "commitEntry")
        [void]$primaryStack.Children.Add($dupCommitBtn)
    }
}

$primaryPane.Child = $primaryStack
$primaryGroup.Child = $primaryPane
[void]$rootStack.Children.Add($primaryGroup)

# Distractor Group (identical names EntryInput and CommitEntry in separate ancestor!)
$distGroup = New-Object GenericSkillGroupContainer
$distGroup.UiaName = "DistractorWorkGroup"
$distGroup.UiaAid = "distractorWorkGroup_" + $VolatileAidSuffix
$distGroup.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Group
$distGroup.Margin = New-Object System.Windows.Thickness(4)

$distPane = New-Object GenericSkillGroupContainer
$distPane.UiaName = ""
$distPane.UiaAid = ""
$distPane.UiaControlType = [System.Windows.Automation.Peers.AutomationControlType]::Pane

$distStack = New-Object System.Windows.Controls.StackPanel
$distEntry = New-Object System.Windows.Controls.TextBox
$distEntry.Margin = New-Object System.Windows.Thickness(4)
$distEntry.Text = "DIST_UNCHANGED"
[System.Windows.Automation.AutomationProperties]::SetName($distEntry, "EntryInput")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($distEntry, "distEntry_" + $VolatileAidSuffix)
[void]$distStack.Children.Add($distEntry)

$distBtn = New-Object System.Windows.Controls.Button
$distBtn.Content = "CommitEntry"
$distBtn.Margin = New-Object System.Windows.Thickness(4)
[System.Windows.Automation.AutomationProperties]::SetName($distBtn, "CommitEntry")
[System.Windows.Automation.AutomationProperties]::SetAutomationId($distBtn, "distCommit_" + $VolatileAidSuffix)
$distBtn.Add_Click({
    $script:State['distractor'] = [int]$script:State['distractor'] + 10
    Save-GenericState
})
[void]$distStack.Children.Add($distBtn)
$distPane.Child = $distStack
$distGroup.Child = $distPane
[void]$rootStack.Children.Add($distGroup)

$win.Content = $rootStack
Save-GenericState

$win.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    [GenericFixtureNative]::ApplyNonActivating($helper.Handle)
})

$win.Add_ContentRendered({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
    $hwndDec = $helper.Handle.ToInt64()
    [GenericFixtureNative]::ApplyNonActivating($helper.Handle)
    Save-GenericState
    if (-not $Quiet) {
        $info = [ordered]@{
            pid        = $PID
            hwnd       = $hwndDec
            hwnd_hex   = ("0x{0:X}" -f $hwndDec)
            title      = $win.Title
            mode       = $Mode
            state_file = $StateFile
            output_file = $OutputFile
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
