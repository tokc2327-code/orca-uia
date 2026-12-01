param(
    [string]$Title = "OrcaUiaRidConflictFixture"
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName UIAutomationProvider
Add-Type -AssemblyName UIAutomationTypes

$refs = @(
    "System.Collections",
    [System.Windows.Forms.Form].Assembly.Location,
    [System.Windows.Forms.Message].Assembly.Location,
    [System.Drawing.Point].Assembly.Location,
    [System.Drawing.Rectangle].Assembly.Location,
    [System.ComponentModel.Component].Assembly.Location,
    [System.Collections.Generic.List[string]].Assembly.Location,
    [System.Windows.Automation.Provider.IRawElementProviderSimple].Assembly.Location,
    [System.Windows.Automation.Provider.IRawElementProviderFragment].Assembly.Location,
    [System.Windows.Automation.Provider.IRawElementProviderFragmentRoot].Assembly.Location,
    [System.Windows.Automation.AutomationElementIdentifiers].Assembly.Location,
    [System.Windows.Rect].Assembly.Location,
    [System.Console].Assembly.Location
) | Select-Object -Unique

Add-Type -ReferencedAssemblies $refs -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Automation.Provider;
using System.Windows.Forms;

public sealed class DupRidChildProvider : IRawElementProviderFragment, IInvokeProvider {
    private readonly DupRidHost _host;
    private readonly string _name;
    private readonly string _aid;
    private readonly int[] _runtimeId;
    private readonly int _index;

    public DupRidChildProvider(DupRidHost host, string name, string aid, int[] runtimeId, int index) {
        _host = host;
        _name = name;
        _aid = aid;
        _runtimeId = runtimeId;
        _index = index;
    }

    public ProviderOptions ProviderOptions => ProviderOptions.ServerSideProvider;
    public IRawElementProviderSimple HostRawElementProvider => null;
    public IRawElementProviderFragmentRoot FragmentRoot => _host.RootProvider;

    public object GetPatternProvider(int patternId) {
        if (patternId == InvokePatternIdentifiers.Pattern.Id) return this;
        return null;
    }

    public object GetPropertyValue(int propertyId) {
        if (propertyId == AutomationElementIdentifiers.ControlTypeProperty.Id) return ControlType.Button.Id;
        if (propertyId == AutomationElementIdentifiers.NameProperty.Id) return _name;
        if (propertyId == AutomationElementIdentifiers.AutomationIdProperty.Id) return _aid;
        if (propertyId == AutomationElementIdentifiers.IsEnabledProperty.Id) return true;
        if (propertyId == AutomationElementIdentifiers.IsOffscreenProperty.Id) return false;
        return null;
    }

    public int[] GetRuntimeId() => _runtimeId;

    public Rect BoundingRectangle {
        get {
            try {
                var pt = _host.PointToScreen(new System.Drawing.Point(10 + _index * 110, 10));
                return new Rect(pt.X, pt.Y, 100, 28);
            } catch {
                return new Rect(100 + _index * 110, 100, 100, 28);
            }
        }
    }

    public IRawElementProviderFragment Navigate(NavigateDirection direction) {
        if (direction == NavigateDirection.Parent) return _host.RootProvider;
        if (direction == NavigateDirection.NextSibling && _index + 1 < _host.Children.Count) return _host.Children[_index + 1];
        if (direction == NavigateDirection.PreviousSibling && _index - 1 >= 0) return _host.Children[_index - 1];
        return null;
    }

    public IRawElementProviderSimple[] GetEmbeddedFragmentRoots() => null;
    public void SetFocus() {}
    public void Invoke() {
        Console.Out.WriteLine("INVOKED:" + _aid);
        Console.Out.Flush();
    }
}

public sealed class DupRidRootProvider : IRawElementProviderFragmentRoot {
    private readonly DupRidHost _host;
    public DupRidRootProvider(DupRidHost host) { _host = host; }

    public ProviderOptions ProviderOptions => ProviderOptions.ServerSideProvider;
    public IRawElementProviderSimple HostRawElementProvider => AutomationInteropProvider.HostProviderFromHandle(_host.Handle);
    public IRawElementProviderFragmentRoot FragmentRoot => this;

    public object GetPatternProvider(int patternId) => null;
    public object GetPropertyValue(int propertyId) {
        if (propertyId == AutomationElementIdentifiers.ControlTypeProperty.Id) return ControlType.Pane.Id;
        if (propertyId == AutomationElementIdentifiers.NameProperty.Id) return "DupRidHost";
        if (propertyId == AutomationElementIdentifiers.IsOffscreenProperty.Id) return false;
        return null;
    }

    public int[] GetRuntimeId() => null;

    public Rect BoundingRectangle {
        get {
            try {
                var pt = _host.PointToScreen(System.Drawing.Point.Empty);
                return new Rect(pt.X, pt.Y, _host.Width, _host.Height);
            } catch {
                return new Rect(80, 80, 360, 100);
            }
        }
    }

    public IRawElementProviderFragment Navigate(NavigateDirection direction) {
        if (direction == NavigateDirection.FirstChild && _host.Children.Count > 0) return _host.Children[0];
        if (direction == NavigateDirection.LastChild && _host.Children.Count > 0) return _host.Children[_host.Children.Count - 1];
        return null;
    }

    public IRawElementProviderFragment ElementProviderFromPoint(double x, double y) => null;
    public IRawElementProviderFragment GetFocus() => null;
    public IRawElementProviderSimple[] GetEmbeddedFragmentRoots() => null;
    public void SetFocus() {}
}

public sealed class DupRidHost : Control {
    public DupRidRootProvider RootProvider { get; }
    public List<DupRidChildProvider> Children { get; } = new List<DupRidChildProvider>();

    public DupRidHost() {
        RootProvider = new DupRidRootProvider(this);
        var sharedRid = new[] { 42, 999001, 1 };
        Children.Add(new DupRidChildProvider(this, "DupRidAlpha", "dupRidAlpha", sharedRid, 0));
        Children.Add(new DupRidChildProvider(this, "DupRidBeta",  "dupRidBeta",  sharedRid, 1));
    }

    public void RaiseAlphaNameChanged(string newName) {
        AutomationInteropProvider.RaiseAutomationPropertyChangedEvent(
            Children[0],
            new AutomationPropertyChangedEventArgs(
                AutomationElementIdentifiers.NameProperty,
                "DupRidAlpha",
                newName));
    }

    protected override void WndProc(ref Message m) {
        const int WM_GETOBJECT = 0x003D;
        if (m.Msg == WM_GETOBJECT && (long)m.LParam == AutomationInteropProvider.RootObjectId) {
            m.Result = AutomationInteropProvider.ReturnRawElementProvider(Handle, m.WParam, m.LParam, RootProvider);
            return;
        }
        base.WndProc(ref m);
    }
}

public sealed class RidConflictForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    private const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private readonly DupRidHost _dupHost;
    private readonly Button _uniqueBtn;

    public RidConflictForm(string title) {
        Text = title;
        Size = new System.Drawing.Size(420, 220);
        StartPosition = FormStartPosition.Manual;
        Location = new System.Drawing.Point(80, 80);
        ShowInTaskbar = false;

        _dupHost = new DupRidHost { Location = new System.Drawing.Point(10, 10), Size = new System.Drawing.Size(380, 60) };
        Controls.Add(_dupHost);

        _uniqueBtn = new Button {
            Name = "uniqueRealBtn",
            Text = "UniqueRealBtn",
            Location = new System.Drawing.Point(10, 84),
            Size = new System.Drawing.Size(140, 28)
        };
        Controls.Add(_uniqueBtn);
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
        if (cmd == "fire_dup_event") {
            _dupHost.RaiseAlphaNameChanged("DupRidAlphaRenamed");
            Console.Out.WriteLine("FIRED:dup");
            Console.Out.Flush();
        } else if (cmd.StartsWith("rename_unique ")) {
            _uniqueBtn.Text = cmd.Substring("rename_unique ".Length);
            Console.Out.WriteLine("RENAMED:" + _uniqueBtn.Text);
            Console.Out.Flush();
        } else if (cmd == "quit") {
            Close();
        }
    }
}
"@

$form = [RidConflictForm]::new($Title)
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
