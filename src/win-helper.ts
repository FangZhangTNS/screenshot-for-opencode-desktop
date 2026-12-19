import * as child from "node:child_process"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as readline from "node:readline"
import { isWindows } from "./screenshot/capture"

const RUNTIME_DIR_NAME = "screenshot-for-opencode-desktop"

// C# 5 compatible source compiled once via built-in .NET Framework csc.exe into a
// cached executable. Runs as a single warm [STAThread] pipe worker so every capture,
// clipboard write, window focus, and SendInput paste completes in milliseconds with
// zero PowerShell or csc.exe startup overhead. Exits immediately on stdin EOF.
const NATIVE_HELPER_CS = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class OcShotNativeHelper
{
    private const int SW_SHOW = 5;
    private const int SW_MINIMIZE = 6;
    private const int SW_RESTORE = 9;
    private const int SW_SHOWMAXIMIZED = 3;

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;

    private const ushort VK_RBUTTON = 0x02;
    private const ushort VK_SHIFT = 0x10;
    private const ushort VK_CONTROL = 0x11;
    private const ushort VK_MENU = 0x12;
    private const ushort VK_ESCAPE = 0x1B;
    private const ushort VK_V = 0x56;
    private const ushort VK_LWIN = 0x5B;
    private const ushort VK_RWIN = 0x5C;
    private const ushort VK_LSHIFT = 0xA0;
    private const ushort VK_RSHIFT = 0xA1;
    private const ushort VK_LCONTROL = 0xA2;
    private const ushort VK_RCONTROL = 0xA3;
    private const ushort VK_LMENU = 0xA4;
    private const ushort VK_RMENU = 0xA5;

    private const uint ASFW_ANY = 0xFFFFFFFF;

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(uint dwProcessId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    private static IntPtr _lastMainHwnd = IntPtr.Zero;

    private static readonly HashSet<string> AuxiliaryTitles = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "Edit screenshot",
        "\\u7f16\\u8f91\\u622a\\u56fe",
        "Context Editor",
        "Session context",
        "\\u4f1a\\u8bdd\\u4e0a\\u4e0b\\u6587",
        "Edit message",
        "\\u7f16\\u8f91\\u6d88\\u606f",
        "Insert message after",
        "\\u5728\\u6b64\\u6d88\\u606f\\u540e\\u63d2\\u5165"
    };

    private static int ParseInt(string s, int fallback)
    {
        int v;
        return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : fallback;
    }

    private static IntPtr ParseHwnd(string hex)
    {
        if (string.IsNullOrEmpty(hex) || hex == "0" || hex == "-") return IntPtr.Zero;
        long val;
        if (long.TryParse(hex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out val))
        {
            return new IntPtr(val);
        }
        return IntPtr.Zero;
    }

    private static string FormatHwnd(IntPtr h)
    {
        return h == IntPtr.Zero ? "0" : h.ToInt64().ToString("X", CultureInfo.InvariantCulture);
    }

    private static string GetWindowClass(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(128);
        GetClassName(h, sb, sb.Capacity);
        return sb.ToString();
    }

    private static string GetWindowTitleText(IntPtr h)
    {
        StringBuilder sb = new StringBuilder(256);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString();
    }

    private static bool IsValidMainRuneWindow(IntPtr h, HashSet<uint> desktopPids)
    {
        if (h == IntPtr.Zero || !IsWindow(h)) return false;
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        if (desktopPids != null && !desktopPids.Contains(pid)) return false;
        if (!string.Equals(GetWindowClass(h), "RuneWindow", StringComparison.Ordinal)) return false;
        if (!IsWindowVisible(h) && !IsIconic(h)) return false;
        string title = GetWindowTitleText(h);
        if (AuxiliaryTitles.Contains(title)) return false;
        if (!IsIconic(h))
        {
            RECT rc;
            if (GetWindowRect(h, out rc))
            {
                if ((rc.Right - rc.Left) < 200 || (rc.Bottom - rc.Top) < 150) return false;
            }
        }
        return true;
    }

    private static HashSet<uint> GetDesktopPids()
    {
        HashSet<uint> pids = new HashSet<uint>();
        Process[] procs = Process.GetProcessesByName("opencode-desktop");
        for (int i = 0; i < procs.Length; i++)
        {
            try
            {
                pids.Add((uint)procs[i].Id);
            }
            catch { }
            finally
            {
                try { procs[i].Dispose(); } catch { }
            }
        }
        return pids;
    }

    private static IntPtr FindMainRuneWindow(IntPtr preferredHwnd, int bx, int by, int bw, int bh)
    {
        HashSet<uint> pids = GetDesktopPids();
        if (pids.Count == 0) return IntPtr.Zero;

        if (preferredHwnd != IntPtr.Zero && IsValidMainRuneWindow(preferredHwnd, pids))
        {
            _lastMainHwnd = preferredHwnd;
            return preferredHwnd;
        }

        List<IntPtr> candidates = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (IsValidMainRuneWindow(h, pids)) candidates.Add(h);
            return true;
        }, IntPtr.Zero);

        if (candidates.Count == 0) return IntPtr.Zero;
        if (candidates.Count == 1)
        {
            _lastMainHwnd = candidates[0];
            return candidates[0];
        }

        if (bw > 0 && bh > 0)
        {
            IntPtr best = IntPtr.Zero;
            long bestScore = long.MaxValue;
            for (int i = 0; i < candidates.Count; i++)
            {
                RECT rc;
                if (!GetWindowRect(candidates[i], out rc)) continue;
                int rw = rc.Right - rc.Left;
                int rh = rc.Bottom - rc.Top;
                long score = Math.Abs((long)rc.Left - bx) + Math.Abs((long)rc.Top - by) +
                             Math.Abs((long)rw - bw) + Math.Abs((long)rh - bh);
                if (score < bestScore)
                {
                    bestScore = score;
                    best = candidates[i];
                }
            }
            if (best != IntPtr.Zero)
            {
                _lastMainHwnd = best;
                return best;
            }
        }

        if (_lastMainHwnd != IntPtr.Zero && candidates.Contains(_lastMainHwnd))
        {
            return _lastMainHwnd;
        }

        for (int i = 0; i < candidates.Count; i++)
        {
            string t = GetWindowTitleText(candidates[i]);
            if (t.IndexOf("OpenCode", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                _lastMainHwnd = candidates[i];
                return candidates[i];
            }
        }

        _lastMainHwnd = candidates[0];
        return candidates[0];
    }

    private static INPUT MakeKeyInput(ushort vk, bool keyUp, bool extended)
    {
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki.wVk = vk;
        inp.u.ki.wScan = (ushort)MapVirtualKey(vk, 0);
        uint flags = 0;
        if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
        if (keyUp) flags |= KEYEVENTF_KEYUP;
        inp.u.ki.dwFlags = flags;
        inp.u.ki.time = 0;
        inp.u.ki.dwExtraInfo = IntPtr.Zero;
        return inp;
    }

    private static bool SendKeysRaw(params INPUT[] inputs)
    {
        if (inputs == null || inputs.Length == 0) return true;
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        return sent == (uint)inputs.Length;
    }

    private static bool BringToForegroundReliably(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;

        if (IsIconic(hwnd))
        {
            ShowWindow(hwnd, SW_RESTORE);
            Thread.Sleep(40);
        }

        if (GetForegroundWindow() == hwnd) return true;

        try { AllowSetForegroundWindow(ASFW_ANY); } catch { }

        uint curTid = GetCurrentThreadId();
        uint targetPid;
        uint targetTid = GetWindowThreadProcessId(hwnd, out targetPid);
        IntPtr fg = GetForegroundWindow();
        uint fgPid;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;

        bool attachedFg = (fgTid != 0 && fgTid != curTid) && AttachThreadInput(curTid, fgTid, true);
        bool attachedTarget = (targetTid != 0 && targetTid != curTid && targetTid != fgTid) && AttachThreadInput(curTid, targetTid, true);
        try
        {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
        finally
        {
            if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
            if (attachedFg) AttachThreadInput(curTid, fgTid, false);
        }

        if (GetForegroundWindow() != hwnd)
        {
            // Fallback unlock for Windows Foreground Lock: synthetic Alt tap + SetForegroundWindow.
            SendKeysRaw(
                MakeKeyInput(VK_MENU, false, true),
                MakeKeyInput(VK_MENU, true, true)
            );
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }

        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 220)
        {
            if (GetForegroundWindow() == hwnd) return true;
            Thread.Sleep(10);
            if (sw.ElapsedMilliseconds >= 80 && GetForegroundWindow() != hwnd)
            {
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
        }
        return GetForegroundWindow() == hwnd;
    }

    private static void ReleaseHeldModifiers()
    {
        ushort[] mods = new ushort[]
        {
            VK_SHIFT, VK_LSHIFT, VK_RSHIFT,
            VK_MENU, VK_LMENU, VK_RMENU,
            VK_LWIN, VK_RWIN,
            VK_CONTROL, VK_LCONTROL, VK_RCONTROL
        };
        List<INPUT> ups = new List<INPUT>();
        for (int i = 0; i < mods.Length; i++)
        {
            if ((GetAsyncKeyState(mods[i]) & 0x8000) != 0)
            {
                bool ext = mods[i] == VK_RCONTROL || mods[i] == VK_RMENU || mods[i] == VK_LWIN || mods[i] == VK_RWIN;
                ups.Add(MakeKeyInput(mods[i], true, ext));
            }
        }
        if (ups.Count > 0)
        {
            SendKeysRaw(ups.ToArray());
            Thread.Sleep(10);
        }
    }

    private static bool SetClipboardBitmapReliable(Bitmap bmp)
    {
        try
        {
            Clipboard.SetDataObject(bmp, true, 12, 20);
            return Clipboard.ContainsImage();
        }
        catch
        {
            for (int i = 0; i < 6; i++)
            {
                Thread.Sleep(25);
                try
                {
                    Clipboard.SetImage(bmp);
                    if (Clipboard.ContainsImage()) return true;
                }
                catch { }
            }
            return false;
        }
    }

    private static bool CopyFileToClipboard(string filePath)
    {
        if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath)) return false;
        try
        {
            using (Image src = Image.FromFile(filePath))
            using (Bitmap copy = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(copy))
                {
                    g.DrawImage(src, 0, 0, src.Width, src.Height);
                }
                return SetClipboardBitmapReliable(copy);
            }
        }
        catch
        {
            return false;
        }
    }

    private static Image TryReadClipboardImage()
    {
        try
        {
            if (Clipboard.ContainsImage())
            {
                Image img = Clipboard.GetImage();
                if (img != null) return img;
            }
        }
        catch { }

        try
        {
            if (Clipboard.ContainsData("PNG"))
            {
                object data = Clipboard.GetData("PNG");
                MemoryStream ms = data as MemoryStream;
                if (ms != null)
                {
                    using (Image decoded = Image.FromStream(ms))
                    {
                        Bitmap clone = new Bitmap(decoded.Width, decoded.Height, PixelFormat.Format32bppArgb);
                        using (Graphics g = Graphics.FromImage(clone))
                        {
                            g.DrawImage(decoded, 0, 0, decoded.Width, decoded.Height);
                        }
                        return clone;
                    }
                }
            }
        }
        catch { }

        return null;
    }

    private static bool HasAnyClipboardImageFormat()
    {
        try
        {
            return Clipboard.ContainsImage() || Clipboard.ContainsData("PNG");
        }
        catch
        {
            return false;
        }
    }

    private static Bitmap ResizeFlatten(Image img, int maxDim)
    {
        int w = img.Width;
        int h = img.Height;
        int nw = w;
        int nh = h;
        if (maxDim > 0 && (w > maxDim || h > maxDim))
        {
            if (w >= h)
            {
                nw = maxDim;
                nh = Math.Max(1, (int)Math.Round(h * (double)maxDim / (double)w));
            }
            else
            {
                nh = maxDim;
                nw = Math.Max(1, (int)Math.Round(w * (double)maxDim / (double)h));
            }
        }
        Bitmap flat = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
        using (Graphics g = Graphics.FromImage(flat))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.Clear(Color.White);
            g.DrawImage(img, 0, 0, nw, nh);
        }
        return flat;
    }

    private static void SaveJpegAtomic(Bitmap bmp, string outPath, long quality)
    {
        string part = outPath + ".part";
        ImageCodecInfo jpegCodec = null;
        ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
        for (int i = 0; i < codecs.Length; i++)
        {
            if (string.Equals(codecs[i].MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase))
            {
                jpegCodec = codecs[i];
                break;
            }
        }
        if (jpegCodec != null)
        {
            using (EncoderParameters enc = new EncoderParameters(1))
            {
                enc.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                bmp.Save(part, jpegCodec, enc);
            }
        }
        else
        {
            bmp.Save(part, ImageFormat.Jpeg);
        }
        if (File.Exists(outPath))
        {
            try { File.Delete(outPath); } catch { }
        }
        File.Move(part, outPath);
    }

    private static string HandleCapture(string[] parts)
    {
        if (parts.Length < 13) return "ERR\\tBAD_ARGS";
        string outPath = parts[1];
        int maxDim = ParseInt(parts[2], 1568);
        long quality = ParseInt(parts[3], 90);
        int timeoutMs = ParseInt(parts[4], 60000);
        bool hideWindow = parts[5] == "1";
        bool directClipboard = parts[6] == "1";
        int bx = ParseInt(parts[7], 0);
        int by = ParseInt(parts[8], 0);
        int bw = ParseInt(parts[9], 0);
        int bh = ParseInt(parts[10], 0);
        string launchMode = parts[11];
        string snipExe = parts[12];

        IntPtr targetHwnd = FindMainRuneWindow(IntPtr.Zero, bx, by, bw, bh);

        GetAsyncKeyState(VK_RBUTTON);
        GetAsyncKeyState(VK_ESCAPE);
        uint baseSeq = GetClipboardSequenceNumber();

        bool minimized = false;
        if (hideWindow && targetHwnd != IntPtr.Zero && !IsIconic(targetHwnd))
        {
            ShowWindow(targetHwnd, SW_MINIMIZE);
            minimized = true;
            Thread.Sleep(110);
        }

        Process toolProc = null;
        try
        {
            if (string.Equals(launchMode, "win11", StringComparison.OrdinalIgnoreCase))
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo("ms-screenclip:");
                    psi.UseShellExecute = true;
                    toolProc = Process.Start(psi);
                }
                catch
                {
                    ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", "ms-screenclip:");
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    toolProc = Process.Start(psi);
                }
            }
            else
            {
                ProcessStartInfo psi = new ProcessStartInfo(snipExe, "/clip");
                psi.UseShellExecute = false;
                toolProc = Process.Start(psi);
            }
        }
        catch (Exception ex)
        {
            if (minimized) BringToForegroundReliably(targetHwnd);
            return "ERR\\tTOOL_LAUNCH\\t" + ex.Message.Replace('\\r', ' ').Replace('\\n', ' ');
        }

        try
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (((GetAsyncKeyState(VK_RBUTTON) & 0x8001) != 0) || ((GetAsyncKeyState(VK_ESCAPE) & 0x8001) != 0))
                {
                    if (minimized) BringToForegroundReliably(targetHwnd);
                    return "CANCELLED";
                }

                uint nowSeq = GetClipboardSequenceNumber();
                if (nowSeq != baseSeq)
                {
                    Image img = null;
                    bool sawImageFormat = false;
                    for (int attempt = 0; attempt < 6; attempt++)
                    {
                        img = TryReadClipboardImage();
                        if (img != null) break;
                        if (HasAnyClipboardImageFormat()) sawImageFormat = true;
                        Thread.Sleep(15);
                    }

                    if (img != null)
                    {
                        try
                        {
                            if (directClipboard)
                            {
                                if (maxDim > 0 && (img.Width > maxDim || img.Height > maxDim))
                                {
                                    using (Bitmap resized = ResizeFlatten(img, maxDim))
                                    {
                                        SetClipboardBitmapReliable(resized);
                                    }
                                }
                                else if (!Clipboard.ContainsImage())
                                {
                                    using (Bitmap copy = new Bitmap(img.Width, img.Height, PixelFormat.Format24bppRgb))
                                    {
                                        using (Graphics g = Graphics.FromImage(copy))
                                        {
                                            g.Clear(Color.White);
                                            g.DrawImage(img, 0, 0, img.Width, img.Height);
                                        }
                                        SetClipboardBitmapReliable(copy);
                                    }
                                }
                            }
                            else
                            {
                                using (Bitmap flat = ResizeFlatten(img, maxDim))
                                {
                                    SaveJpegAtomic(flat, outPath, quality);
                                }
                            }
                        }
                        finally
                        {
                            img.Dispose();
                        }

                        // Let Windows snip overlay release foreground cleanly before activating OpenCode.
                        Thread.Sleep(35);
                        if (targetHwnd == IntPtr.Zero) targetHwnd = FindMainRuneWindow(IntPtr.Zero, bx, by, bw, bh);
                        bool focused = BringToForegroundReliably(targetHwnd);
                        return string.Format(
                            "OK\\t{0}\\t{1}\\t{2}",
                            directClipboard ? "DIRECT" : "FILE",
                            focused ? "1" : "0",
                            FormatHwnd(targetHwnd)
                        );
                    }

                    if (!sawImageFormat)
                    {
                        baseSeq = nowSeq;
                    }
                }

                Thread.Sleep(15);
            }

            if (minimized) BringToForegroundReliably(targetHwnd);
            return "TIMEOUT";
        }
        finally
        {
            if (toolProc != null)
            {
                try { toolProc.Dispose(); } catch { }
            }
        }
    }

    private static string HandlePreparePaste(string[] parts)
    {
        if (parts.Length < 6) return "ERR\\tBAD_ARGS";
        string filePath = parts[1];
        int bx = ParseInt(parts[2], 0);
        int by = ParseInt(parts[3], 0);
        int bw = ParseInt(parts[4], 0);
        int bh = ParseInt(parts[5], 0);

        if (!string.Equals(filePath, "-", StringComparison.Ordinal))
        {
            if (!CopyFileToClipboard(filePath))
            {
                return "ERR\\tCOPY_FAILED";
            }
        }
        else if (!Clipboard.ContainsImage())
        {
            return "ERR\\tNO_IMAGE";
        }

        IntPtr hwnd = FindMainRuneWindow(IntPtr.Zero, bx, by, bw, bh);
        bool focused = hwnd != IntPtr.Zero && BringToForegroundReliably(hwnd);
        return string.Format("OK\\t{0}\\t{1}", focused ? "1" : "0", FormatHwnd(hwnd));
    }

    private static string HandleSendPaste(string[] parts)
    {
        if (parts.Length < 6) return "ERR\\tBAD_ARGS";
        IntPtr preferred = ParseHwnd(parts[1]);
        int bx = ParseInt(parts[2], 0);
        int by = ParseInt(parts[3], 0);
        int bw = ParseInt(parts[4], 0);
        int bh = ParseInt(parts[5], 0);

        IntPtr hwnd = FindMainRuneWindow(preferred, bx, by, bw, bh);
        if (hwnd == IntPtr.Zero) return "ERR\\tNO_WINDOW";

        if (GetForegroundWindow() != hwnd)
        {
            if (!BringToForegroundReliably(hwnd))
            {
                return "ERR\\tNOT_FOREGROUND";
            }
        }

        if (!Clipboard.ContainsImage())
        {
            return "ERR\\tNO_IMAGE";
        }

        ReleaseHeldModifiers();

        bool ok1 = SendKeysRaw(MakeKeyInput(VK_CONTROL, false, false));
        Thread.Sleep(15);
        bool ok2 = SendKeysRaw(
            MakeKeyInput(VK_V, false, false),
            MakeKeyInput(VK_V, true, false)
        );
        Thread.Sleep(15);
        bool ok3 = SendKeysRaw(MakeKeyInput(VK_CONTROL, true, false));

        return (ok1 && ok2 && ok3) ? "OK\\tSENT" : "ERR\\tSENDINPUT_FAILED";
    }

    [STAThread]
    public static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (line.Length == 0) continue;
            string reply;
            try
            {
                string[] parts = line.Split('\\t');
                string cmd = parts[0];
                if (cmd == "PING")
                {
                    reply = "OK\\tPONG";
                }
                else if (cmd == "COPY")
                {
                    reply = (parts.Length >= 2 && CopyFileToClipboard(parts[1])) ? "OK" : "ERR\\tCOPY_FAILED";
                }
                else if (cmd == "PREPARE_PASTE")
                {
                    reply = HandlePreparePaste(parts);
                }
                else if (cmd == "SEND_PASTE")
                {
                    reply = HandleSendPaste(parts);
                }
                else if (cmd == "CAPTURE")
                {
                    reply = HandleCapture(parts);
                }
                else if (cmd == "EXIT")
                {
                    Console.Out.WriteLine("OK\\tBYE");
                    Console.Out.Flush();
                    break;
                }
                else
                {
                    reply = "ERR\\tUNKNOWN_CMD";
                }
            }
            catch (Exception ex)
            {
                reply = "ERR\\tEXCEPTION\\t" + ex.Message.Replace('\\r', ' ').Replace('\\n', ' ');
            }
            Console.Out.WriteLine(reply);
            Console.Out.Flush();
        }
        return 0;
    }
}
`

function runtimeDir(): string {
  const dir = path.join(os.tmpdir(), RUNTIME_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function findCscPath(): string | null {
  const root = process.env.SystemRoot || "C:\\Windows"
  const candidates = [
    path.join(root, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(root, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function helperExePath(): string {
  const hash = crypto.createHash("sha256").update(NATIVE_HELPER_CS).digest("hex").slice(0, 12)
  return path.join(runtimeDir(), `screenshot-native-${hash}.exe`)
}

let compilePromise: Promise<string | null> | null = null

async function ensureCompiledExe(): Promise<string | null> {
  if (!isWindows()) return null
  const target = helperExePath()
  if (fs.existsSync(target)) return target
  if (compilePromise) return compilePromise

  compilePromise = (async () => {
    try {
      if (fs.existsSync(target)) return target
      const csc = findCscPath()
      if (!csc) return null

      const dir = runtimeDir()
      const nonce = `${process.pid}-${crypto.randomBytes(3).toString("hex")}`
      const csFile = path.join(dir, `screenshot-native-${nonce}.cs`)
      const tmpExe = path.join(dir, `screenshot-native-${nonce}.exe`)
      fs.writeFileSync(csFile, NATIVE_HELPER_CS, "utf8")

      try {
        const ok = await new Promise<boolean>((resolve) => {
          const proc = child.spawn(
            csc,
            [
              "/nologo",
              "/optimize+",
              "/target:exe",
              "/r:System.Drawing.dll",
              "/r:System.Windows.Forms.dll",
              `/out:${tmpExe}`,
              csFile,
            ],
            { windowsHide: true, stdio: "ignore" },
          )
          const timer = setTimeout(() => {
            try {
              proc.kill()
            } catch {}
            resolve(false)
          }, 15_000)
          proc.on("error", () => {
            clearTimeout(timer)
            resolve(false)
          })
          proc.on("close", (code) => {
            clearTimeout(timer)
            resolve((code ?? 1) === 0 && fs.existsSync(tmpExe))
          })
        })
        if (!ok) return null

        try {
          fs.renameSync(tmpExe, target)
        } catch {
          if (!fs.existsSync(target)) {
            fs.copyFileSync(tmpExe, target)
          }
        }
        return fs.existsSync(target) ? target : null
      } finally {
        try {
          fs.unlinkSync(csFile)
        } catch {}
        try {
          if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe)
        } catch {}
      }
    } catch {
      return null
    } finally {
      compilePromise = null
    }
  })()

  return compilePromise
}

interface PendingReq {
  resolve: (line: string) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

let worker: child.ChildProcess | null = null
let workerRl: readline.Interface | null = null
let activeReq: PendingReq | null = null
let requestChain: Promise<void> = Promise.resolve()

function resetWorker(reason?: string) {
  const pending = activeReq
  activeReq = null
  if (pending) {
    clearTimeout(pending.timer)
    pending.reject(new Error(reason || "helper exited"))
  }
  if (workerRl) {
    try {
      workerRl.close()
    } catch {}
    workerRl = null
  }
  if (worker) {
    const proc = worker
    worker = null
    try {
      proc.stdin?.end()
    } catch {}
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill()
    } catch {}
  }
}

async function ensureWorker(): Promise<child.ChildProcess | null> {
  if (worker && worker.exitCode === null && worker.signalCode === null && worker.stdin && !worker.stdin.destroyed) {
    return worker
  }
  resetWorker("restarting")
  const exe = await ensureCompiledExe()
  if (!exe) return null

  const proc = child.spawn(exe, [], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  })
  worker = proc
  const rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity })
  workerRl = rl

  rl.on("line", (line) => {
    const req = activeReq
    if (!req) return
    activeReq = null
    clearTimeout(req.timer)
    req.resolve(line)
  })
  proc.on("error", () => {
    if (worker === proc) resetWorker("helper process error")
  })
  proc.on("close", () => {
    if (worker === proc) resetWorker("helper process closed")
  })
  return proc
}

export async function runNativeHelper(commandLine: string, timeoutMs: number): Promise<string | null> {
  let release!: () => void
  const prev = requestChain
  requestChain = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev

  try {
    const proc = await ensureWorker()
    if (!proc || !proc.stdin || proc.stdin.destroyed) return null

    return await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (activeReq) {
          resetWorker("helper timeout")
        }
        resolve(null)
      }, timeoutMs)

      activeReq = {
        timer,
        resolve: (line) => resolve(line),
        reject: () => resolve(null),
      }

      try {
        proc.stdin!.write(`${commandLine}\n`, "utf8")
      } catch {
        resetWorker("helper write failed")
        resolve(null)
      }
    })
  } finally {
    release()
  }
}

export function warmupNativeHelper(): void {
  if (!isWindows()) return
  void runNativeHelper("PING", 10_000).catch(() => {})
}

export function disposeNativeHelper(): void {
  resetWorker("disposed")
}
