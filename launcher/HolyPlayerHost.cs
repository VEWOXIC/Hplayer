using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("HolyPlayer")]
[assembly: AssemblyDescription("AI-native local media library with semantic search, AI tags and smart shuffle")]
[assembly: AssemblyProduct("HolyPlayer")]
[assembly: AssemblyVersion("1.1.7.0")]
[assembly: AssemblyFileVersion("1.1.7.0")]
[assembly: AssemblyInformationalVersion("1.1.7")]

namespace HolyPlayer
{
    internal static class Program
    {
        private static Mutex _mutex;
        private static EventWaitHandle _activateEvent;

        private const string MutexName = @"Local\HolyPlayer.Desktop.SingleInstance";
        private const string ActivateEventName = @"Local\HolyPlayer.Desktop.Activate";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindow(string className, string windowName);

        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr hWnd, int command);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [STAThread]
        private static void Main()
        {
            try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
            catch { try { SetProcessDPIAware(); } catch { } }

            bool eventCreated;
            try
            {
                _activateEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ActivateEventName, out eventCreated);
            }
            catch (Exception ex)
            {
                HostLog.Write("Create activation event failed: " + ex.Message);
            }

            bool created;
            _mutex = new Mutex(true, MutexName, out created);
            if (!created)
            {
                SignalExistingInstance();
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.ThreadException += (s, e) => HostLog.Write("UI exception: " + e.Exception);
            AppDomain.CurrentDomain.UnhandledException += (s, e) => HostLog.Write("Fatal exception: " + e.ExceptionObject);

            var form = new MainForm();
            StartActivationListener(form);
            Application.Run(form);
            GC.KeepAlive(_mutex);
        }

        private static void SignalExistingInstance()
        {
            try
            {
                if (_activateEvent != null) _activateEvent.Set();
            }
            catch (Exception ex)
            {
                HostLog.Write("Signal existing instance failed: " + ex.Message);
            }

            // Fallback for the rare case where the event was not available.
            try
            {
                IntPtr hwnd = FindWindow(null, "HolyPlayer");
                if (hwnd == IntPtr.Zero) return;
                ShowWindowAsync(hwnd, 9); // SW_RESTORE
                ShowWindowAsync(hwnd, 5); // SW_SHOW
                SetForegroundWindow(hwnd);
            }
            catch (Exception ex)
            {
                HostLog.Write("Activate existing window failed: " + ex.Message);
            }
        }

        private static void StartActivationListener(MainForm form)
        {
            if (_activateEvent == null) return;
            var thread = new Thread(() =>
            {
                while (true)
                {
                    try
                    {
                        _activateEvent.WaitOne();
                        if (form.IsDisposed) return;
                        form.BeginInvoke(new Action(form.RestoreFromTray));
                    }
                    catch (ObjectDisposedException) { return; }
                    catch (InvalidOperationException) { return; }
                    catch (Exception ex)
                    {
                        HostLog.Write("Activation listener failed: " + ex.Message);
                    }
                }
            });
            thread.IsBackground = true;
            thread.Name = "HolyPlayer.Activate";
            thread.Start();
        }
    }

    internal static class HostLog
    {
        private static readonly object Gate = new object();
        public static readonly string Dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "HolyPlayer", "logs");

        public static string PathFor(string name)
        {
            Directory.CreateDirectory(Dir);
            return Path.Combine(Dir, name);
        }

        public static void Write(string message)
        {
            try
            {
                lock (Gate)
                {
                    File.AppendAllText(PathFor("host.log"),
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + message + Environment.NewLine,
                        Encoding.UTF8);
                }
            }
            catch { }
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly WebView2 _web;
        private readonly Label _splash;
        private Process _node;
        private int _port;
        private bool _allowClose;
        private readonly object _logGate = new object();
        private readonly Queue<string> _recentServerLog = new Queue<string>();
        private StreamWriter _serverLog;
        private readonly string _appDir = AppDomain.CurrentDomain.BaseDirectory;
        private NotifyIcon _tray;
        private Icon _appIcon;

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hwnd);

        public MainForm()
        {
            Text = "HolyPlayer";
            BackColor = Color.FromArgb(8, 9, 12);
            ForeColor = Color.FromArgb(235, 236, 242);
            MinimumSize = new Size(960, 620);
            AutoScaleMode = AutoScaleMode.Dpi;
            DoubleBuffered = true;
            StartPosition = FormStartPosition.Manual;

            _web = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(8, 9, 12),
                Visible = false
            };
            Controls.Add(_web);

            _splash = new Label
            {
                Dock = DockStyle.Fill,
                Text = "正在启动 HolyPlayer…",
                TextAlign = ContentAlignment.MiddleCenter,
                ForeColor = Color.FromArgb(190, 194, 210),
                BackColor = Color.FromArgb(8, 9, 12),
                Font = new Font("Microsoft YaHei UI", 14f, FontStyle.Regular)
            };
            Controls.Add(_splash);
            _splash.BringToFront();

            string iconPath = Path.Combine(_appDir, "app.ico");
            if (File.Exists(iconPath))
            {
                try { _appIcon = new Icon(iconPath); Icon = _appIcon; } catch { }
            }
            if (_appIcon == null) _appIcon = SystemIcons.Application;

            _tray = new NotifyIcon
            {
                Icon = _appIcon,
                Text = "HolyPlayer",
                Visible = true
            };
            var trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("打开 HolyPlayer", null, (s, e) => RestoreFromTray());
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("退出", null, (s, e) => ExitFromTray());
            _tray.ContextMenuStrip = trayMenu;
            _tray.DoubleClick += (s, e) => RestoreFromTray();

            Shown += OnShown;
            FormClosing += OnFormClosing;
            FormClosed += (s, e) =>
            {
                StopServer();
                try { _tray.Visible = false; _tray.Dispose(); } catch { }
            };
        }

        private async void OnShown(object sender, EventArgs e)
        {
            FitWindow();
            HostLog.Write("Window: deviceDpi=" + DeviceDpi + " windowDpi=" + GetDpiForWindow(Handle) + " client=" + ClientSize + " bounds=" + Bounds + " screen=" + Screen.PrimaryScreen.WorkingArea);
            try
            {
                _port = await Task.Run(() => StartServer());
                HostLog.Write("Server ready on port " + _port);

                var userData = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "HolyPlayer", "WebView2");
                Directory.CreateDirectory(userData);

                var options = new CoreWebView2EnvironmentOptions
                {
                    AdditionalBrowserArguments = "--autoplay-policy=no-user-gesture-required"
                };
                var env = await CoreWebView2Environment.CreateAsync(null, userData, options);
                await _web.EnsureCoreWebView2Async(env);

                _web.CoreWebView2.Settings.AreDevToolsEnabled = false;
                _web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                _web.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _web.CoreWebView2.Settings.IsSwipeNavigationEnabled = false;
                _web.CoreWebView2.Settings.IsPasswordAutosaveEnabled = false;
                _web.CoreWebView2.Settings.IsGeneralAutofillEnabled = false;
                _web.CoreWebView2.Settings.AreBrowserAcceleratorKeysEnabled = true;
                _web.CoreWebView2.Settings.IsZoomControlEnabled = true;
                _web.CoreWebView2.Settings.IsBuiltInErrorPageEnabled = true;

                _web.CoreWebView2.NewWindowRequested += (s2, e2) =>
                {
                    e2.Handled = true;
                    Uri uri;
                    if (Uri.TryCreate(e2.Uri, UriKind.Absolute, out uri) &&
                        (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps))
                    {
                        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                        catch (Exception ex) { HostLog.Write("Open external failed: " + ex.Message); }
                    }
                };
                _web.CoreWebView2.PermissionRequested += (s2, e2) => { e2.Handled = true; e2.State = CoreWebView2PermissionState.Deny; };
                _web.CoreWebView2.ProcessFailed += (s2, e2) =>
                {
                    HostLog.Write("WebView2 process failed: " + e2.ProcessFailedKind);
                    ShowSplash("界面进程异常，请重新打开 HolyPlayer。");
                };
                _web.CoreWebView2.NavigationCompleted += (s2, e2) =>
                {
                    if (e2.IsSuccess)
                    {
                        _web.Visible = true;
                        _splash.Visible = false;
                    }
                    else
                    {
                        ShowSplash("页面加载失败，请重新打开 HolyPlayer。");
                    }
                };

                _web.CoreWebView2.Navigate("http://127.0.0.1:" + _port + "/");
            }
            catch (Exception ex)
            {
                HostLog.Write("Startup failed: " + ex);
                ShowSplash("HolyPlayer 启动失败：\r\n" + ex.Message + "\r\n\r\n日志：" + HostLog.Dir);
            }
        }

        private void FitWindow()
        {
            var area = Screen.PrimaryScreen.WorkingArea;
            double scale = GetDpiForWindow(Handle) / 96.0;
            if (scale < 1.0) scale = 1.0;
            int availWidth = Math.Max(900, (int)(area.Width / scale) - 80);
            int availHeight = Math.Max(600, (int)(area.Height / scale) - 60);
            int width = (int)Math.Round(Math.Min(1480, availWidth) * scale);
            int height = (int)Math.Round(Math.Min(940, availHeight) * scale);
            ClientSize = new Size(width, height);
            int x = area.Left + Math.Max(0, (area.Width - Width) / 2);
            int y = area.Top + Math.Max(0, (area.Height - Height) / 2);
            Location = new Point(x, y);
        }

        private void ShowSplash(string text)
        {
            if (IsDisposed) return;
            _splash.Text = text;
            _splash.Visible = true;
            _splash.BringToFront();
        }

        private int StartServer()
        {
            string nodePath = Path.Combine(_appDir, "runtime", "node.exe");
            if (!File.Exists(nodePath)) nodePath = Path.Combine(_appDir, "node.exe");
            string serverPath = Path.Combine(_appDir, "server.mjs");
            if (!File.Exists(nodePath)) throw new FileNotFoundException("缺少 runtime\\node.exe，请重新解压完整的 HolyPlayer。");
            if (!File.Exists(serverPath)) throw new FileNotFoundException("缺少 server.mjs，请重新解压完整的 HolyPlayer。");

            int port = FindFreePort();
            Directory.CreateDirectory(HostLog.Dir);
            string logPath = HostLog.PathFor("server.log");
            try
            {
                var info = new FileInfo(logPath);
                if (info.Exists && info.Length > 2 * 1024 * 1024) info.Delete();
            }
            catch { }
            _serverLog = new StreamWriter(new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
            _serverLog.AutoFlush = true;

            var psi = new ProcessStartInfo
            {
                FileName = nodePath,
                Arguments = "\"" + serverPath + "\" --no-open",
                WorkingDirectory = _appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["HOLYPLAYER_PORT"] = port.ToString();
            psi.EnvironmentVariables["HOLYPLAYER_NO_OPEN"] = "1";
            psi.EnvironmentVariables["HOLYPLAYER_HOST_PIPE"] = "1";

            var node = new Process { StartInfo = psi, EnableRaisingEvents = true };
            node.OutputDataReceived += (s, e) => AppendServerLog(e.Data);
            node.ErrorDataReceived += (s, e) => AppendServerLog(e.Data);
            if (!node.Start()) throw new InvalidOperationException("无法启动本地媒体服务。");
            _node = node;
            node.BeginOutputReadLine();
            node.BeginErrorReadLine();

            var deadline = DateTime.UtcNow.AddSeconds(25);
            while (DateTime.UtcNow < deadline)
            {
                if (node.HasExited) throw new InvalidOperationException("本地媒体服务已退出。\r\n" + ServerLogTail());
                if (IsReady(port)) return port;
                Thread.Sleep(120);
            }
            throw new TimeoutException("本地媒体服务启动超时。\r\n" + ServerLogTail());
        }

        private void AppendServerLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            lock (_logGate)
            {
                _recentServerLog.Enqueue(line);
                while (_recentServerLog.Count > 80) _recentServerLog.Dequeue();
                try { if (_serverLog != null) _serverLog.WriteLine(line); } catch { }
            }
        }

        private string ServerLogTail()
        {
            lock (_logGate)
            {
                var sb = new StringBuilder();
                foreach (string line in _recentServerLog) sb.AppendLine(line);
                return sb.ToString().Trim();
            }
        }

        private static bool IsReady(int port)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/status");
                req.Proxy = null;
                req.Timeout = 1200;
                req.ReadWriteTimeout = 1200;
                req.KeepAlive = false;
                using (var resp = (HttpWebResponse)req.GetResponse())
                    return resp.StatusCode == HttpStatusCode.OK;
            }
            catch { return false; }
        }

        private static int FindFreePort()
        {
            // 浏览器扩展会探测 43110-43119，优先使用固定段，端口段被占满才退回随机端口。
            for (int port = 43110; port <= 43119; port++)
            {
                try
                {
                    var probe = new System.Net.Sockets.TcpListener(IPAddress.Loopback, port);
                    probe.Start();
                    probe.Stop();
                    return port;
                }
                catch (System.Net.Sockets.SocketException) { }
            }
            var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int fallback = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            return fallback;
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (_allowClose) return;
            if (e.CloseReason == CloseReason.WindowsShutDown)
            {
                StopServer();
                return;
            }
            if (BackgroundModeEnabled())
            {
                // 关闭窗口只收进托盘，媒体服务继续保留给插件入库；但声音必须先停。
                PausePlayback();
                e.Cancel = true;
                Hide();
                return;
            }
            _allowClose = true;
            StopServer();
        }

        private void PausePlayback()
        {
            try
            {
                var core = _web.CoreWebView2;
                if (core == null) return;
                core.IsMuted = true;
                core.ExecuteScriptAsync(
                    "if (window.__holyPlayerPause) { try { window.__holyPlayerPause(); } catch (err) {} } document.querySelectorAll('video,audio').forEach(function (m) { try { m.pause(); } catch (err) {} });");
            }
            catch (Exception ex)
            {
                HostLog.Write("Pause playback failed: " + ex.Message);
            }
        }

        private bool BackgroundModeEnabled()
        {
            try
            {
                string stateFile = Path.Combine(_appDir, "data", "state.json");
                if (!File.Exists(stateFile)) return true;
                string json = File.ReadAllText(stateFile, Encoding.UTF8);
                var match = Regex.Match(json, "\"backgroundMode\"\\s*:\\s*(true|false)");
                if (match.Success) return match.Groups[1].Value == "true";
            }
            catch (Exception ex)
            {
                HostLog.Write("Read backgroundMode failed: " + ex.Message);
            }
            return true;
        }

        internal void RestoreFromTray()
        {
            if (IsDisposed) return;
            Show();
            try { if (_web.CoreWebView2 != null) _web.CoreWebView2.IsMuted = false; } catch { }
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
            try { SetForegroundWindow(Handle); } catch { }
        }

        private void ExitFromTray()
        {
            _allowClose = true;
            StopServer();
            try { _tray.Visible = false; } catch { }
            Close();
            Application.Exit();
        }

        private void StopServer()
        {
            var node = _node;
            _node = null;
            if (node == null) return;
            try
            {
                if (!node.HasExited)
                {
                    try { node.StandardInput.Close(); } catch { }
                    if (!node.WaitForExit(3000))
                    {
                        try
                        {
                            var kill = Process.Start(new ProcessStartInfo("taskkill", "/PID " + node.Id + " /T /F")
                            {
                                UseShellExecute = false,
                                CreateNoWindow = true,
                                WindowStyle = ProcessWindowStyle.Hidden
                            });
                            if (kill != null) kill.WaitForExit(3000);
                        }
                        catch { }
                        try { node.WaitForExit(2500); } catch { }
                    }
                }
            }
            catch (Exception ex)
            {
                HostLog.Write("Stop server failed: " + ex.Message);
            }
            finally
            {
                try { if (!node.HasExited) node.Kill(); } catch { }
                try { node.Dispose(); } catch { }
                lock (_logGate)
                {
                    try { if (_serverLog != null) _serverLog.Dispose(); } catch { }
                    _serverLog = null;
                }
            }
        }
    }
}