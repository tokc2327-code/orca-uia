param(
    [string]$Title = "OrcaUiaStage1Fixture",
    [ValidateSet("A", "B", "OtherWindow")]
    [string]$Variant = "A",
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

public sealed class Stage1FixtureForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private readonly Label _statusLabel;
    private readonly Button _counterBtn;
    private readonly TextBox _inputField;
    private Button _vanishBtn;
    private Button _dynamicBtn;

    public Stage1FixtureForm(string title, string variant) {
        Text = title;
        Size = new Size(520, 340);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(70, 70);
        ShowInTaskbar = false;

        _statusLabel = new Label {
            Name = "statusLabel",
            Text = "Status: initial",
            Location = new Point(16, 16),
            Size = new Size(220, 24)
        };
        Controls.Add(_statusLabel);

        _counterBtn = new Button {
            Name = "counterBtn",
            Text = "IncrementStatus",
            Location = new Point(16, 48),
            Size = new Size(150, 28)
        };
        Controls.Add(_counterBtn);

        _inputField = new TextBox {
            Name = "inputField",
            Text = "ready",
            Location = new Point(176, 50),
            Size = new Size(160, 24)
        };
        Controls.Add(_inputField);

        if (variant == "A") {
            _vanishBtn = new Button {
                Name = "vanishBtn",
                Text = "VanishTarget",
                Location = new Point(346, 48),
                Size = new Size(130, 28)
            };
            Controls.Add(_vanishBtn);

            var panelA = new Panel {
                Name = "panelAlpha",
                Location = new Point(16, 92),
                Size = new Size(220, 60)
            };
            panelA.Controls.Add(new Button {
                Name = "sharedBtnAidA",
                Text = "SharedActionBtn",
                Location = new Point(10, 14),
                Size = new Size(160, 28)
            });
            Controls.Add(panelA);
        } else if (variant == "B") {
            var panelB = new Panel {
                Name = "panelBeta",
                Location = new Point(246, 92),
                Size = new Size(220, 60)
            };
            panelB.Controls.Add(new Button {
                Name = "sharedBtnAidB",
                Text = "SharedActionBtn",
                Location = new Point(10, 14),
                Size = new Size(160, 28)
            });
            Controls.Add(panelB);
        } else {
            Controls.Add(new Button {
                Name = "otherWinBtn",
                Text = "OtherContextAction",
                Location = new Point(16, 92),
                Size = new Size(180, 28)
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
        if (cmd == "mutate_status") {
            _statusLabel.Text = "Status: changed";
            _counterBtn.Enabled = false;
            Console.Out.WriteLine("MUTATED:status_and_enabled");
            Console.Out.Flush();
        } else if (cmd == "add_dynamic") {
            if (_dynamicBtn == null) {
                _dynamicBtn = new Button {
                    Name = "dynamicBtn",
                    Text = "DynamicButton",
                    Location = new Point(16, 170),
                    Size = new Size(160, 28)
                };
                Controls.Add(_dynamicBtn);
            }
            Console.Out.WriteLine("ADDED:dynamicBtn");
            Console.Out.Flush();
        } else if (cmd == "remove_vanish") {
            if (_vanishBtn != null) {
                Controls.Remove(_vanishBtn);
                _vanishBtn.Dispose();
                _vanishBtn = null;
            }
            Console.Out.WriteLine("REMOVED:vanishBtn");
            Console.Out.Flush();
        } else if (cmd == "quit") {
            Close();
        }
    }
}
"@

$form = [Stage1FixtureForm]::new($Title, $Variant)
$form.Add_Shown({
    if (-not $Quiet) {
        $info = @{
            pid = $PID
            hwnd = $form.Handle.ToInt64()
            title = $form.Text
            variant = $Variant
        } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine("READY:" + $info)
        [Console]::Out.Flush()
    }
})

[System.Windows.Forms.Application]::Run($form)
