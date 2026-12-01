param(
    [string]$Title = "OrcaUiaStage2Fixture",
    [ValidateSet("Original", "Drifted")]
    [string]$Variant = "Original",
    [string]$TargetAid = "",
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

if ([string]::IsNullOrWhiteSpace($TargetAid)) {
    $TargetAid = if ($Variant -eq "Original") { "driftActionAid_v1" } else { "driftActionAid_v2" }
}

$refs = @(
    "System.Collections",
    [System.Windows.Forms.Form].Assembly.Location,
    [System.Drawing.Point].Assembly.Location,
    [System.Collections.Generic.List[string]].Assembly.Location,
    [System.ComponentModel.Component].Assembly.Location,
    [System.Drawing.Rectangle].Assembly.Location,
    [System.Console].Assembly.Location
) | Select-Object -Unique

Add-Type -ReferencedAssemblies $refs -TypeDefinition @"
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public sealed class Stage2FixtureForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private int _primaryClicks = 0;
    private int _secondaryClicks = 0;
    private readonly string _variant;
    private readonly string _targetAid;
    private readonly Label _primaryStatusLabel;
    private readonly Label _secondaryStatusLabel;

    public Stage2FixtureForm(string title, string variant, string targetAid) {
        _variant = variant;
        _targetAid = targetAid;

        Text = title;
        Size = new Size(560, 360);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(80, 80);
        ShowInTaskbar = false;

        _primaryStatusLabel = new Label {
            Name = "primaryStatusLabel",
            Text = "PrimaryClicks: 0",
            Location = new Point(16, 14),
            Size = new Size(200, 22)
        };
        Controls.Add(_primaryStatusLabel);

        _secondaryStatusLabel = new Label {
            Name = "secondaryStatusLabel",
            Text = "SecondaryClicks: 0",
            Location = new Point(230, 14),
            Size = new Size(200, 22)
        };
        Controls.Add(_secondaryStatusLabel);

        var primaryGroup = new GroupBox {
            Name = "primaryGroupBox",
            Text = "PrimaryGroup",
            Location = new Point(16, 46),
            Size = new Size(250, 220)
        };

        var targetBtn = new Button {
            Name = targetAid,
            Text = "ApplyDriftAction",
            Location = new Point(16, 30),
            Size = new Size(180, 30)
        };
        targetBtn.Click += (s, e) => {
            _primaryClicks++;
            _primaryStatusLabel.Text = "PrimaryClicks: " + _primaryClicks;
            Console.Out.WriteLine("PRIMARY_CLICKED:" + _primaryClicks);
            Console.Out.Flush();
        };
        primaryGroup.Controls.Add(targetBtn);

        primaryGroup.Controls.Add(new Button {
            Name = "ambigDrift1",
            Text = "AmbigDriftBtn",
            Location = new Point(16, 76),
            Size = new Size(180, 28)
        });
        primaryGroup.Controls.Add(new Button {
            Name = "ambigDrift2",
            Text = "AmbigDriftBtn",
            Location = new Point(16, 114),
            Size = new Size(180, 28)
        });
        Controls.Add(primaryGroup);

        var secondaryGroup = new GroupBox {
            Name = "secondaryGroupBox",
            Text = "SecondaryGroup",
            Location = new Point(282, 46),
            Size = new Size(240, 220)
        };

        var decoyBtn = new Button {
            Name = "secondaryActionAid",
            Text = "ApplyDriftAction",
            Location = new Point(16, 30),
            Size = new Size(180, 30)
        };
        decoyBtn.Click += (s, e) => {
            _secondaryClicks++;
            _secondaryStatusLabel.Text = "SecondaryClicks: " + _secondaryClicks;
            Console.Out.WriteLine("SECONDARY_CLICKED:" + _secondaryClicks);
            Console.Out.Flush();
        };
        secondaryGroup.Controls.Add(decoyBtn);
        Controls.Add(secondaryGroup);
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams {
        get {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    protected override void OnShown(EventArgs e) {
        base.OnShown(e);
        SetWindowPos(Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        System.Threading.Tasks.Task.Run(() => {
            string line;
            while ((line = Console.In.ReadLine()) != null) {
                var cmd = line.Trim();
                try {
                    if (!IsDisposed && IsHandleCreated) {
                        BeginInvoke((Action)(() => ApplyCommand(cmd)));
                    }
                } catch {}
                if (cmd == "quit") break;
            }
        });
    }

    private void ApplyCommand(string cmd) {
        if (IsDisposed) return;
        if (cmd == "get_state") {
            Console.Out.WriteLine(
                "STATE:{\"primary_clicks\":" + _primaryClicks +
                ",\"secondary_clicks\":" + _secondaryClicks +
                ",\"variant\":\"" + _variant +
                "\",\"target_aid\":\"" + _targetAid + "\"}"
            );
            Console.Out.Flush();
        } else if (cmd == "quit") {
            Close();
        }
    }
}
"@

$form = [Stage2FixtureForm]::new($Title, $Variant, $TargetAid)
$form.Add_Shown({
    if (-not $Quiet) {
        $info = @{
            pid = $PID
            hwnd = $form.Handle.ToInt64()
            title = $form.Text
            variant = $Variant
            target_aid = $TargetAid
        } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine("READY:" + $info)
        [Console]::Out.Flush()
    }
})

[System.Windows.Forms.Application]::Run($form)
