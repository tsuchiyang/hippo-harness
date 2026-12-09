using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Text;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Hippo Desktop")]
[assembly: System.Reflection.AssemblyProduct("Hippo Desktop")]
[assembly: System.Reflection.AssemblyFileVersion("1.2.0.0")]
[assembly: System.Reflection.AssemblyVersion("1.2.0.0")]

internal static class HippoLauncher {
    // Windows CommandLineToArgvW quoting, including quotes and trailing backslashes.
    private static string Quote(string s) {
        var b = new StringBuilder("\"");
        int slash = 0;
        foreach (char c in s) {
            if (c == '\\') { slash++; continue; }
            if (c == '"') b.Append('\\', slash * 2 + 1);
            else b.Append('\\', slash);
            slash = 0;
            b.Append(c);
        }
        return b.Append('\\', slash * 2).Append('"').ToString();
    }
    private sealed class WindowRecord {
        public int pid { get; set; }
        public string executable { get; set; }
    }
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    private delegate bool WindowCallback(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);

    private static IntPtr FindDesktopWindow(int processId) {
        var handle = IntPtr.Zero;
        var title = new StringBuilder(64);
        EnumWindows((window, _) => {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != (uint)processId) return true;
            title.Clear();
            GetWindowText(window, title, title.Capacity);
            if (title.ToString() != "Hippo") return true;
            handle = window;
            return false;
        }, IntPtr.Zero);
        return handle;
    }

    private static bool ActivateExisting(string root) {
#if HIPPO_PRODUCT
        const string profile = "workbench-product-preview";
#elif HIPPO_COGNITIVE
        const string profile = "workbench-preview-7";
#else
        const string profile = "workbench-w3-startup-fast";
#endif
        string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA")
            ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string state = Path.Combine(localAppData, "HippocampusHarness", profile, "desktop-window.json");
        if (!File.Exists(state)) return false;
        try {
            var record = new JavaScriptSerializer().Deserialize<WindowRecord>(File.ReadAllText(state));
            string expected = Path.Combine(root, @"electron\dist\electron.exe");
            using (var window = Process.GetProcessById(record.pid)) {
                if (!String.Equals(window.MainModule.FileName, expected, StringComparison.OrdinalIgnoreCase)) return false;
                var handle = FindDesktopWindow(window.Id);
                if (handle == IntPtr.Zero) return false;
                ShowWindowAsync(handle, IsIconic(handle) ? 9 : 5);
                SetForegroundWindow(handle);
                return true;
            }
        } catch (Exception) {
            // A closed previous instance can leave a stale record.
            return false;
        }
    }

    [STAThread]
    private static int Main(string[] args) {
        try {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            if (args.Length == 0 && ActivateExisting(root)) return 0;
#if HIPPO_PRODUCT
            string entry = Path.Combine(root, @"app\apps\cli\integrations\hippocampus\workbench\maintenance_launcher.py");
#else
            string entry = Path.Combine(root, @"app\apps\cli\integrations\hippocampus\workbench\launch.py");
#endif
            var info = new ProcessStartInfo(Path.Combine(root, @"python\python.exe"),
                String.Join(" ", new[] {"-I", "-B", entry}.Concat(args).Select(Quote))) {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true
            };
            using (var process = Process.Start(info)) { process.WaitForExit(); return process.ExitCode; }
        } catch (Exception error) {
            if (!args.Contains("--backend-only")) MessageBox.Show(error.Message, "Hippo");
            return 1;
        }
    }
}
