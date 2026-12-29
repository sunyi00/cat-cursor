using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace CatCursorHook;

internal static class Program
{
    private const int WH_MOUSE_LL = 14;
    private const int WM_MOUSEMOVE = 0x0200;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const int WM_RBUTTONUP = 0x0205;
    private const int WM_MBUTTONDOWN = 0x0207;
    private const int WM_MBUTTONUP = 0x0208;
    private const int WM_MOUSEWHEEL = 0x020A;

    private static readonly object StdoutLock = new();
    private static LowLevelMouseProc? _mouseProcDelegate;
    private static IntPtr _mouseHook = IntPtr.Zero;
    private static uint _hookThreadId = 0;

    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int x;
        public int y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr GetModuleHandle(string? lpModuleName);

    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

    private const uint PM_REMOVE = 0x0001;
    private const uint WM_QUIT = 0x0012;

    private static void WriteEvent(string json)
    {
        lock (StdoutLock)
        {
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            int msg = wParam.ToInt32();
            var info = Marshal.PtrToStructure<MSLLHOOKSTRUCT>(lParam);
            int x = info.pt.x;
            int y = info.pt.y;
            switch (msg)
            {
                case WM_LBUTTONDOWN:
                    WriteEvent($"{{\"type\":\"down\",\"x\":{x},\"y\":{y},\"button\":0}}");
                    break;
                case WM_LBUTTONUP:
                    WriteEvent($"{{\"type\":\"up\",\"x\":{x},\"y\":{y},\"button\":0}}");
                    break;
                case WM_RBUTTONDOWN:
                    WriteEvent($"{{\"type\":\"down\",\"x\":{x},\"y\":{y},\"button\":2}}");
                    break;
                case WM_RBUTTONUP:
                    WriteEvent($"{{\"type\":\"up\",\"x\":{x},\"y\":{y},\"button\":2}}");
                    break;
                case WM_MBUTTONDOWN:
                    WriteEvent($"{{\"type\":\"down\",\"x\":{x},\"y\":{y},\"button\":1}}");
                    break;
                case WM_MBUTTONUP:
                    WriteEvent($"{{\"type\":\"up\",\"x\":{x},\"y\":{y},\"button\":1}}");
                    break;
                case WM_MOUSEWHEEL:
                {
                    short delta = (short)((info.mouseData >> 16) & 0xFFFF);
                    WriteEvent($"{{\"type\":\"wheel\",\"x\":{x},\"y\":{y},\"delta\":{delta}}}");
                    break;
                }
            }
        }
        return CallNextHookEx(_mouseHook, nCode, wParam, lParam);
    }

    private static void RunHookThread()
    {
        _mouseProcDelegate = MouseHookCallback;
        _mouseHook = SetWindowsHookEx(WH_MOUSE_LL, _mouseProcDelegate, GetModuleHandle(null), 0);
        if (_mouseHook == IntPtr.Zero)
        {
            WriteEvent($"{{\"type\":\"error\",\"message\":\"SetWindowsHookEx failed\"}}");
            return;
        }

        // Ensure the message queue exists before other threads post WM_QUIT.
        PeekMessage(out _, IntPtr.Zero, 0, 0, PM_REMOVE);
        _hookThreadId = GetCurrentThreadId();
        WriteEvent("{\"type\":\"ready\"}");

        int result;
        while ((result = GetMessage(out MSG msg, IntPtr.Zero, 0, 0)) != 0)
        {
            if (result == -1) break;
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }

        UnhookWindowsHookEx(_mouseHook);
        _mouseHook = IntPtr.Zero;
    }

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    private static void RunVolumeMonitor(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var endpoint = VolumeEndpoint.OpenDefault();
                if (endpoint != null)
                {
                    using (endpoint)
                    {
                        endpoint.GetMasterVolumeLevelScalar(out float level);
                        endpoint.GetMute(out bool muted);
                        WriteEvent(string.Format(CultureInfo.InvariantCulture,
                            "{{\"type\":\"volume\",\"value\":{0:F4},\"muted\":{1}}}", level, muted ? "true" : "false"));
                    }
                }
            }
            catch
            {
                // Ignore transient COM audio errors and retry on the next poll.
            }

            for (int i = 0; i < 6 && !ct.IsCancellationRequested; i++)
            {
                Thread.Sleep(50);
            }
        }
    }

    public static int Main()
    {
        Console.OutputEncoding = Encoding.UTF8;
        using var cts = new CancellationTokenSource();

        // Exit cleanly when parent closes stdin or the parent process dies.
        var stdinThread = new Thread(() =>
        {
            try
            {
                char[] buf = new char[64];
                while (true)
                {
                    int n = Console.In.Read(buf, 0, buf.Length);
                    if (n == 0) break;
                    if (buf.AsSpan(0, n).IndexOf("quit") >= 0) break;
                }
            }
            catch { /* parent closed pipe */ }
            cts.Cancel();
            if (_hookThreadId != 0) PostThreadMessage(_hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            Environment.Exit(0);
        })
        { IsBackground = true };
        stdinThread.Start();

        var volThread = new Thread(() => RunVolumeMonitor(cts.Token)) { IsBackground = true };
        volThread.Start();

        Console.CancelKeyPress += (_, _) =>
        {
            cts.Cancel();
            if (_hookThreadId != 0) PostThreadMessage(_hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
        };

        RunHookThread();
        cts.Cancel();
        return 0;
    }
}

// --- Minimal CoreAudio COM declarations for IAudioEndpointVolume ---

internal enum EDataFlow { eRender = 0 }
internal enum ERole { eConsole = 0, eMultimedia = 1 }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceEnumerator
{
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice ppEndpoint);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDevice
{
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}

[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioEndpointVolume
{
    int RegisterControlChangeNotify(IntPtr pNotify);
    int UnregisterControlChangeNotify(IntPtr pNotify);
    int GetChannelCount(out uint pnChannelCount);
    int SetMasterVolumeLevel(float fLevelDB, ref Guid pguidEventContext);
    int SetMasterVolumeLevelScalar(float fLevel, ref Guid pguidEventContext);
    int GetMasterVolumeLevel(out float pfLevelDB);
    int GetMasterVolumeLevelScalar(out float pfLevel);
    int SetChannelVolumeLevel(uint nChannel, float fLevelDB, ref Guid pguidEventContext);
    int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, ref Guid pguidEventContext);
    int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
    int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid pguidEventContext);
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}

internal sealed class VolumeEndpoint : IDisposable
{
    private readonly IMMDeviceEnumerator _enumerator;
    private readonly IMMDevice _device;
    private readonly IAudioEndpointVolume _volume;

    private VolumeEndpoint(IMMDeviceEnumerator en, IMMDevice dev, IAudioEndpointVolume vol)
    {
        _enumerator = en; _device = dev; _volume = vol;
    }

    public static VolumeEndpoint? OpenDefault()
    {
        try
        {
            var clsid = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
            var type = Type.GetTypeFromCLSID(clsid, true)!;
            var en = (IMMDeviceEnumerator)Activator.CreateInstance(type)!;
            int hr = en.GetDefaultAudioEndpoint(EDataFlow.eRender, ERole.eMultimedia, out var dev);
            if (hr != 0 || dev == null) return null;
            Guid iid = new("5CDF2C82-841E-4546-9722-0CF74078229A");
            const int CLSCTX_ALL = 23;
            hr = dev.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out object obj);
            if (hr != 0 || obj is not IAudioEndpointVolume vol) return null;
            return new VolumeEndpoint(en, dev, vol);
        }
        catch
        {
            return null;
        }
    }

    public void GetMasterVolumeLevelScalar(out float level) => _volume.GetMasterVolumeLevelScalar(out level);
    public void GetMute(out bool muted) => _volume.GetMute(out muted);

    public void Dispose()
    {
        foreach (var obj in new object[] { _volume, _device, _enumerator })
        {
            if (Marshal.IsComObject(obj)) Marshal.ReleaseComObject(obj);
        }
    }
}
