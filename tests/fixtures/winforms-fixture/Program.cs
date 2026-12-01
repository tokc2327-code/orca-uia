using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace WinFormsSkillFixture;

internal static class Program
{
    private const int GWL_EXSTYLE = -20;
    private const long WS_EX_NOACTIVATE = 0x08000000L;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private static readonly IntPtr HWND_BOTTOM = new(1);
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOACTIVATE = 0x0010;

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        string title = "OrcaWinFormsSkillFixture";
        string mode = "Normal";
        string stateFile = "";
        string outputFile = "";

        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--title" && i + 1 < args.Length) title = args[++i];
            else if (args[i] == "--mode" && i + 1 < args.Length) mode = args[++i];
            else if (args[i] == "--state-file" && i + 1 < args.Length) stateFile = args[++i];
            else if (args[i] == "--output-file" && i + 1 < args.Length) outputFile = args[++i];
        }

        int applied = 0;
        int distractor = 0;
        bool featureChecked = false;

        var form = new Form
        {
            Text = title,
            Width = 520,
            Height = 360,
            StartPosition = FormStartPosition.Manual,
            Left = 140,
            Top = 140,
            ShowInTaskbar = false,
            AccessibleName = title,
        };

        var readoutBox = new TextBox
        {
            Name = "wfReadbackBox",
            AccessibleName = "WfReadback:applied=0;distractor=0;toggles=0",
            Text = "WfReadback:applied=0;distractor=0;toggles=0",
            ReadOnly = true,
            Left = 16,
            Top = 12,
            Width = 460
        };
        form.Controls.Add(readoutBox);

        int toggleCount = 0;

        void PersistState()
        {
            string rbText = mode == "UntrustedReadback"
                ? "WfReadback:MASKED_UNTRUSTED"
                : $"WfReadback:applied={applied};distractor={distractor};toggles={toggleCount}";
            readoutBox.Text = rbText;
            readoutBox.AccessibleName = rbText;
            if (!string.IsNullOrWhiteSpace(stateFile))
            {
                var dir = Path.GetDirectoryName(stateFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                var json = JsonSerializer.Serialize(new { mode, applied, distractor, toggles = toggleCount, feature_checked = featureChecked });
                File.WriteAllText(stateFile, json + "\n", new UTF8Encoding(false));
            }
        }

        var primaryPanel = new Panel
        {
            Name = "wfPrimaryPanel",
            AccessibleName = "PrimaryPanel",
            Left = 16,
            Top = 50,
            Width = 460,
            Height = 120,
            BorderStyle = BorderStyle.FixedSingle
        };

        var check = new CheckBox
        {
            Name = "wfEnableModeCheck",
            AccessibleName = "EnableFeatureToggle",
            Text = "EnableFeatureToggle",
            Left = 12,
            Top = 12,
            Width = 220
        };
        check.CheckedChanged += (_, _) =>
        {
            featureChecked = check.Checked;
            toggleCount++;
            PersistState();
        };

        var applyBtn = new Button
        {
            Name = "wfApplyBtn",
            AccessibleName = "ApplyConfig",
            Text = "ApplyConfig",
            Left = 12,
            Top = 52,
            Width = 140
        };
        applyBtn.Click += (_, _) =>
        {
            if (mode == "SemanticDrift")
            {
                distractor++;
            }
            else
            {
                applied++;
                if (!string.IsNullOrWhiteSpace(outputFile))
                {
                    var dir = Path.GetDirectoryName(outputFile);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllText(outputFile, $"applied={applied};checked={featureChecked}\n", new UTF8Encoding(false));
                }
            }
            PersistState();
        };

        primaryPanel.Controls.Add(check);
        primaryPanel.Controls.Add(applyBtn);
        form.Controls.Add(primaryPanel);

        var distPanel = new Panel
        {
            Name = "wfDistractorPanel",
            AccessibleName = "DistractorPanel",
            Left = 16,
            Top = 185,
            Width = 460,
            Height = 90,
            BorderStyle = BorderStyle.FixedSingle
        };
        var distBtn = new Button
        {
            Name = "wfDistractorBtn",
            AccessibleName = "ApplyConfig",
            Text = "ApplyConfig",
            Left = 12,
            Top = 20,
            Width = 140
        };
        distBtn.Click += (_, _) =>
        {
            distractor += 10;
            PersistState();
        };
        distPanel.Controls.Add(distBtn);
        form.Controls.Add(distPanel);

        form.Shown += (_, _) =>
        {
            long ex = GetWindowLongPtr(form.Handle, GWL_EXSTYLE).ToInt64();
            SetWindowLongPtr(form.Handle, GWL_EXSTYLE, new IntPtr(ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW));
            SetWindowPos(form.Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            PersistState();
            long hwndDec = form.Handle.ToInt64();
            var ready = JsonSerializer.Serialize(new
            {
                pid = Environment.ProcessId,
                hwnd = hwndDec,
                hwnd_hex = $"0x{hwndDec:X}",
                title = form.Text,
                mode,
                state_file = stateFile,
                output_file = outputFile
            });
            Console.Out.WriteLine("READY:" + ready);
            Console.Out.Flush();
            Task.Run(() =>
            {
                while (true)
                {
                    var line = Console.In.ReadLine();
                    if (line == null || line.Trim() == "quit")
                    {
                        try { form.BeginInvoke(() => form.Close()); } catch { }
                        break;
                    }
                }
            });
        };

        Application.Run(form);
    }
}
