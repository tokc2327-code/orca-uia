param(
    [string]$Title = "OrcaUiaEvidenceFixture",
    [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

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

public sealed class EvidenceFixtureForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private int _clickCount = 0;
    private readonly Label _countLabel;
    private readonly Button _counterBtn;
    private readonly Button _vanishBtn;
    private readonly Button _driftBtn;
    private readonly TextBox _editBox;
    private readonly TextBox _roBox;
    private readonly TrackBar _trackBar;

    public const string LongButtonName = "LongName_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz_VerifiableFullText_EndToken99";
    public const string LongButtonAid  = "LongAid_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz_VerifiableFullAid_EndToken88";

    public EvidenceFixtureForm(string title) {
        Text = title;
        Size = new Size(560, 440);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(60, 60);
        ShowInTaskbar = false;

        _countLabel = new Label {
            Name = "counterLabel",
            Text = "Count: 0",
            Location = new Point(14, 14),
            Size = new Size(160, 24)
        };
        Controls.Add(_countLabel);

        _counterBtn = new Button {
            Name = "counterBtn",
            Text = "IncrementCounter",
            Location = new Point(14, 44),
            Size = new Size(140, 28)
        };
        _counterBtn.Click += (s, e) => {
            _clickCount++;
            _countLabel.Text = "Count: " + _clickCount;
        };
        Controls.Add(_counterBtn);

        var longBtn = new Button {
            Name = LongButtonAid,
            Text = LongButtonName,
            Location = new Point(164, 44),
            Size = new Size(180, 28)
        };
        Controls.Add(longBtn);

        _vanishBtn = new Button {
            Name = "vanishBtn",
            Text = "VanishOnClick",
            Location = new Point(354, 44),
            Size = new Size(130, 28)
        };
        _vanishBtn.Click += (s, e) => {
            Controls.Remove(_vanishBtn);
            _vanishBtn.Dispose();
            Console.Out.WriteLine("VANISHED:vanishBtn");
            Console.Out.Flush();
        };
        Controls.Add(_vanishBtn);

        // Two ambiguous buttons with identical Name and no unique AutomationId difference via Name
        Controls.Add(new Button { Name = "ambigFirst", Text = "AmbigBtn", Location = new Point(14, 82), Size = new Size(100, 26) });
        Controls.Add(new Button { Name = "ambigSecond", Text = "AmbigBtn", Location = new Point(124, 82), Size = new Size(100, 26) });

        // Button whose Accessibility/Name or AutomationId can drift
        _driftBtn = new Button {
            Name = "driftAidOriginal",
            Text = "DriftTarget",
            Location = new Point(234, 82),
            Size = new Size(120, 26)
        };
        _driftBtn.Click += (s, e) => {
            Console.Out.WriteLine("DRIFT_CLICKED:" + _driftBtn.Name);
            Console.Out.Flush();
        };
        Controls.Add(_driftBtn);

        _editBox = new TextBox {
            Name = "editableBox",
            Text = "init",
            Location = new Point(14, 120),
            Size = new Size(220, 24)
        };
        Controls.Add(_editBox);

        _roBox = new TextBox {
            Name = "readonlyBox",
            Text = "fixed_ro",
            ReadOnly = true,
            Location = new Point(244, 120),
            Size = new Size(220, 24)
        };
        Controls.Add(_roBox);

        _trackBar = new TrackBar {
            Name = "nativeTrackBar",
            Minimum = 0,
            Maximum = 20,
            Value = 0,
            TickFrequency = 2,
            Location = new Point(14, 156),
            Size = new Size(300, 45)
        };
        Controls.Add(_trackBar);

        // Extra buttons for truncation testing
        for (int i = 1; i <= 8; i++) {
            Controls.Add(new Button {
                Name = "padBtn" + i,
                Text = "PadBtn_" + i,
                Location = new Point(14 + ((i - 1) % 4) * 125, 215 + ((i - 1) / 4) * 34),
                Size = new Size(115, 26)
            });
        }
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
        if (cmd == "drift_aid") {
            _driftBtn.Name = "driftAidMutated_" + Guid.NewGuid().ToString("N").Substring(0, 6);
            Console.Out.WriteLine("DRIFTED:" + _driftBtn.Name);
            Console.Out.Flush();
        } else if (cmd == "get_count") {
            Console.Out.WriteLine("COUNT:" + _clickCount);
            Console.Out.Flush();
        } else if (cmd == "get_trackbar") {
            Console.Out.WriteLine("TRACKBAR:" + _trackBar.Value);
            Console.Out.Flush();
        } else if (cmd.StartsWith("rename_edit ")) {
            _editBox.Text = cmd.Substring("rename_edit ".Length);
            Console.Out.WriteLine("EDIT:" + _editBox.Text);
            Console.Out.Flush();
        } else if (cmd.StartsWith("rename_btn1 ")) {
            _counterBtn.Text = cmd.Substring("rename_btn1 ".Length);
            Console.Out.WriteLine("BTN1:" + _counterBtn.Text);
            Console.Out.Flush();
        } else if (cmd == "quit") {
            Close();
        }
    }
}
"@

$form = [EvidenceFixtureForm]::new($Title)
$form.Add_Shown({
    if (-not $Quiet) {
        $info = @{
            pid = $PID
            hwnd = $form.Handle.ToInt64()
            title = $form.Text
        } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine("READY:" + $info)
        [Console]::Out.Flush()
    }
})

[System.Windows.Forms.Application]::Run($form)
