param(
    [string]$Title = "OrcaUiaV063Fixture",
    [switch]$EmptyTree
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,WindowsFormsIntegration

$refs = @(
    "System.Collections",
    [System.Windows.Forms.Form].Assembly.Location,
    [System.Drawing.Point].Assembly.Location,
    [System.Collections.Generic.List[string]].Assembly.Location,
    [System.ComponentModel.Component].Assembly.Location,
    [System.Drawing.Rectangle].Assembly.Location,
    [System.Console].Assembly.Location,
    [System.Windows.Window].Assembly.Location,
    [System.Windows.UIElement].Assembly.Location,
    [System.Windows.DependencyObject].Assembly.Location,
    [System.Windows.Forms.Integration.ElementHost].Assembly.Location,
    [System.Xaml.XamlReader].Assembly.Location
) | Select-Object -Unique
Add-Type -ReferencedAssemblies $refs -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Windows.Forms.Integration;
using WpfWindow = System.Windows.Window;
using WpfButton = System.Windows.Controls.Button;
using WpfStackPanel = System.Windows.Controls.StackPanel;
using WpfAuto = System.Windows.Automation.AutomationProperties;
using WpfOffBehavior = System.Windows.Automation.IsOffscreenBehavior;

public sealed class ZeroRectPanel : Panel {
    protected override AccessibleObject CreateAccessibilityInstance() {
        return new ZeroRectAccessibleObject(this);
    }
    private sealed class ZeroRectAccessibleObject : ControlAccessibleObject {
        public ZeroRectAccessibleObject(Control owner) : base(owner) {}
        public override AccessibleStates State => base.State & ~AccessibleStates.Offscreen;
    }
}

public sealed class V063ChildForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int DWMWA_CLOAK = 13;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    private readonly bool _offscreen;

    public V063ChildForm(string title, int index, bool minimized, bool offscreen) {
        _offscreen = offscreen;
        Text = title;
        Size = new Size(300, 180);
        StartPosition = FormStartPosition.Manual;
        Location = offscreen ? new Point(-32000, -32000) : new Point(420 + (index % 4) * 30, 60 + (index % 4) * 30);
        ShowInTaskbar = false;
        if (minimized) WindowState = FormWindowState.Minimized;

        var btn = new Button { Name = "childCloseBtn", Text = "Close", Location = new Point(12, 12), Size = new Size(90, 28) };
        var lbl = new Label { Name = "childInfoLbl", Text = "Info_" + title, Location = new Point(12, 48), Size = new Size(240, 24) };
        Controls.Add(btn);
        Controls.Add(lbl);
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
        if (_offscreen) {
            int cloak = 1;
            DwmSetWindowAttribute(Handle, DWMWA_CLOAK, ref cloak, sizeof(int));
        }
        SetWindowPos(Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

public sealed class V063MainForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private readonly List<V063ChildForm> _children = new List<V063ChildForm>();
    private readonly List<WpfWindow> _wpfChildren = new List<WpfWindow>();
    private int _childSeq = 0;

    public Button ActionBtn { get; }

    public V063MainForm(string title, bool emptyTree) {
        Text = title;
        Size = new Size(420, 320);
        StartPosition = FormStartPosition.Manual;
        Location = new Point(40, 40);
        ShowInTaskbar = false;
        if (emptyTree) FormBorderStyle = FormBorderStyle.None;

        if (!emptyTree) {
            // Wide layer (depth 0): 4 buttons + 2 groups + 1 zero-rect panel host
            for (int i = 1; i <= 4; i++) {
                Controls.Add(new Button { Name = "wideBtn" + i, Text = "Wide" + i, Location = new Point(10 + (i - 1) * 90, 10), Size = new Size(80, 26) });
            }

            // Deep branch: GroupA -> Deep1 -> Deep2 -> DeepLeaf
            var groupA = new Panel { Name = "groupA", AccessibleName = "GroupA", Text = "GroupA", Location = new Point(10, 44), Size = new Size(180, 120) };
            groupA.Controls.Add(new Button { Name = "dupA", Text = "DupBtn", Location = new Point(6, 6), Size = new Size(80, 24) });
            var deep1 = new Panel { Name = "deep1", AccessibleName = "Deep1", Text = "Deep1", Location = new Point(6, 36), Size = new Size(160, 76) };
            var deep2 = new Panel { Name = "deep2", AccessibleName = "Deep2", Text = "Deep2", Location = new Point(6, 6), Size = new Size(140, 60) };
            var deepLeaf = new Button { Name = "deepLeaf", Text = "DeepLeaf", Location = new Point(6, 6), Size = new Size(90, 24) };
            deep2.Controls.Add(deepLeaf);
            deep1.Controls.Add(deep2);
            groupA.Controls.Add(deep1);
            Controls.Add(groupA);

            // GroupB with duplicate button name + zero-rect host with visible child
            var groupB = new Panel { Name = "groupB", AccessibleName = "GroupB", Text = "GroupB", Location = new Point(200, 44), Size = new Size(190, 120) };
            ActionBtn = new Button { Name = "dupB", Text = "DupBtn", Location = new Point(6, 6), Size = new Size(80, 24) };
            ActionBtn.Click += (s, e) => { ActionBtn.Text = "DupBtnClicked"; };
            groupB.Controls.Add(ActionBtn);

            // Zero-rect named WPF button containing a child button (real UIA 0x0 with IsOffscreen=false)
            var zeroHostCtrl = new ElementHost { Name = "zeroHostElem", Location = new Point(6, 36), Size = new Size(160, 40) };
            var wpfPanel = new WpfStackPanel();
            var zeroBtn = new WpfButton { Width = 0, Height = 0 };
            WpfAuto.SetName(zeroBtn, "ZeroHost");
            var insideZeroBtn = new WpfButton { Content = "InsideZero", Width = 80, Height = 24 };
            zeroBtn.Content = insideZeroBtn;
            wpfPanel.Children.Add(zeroBtn);
            zeroHostCtrl.Child = wpfPanel;
            groupB.Controls.Add(zeroHostCtrl);
            Controls.Add(groupB);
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
                var cmd = line;
                try {
                    if (!IsDisposed && IsHandleCreated) {
                        BeginInvoke((Action)(() => ApplyCommand(cmd)));
                    }
                } catch {}
                if (cmd == "quit") break;
            }
        });
    }

    public void ApplyCommand(string cmd) {
        if (IsDisposed) return;
        if (cmd.StartsWith("open ")) {
            var parts = cmd.Substring(5).Split('|');
            var title = parts[0];
            var mode = parts.Length > 1 ? parts[1] : "normal";
            if (mode == "offscreen") {
                var w = new WpfWindow {
                    Title = title,
                    Width = 220,
                    Height = 140,
                    ShowActivated = false,
                    ShowInTaskbar = false
                };
                WpfAuto.SetIsOffscreenBehavior(w, WpfOffBehavior.Offscreen);
                w.Show();
                _wpfChildren.Add(w);
                var hwnd = new System.Windows.Interop.WindowInteropHelper(w).Handle.ToInt64();
                var info = "{\"hwnd\":" + hwnd + ",\"pid\":" + Environment.ProcessId + ",\"title\":\"" + title.Replace("\"", "\\\"") + "\"}";
                Console.Out.WriteLine("OPENED:" + info);
                Console.Out.Flush();
            } else {
                var child = new V063ChildForm(title, ++_childSeq, mode == "minimized", false);
                _children.Add(child);
                child.Show();
                var info = "{\"hwnd\":" + child.Handle.ToInt64() + ",\"pid\":" + Environment.ProcessId + ",\"title\":\"" + title.Replace("\"", "\\\"") + "\"}";
                Console.Out.WriteLine("OPENED:" + info);
                Console.Out.Flush();
            }
        } else if (cmd.StartsWith("open_many_children ")) {
            var parts = cmd.Substring(19).Split('|');
            var title = parts[0];
            int count = parts.Length > 1 ? int.Parse(parts[1]) : 35;
            var child = new V063ChildForm(title, ++_childSeq, false, false);
            for (int i = 1; i <= count; i++) {
                child.Controls.Add(new Button { Name = "manyBtn" + i, Text = "ManyBtn_" + i, Location = new Point(12, 80 + (i % 5) * 18), Size = new Size(80, 18) });
            }
            _children.Add(child);
            child.Show();
            var info = "{\"hwnd\":" + child.Handle.ToInt64() + ",\"pid\":" + Environment.ProcessId + ",\"title\":\"" + title.Replace("\"", "\\\"") + "\"}";
            Console.Out.WriteLine("OPENED:" + info);
            Console.Out.Flush();
        } else if (cmd.StartsWith("open_close ")) {
            var parts = cmd.Substring(11).Split('|');
            var title = parts[0];
            int delayMs = parts.Length > 1 ? int.Parse(parts[1]) : 150;
            var child = new V063ChildForm(title, ++_childSeq, false, false);
            child.Show();
            var hwnd = child.Handle.ToInt64();
            var info = "{\"hwnd\":" + hwnd + ",\"pid\":" + Environment.ProcessId + ",\"title\":\"" + title.Replace("\"", "\\\"") + "\"}";
            System.Threading.Tasks.Task.Delay(delayMs).ContinueWith(_ => {
                try {
                    if (!IsDisposed && IsHandleCreated) {
                        BeginInvoke((Action)(() => { try { if (!child.IsDisposed) { child.Close(); child.Dispose(); } } catch {} }));
                    }
                } catch {}
            });
            Console.Out.WriteLine("OPENED_CLOSED:" + info);
            Console.Out.Flush();
        } else if (cmd == "close_children") {
            foreach (var c in _children) {
                try { if (!c.IsDisposed) { c.Close(); c.Dispose(); } } catch {}
            }
            _children.Clear();
            foreach (var w in _wpfChildren) {
                try { w.Close(); } catch {}
            }
            _wpfChildren.Clear();
            Console.Out.WriteLine("CHILDREN_CLOSED");
            Console.Out.Flush();
        } else if (cmd == "quit") {
            foreach (var c in _children) {
                try { if (!c.IsDisposed) { c.Close(); c.Dispose(); } } catch {}
            }
            _children.Clear();
            foreach (var w in _wpfChildren) {
                try { w.Close(); } catch {}
            }
            _wpfChildren.Clear();
            Close();
        }
    }
}
"@

$form = [V063MainForm]::new($Title, [bool]$EmptyTree)
$form.Add_Shown({
    $info = @{
        pid = $PID
        hwnd = $form.Handle.ToInt64()
        title = $form.Text
    } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine("READY:" + $info)
    [Console]::Out.Flush()
})

[System.Windows.Forms.Application]::Run($form)
