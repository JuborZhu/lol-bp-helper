"""
局内识别用的截图与 OCR（只用 Windows 自带的东西，不额外打包库）：
  - find_game_window / capture：找到"League of Legends (TM) Client"窗口，截它中间区域（海克斯三选一的卡片
    在屏幕中间）：优先用 DXGI 桌面复制（dxgi_capture.py），不行再用 GDI；高分屏缩到 1080 高再存成 BMP，供 OCR 读取
  - WinOcr：常驻的 PowerShell 子进程调用 Windows.Media.Ocr（winocr.ps1），一张图几十毫秒

独占全屏时 GDI 截出来是黑的：抛 CaptureError，提示把游戏改成无边框。
"""

import base64
import ctypes
import hashlib
import json
import logging
import os
import ssl
import subprocess
import threading
import urllib.request
from ctypes import wintypes

from dxgi_capture import DupError, Duplicator
from mayhem import CaptureError

log = logging.getLogger('bp-helper-proxy')

GAME_WINDOW = 'League of Legends (TM) Client'
# 截取范围（占游戏画面的比例）：三张卡片的名字都在这个区域里
CROP = (0.08, 0.12, 0.92, 0.80)
TARGET_H = 1080  # 截图高度超过这个就缩小（4K 屏上字也够大，OCR 更快）
SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'winocr.ps1')
CREATE_NO_WINDOW = 0x08000000
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000  # 认字进程让着游戏

_dpi_done = False


def make_dpi_aware():
    """让本进程按物理像素取窗口坐标（否则高分屏缩放时截图位置会偏）。进程里第一次建窗口之前调用。"""
    global _dpi_done
    if _dpi_done or os.name != 'nt':
        return
    _dpi_done = True
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except (AttributeError, OSError):
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except (AttributeError, OSError):
            pass


if os.name == 'nt':
    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    HANDLE = ctypes.c_void_p
    user32.FindWindowW.restype = HANDLE
    user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
    user32.GetClientRect.argtypes = [HANDLE, ctypes.POINTER(wintypes.RECT)]
    user32.ClientToScreen.argtypes = [HANDLE, ctypes.POINTER(wintypes.POINT)]
    user32.IsIconic.argtypes = [HANDLE]
    user32.GetDC.restype = HANDLE
    user32.GetDC.argtypes = [HANDLE]
    user32.ReleaseDC.argtypes = [HANDLE, HANDLE]
    gdi32.CreateCompatibleDC.restype = HANDLE
    gdi32.CreateCompatibleDC.argtypes = [HANDLE]
    gdi32.CreateCompatibleBitmap.restype = HANDLE
    gdi32.CreateCompatibleBitmap.argtypes = [HANDLE, ctypes.c_int, ctypes.c_int]
    gdi32.SelectObject.restype = HANDLE
    gdi32.SelectObject.argtypes = [HANDLE, HANDLE]
    gdi32.SetStretchBltMode.argtypes = [HANDLE, ctypes.c_int]
    gdi32.SetBrushOrgEx.argtypes = [HANDLE, ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
    gdi32.StretchBlt.argtypes = [HANDLE, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                 HANDLE, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.DWORD]
    gdi32.StretchDIBits.argtypes = [HANDLE, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p,
                                    wintypes.UINT, wintypes.DWORD]
    gdi32.GetDIBits.argtypes = [HANDLE, HANDLE, wintypes.UINT, wintypes.UINT, ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT]
    gdi32.DeleteObject.argtypes = [HANDLE]
    gdi32.DeleteDC.argtypes = [HANDLE]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [('biSize', wintypes.DWORD), ('biWidth', ctypes.c_long), ('biHeight', ctypes.c_long),
                ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD),
                ('biSizeImage', wintypes.DWORD), ('biXPelsPerMeter', ctypes.c_long), ('biYPelsPerMeter', ctypes.c_long),
                ('biClrUsed', wintypes.DWORD), ('biClrImportant', wintypes.DWORD)]


def find_game_window():
    """游戏窗口客户区在屏幕上的位置 (left, top, w, h)；没开游戏 / 最小化时抛 CaptureError。"""
    hwnd = user32.FindWindowW(None, GAME_WINDOW)
    if not hwnd:
        raise CaptureError('没找到游戏窗口')
    if user32.IsIconic(hwnd):
        raise CaptureError('游戏窗口最小化了')
    rc = wintypes.RECT()
    user32.GetClientRect(hwnd, ctypes.byref(rc))
    pt = wintypes.POINT(0, 0)
    user32.ClientToScreen(hwnd, ctypes.byref(pt))
    w, h = rc.right - rc.left, rc.bottom - rc.top
    if w < 200 or h < 200:
        raise CaptureError('游戏窗口太小')
    return pt.x, pt.y, w, h


def bmp_bytes(width, height, pixels):
    """24 位自底向上的 BMP（pixels 为 GetDIBits 的输出，每行已按 4 字节对齐）。"""
    header = BITMAPINFOHEADER(40, width, height, 1, 24, 0, len(pixels), 2835, 2835, 0, 0)
    file_header = b'BM' + (14 + 40 + len(pixels)).to_bytes(4, 'little') + b'\0\0\0\0' + (54).to_bytes(4, 'little')
    return file_header + bytes(header) + pixels


def looks_black(pixels, step=997):
    sample = pixels[::step]
    return not sample or max(sample) < 12


_HIGH_NIBBLE = bytes(i >> 4 for i in range(256))


def fingerprint(pixels, step=7):
    """画面的粗略指纹：抽样像素、去掉低 4 位（细微闪动不算变化）。标题条指纹没变就不用再认字。"""
    return hashlib.md5(pixels[::step].translate(_HIGH_NIBBLE)).hexdigest()


def _shrink(screen, dw, dh, blit):
    """在 dw×dh 的内存位图上执行 blit(mem)（HALFTONE 缩放），取出 24 位像素。"""
    mem = gdi32.CreateCompatibleDC(screen)
    bmp = gdi32.CreateCompatibleBitmap(screen, dw, dh)
    old = gdi32.SelectObject(mem, bmp)
    try:
        gdi32.SetStretchBltMode(mem, 4)  # HALFTONE：缩小时字更清楚
        gdi32.SetBrushOrgEx(mem, 0, 0, None)
        if not blit(mem):
            raise CaptureError('截图失败')
        row = (dw * 3 + 3) // 4 * 4
        buf = ctypes.create_string_buffer(row * dh)
        info = BITMAPINFOHEADER(40, dw, dh, 1, 24, 0, 0, 0, 0, 0, 0)
        if not gdi32.GetDIBits(mem, bmp, 0, dh, buf, ctypes.byref(info), 0):
            raise CaptureError('截图失败')
        return buf.raw
    finally:
        gdi32.SelectObject(mem, old)
        gdi32.DeleteObject(bmp)
        gdi32.DeleteDC(mem)


def capture(path, window=None, crop=None, dup=None):
    """截游戏画面里 crop（占画面的比例，默认中间区域）存成 BMP。返回 {path, scale, left, top, w, h, win, crop, fp, via}：
    截图里的 (x, y) 对应屏幕上 (left + x / scale, top + y / scale)；win 是游戏窗口客户区。
    dup（dxgi_capture.Duplicator）可用时用桌面复制截（游戏直接送显示器时 GDI 截到的是旧画面），不行再用 GDI。"""
    gx, gy, gw, gh = window or find_game_window()
    x1, y1, x2, y2 = crop or CROP
    sx, sy = gx + int(gw * x1), gy + int(gh * y1)
    sw, sh = int(gw * (x2 - x1)), int(gh * (y2 - y1))
    scale = min(1.0, TARGET_H / gh)
    dw, dh = max(1, int(sw * scale)), max(1, int(sh * scale))
    src = None
    if dup is not None:
        try:
            src = dup.grab(sx, sy, sw, sh)
        except DupError as e:
            _note_dup_error(e)
    screen = user32.GetDC(None)
    try:
        if src is not None:
            bmi = BITMAPINFOHEADER(40, sw, -sh, 1, 32, 0, 0, 0, 0, 0, 0)  # 自顶向下的 BGRA
            pixels = _shrink(screen, dw, dh, lambda mem: gdi32.StretchDIBits(
                mem, 0, 0, dw, dh, 0, 0, sw, sh, src, ctypes.byref(bmi), 0, 0x00CC0020) > 0)  # DIB_RGB_COLORS, SRCCOPY
        else:
            pixels = _shrink(screen, dw, dh, lambda mem: gdi32.StretchBlt(
                mem, 0, 0, dw, dh, screen, sx, sy, sw, sh, 0x00CC0020))
    finally:
        user32.ReleaseDC(None, screen)
    if crop is None and looks_black(pixels):  # 只看整块：标题条本来就可能很暗
        raise CaptureError('截到的游戏画面是黑的：请在游戏设置 → 视频里把窗口模式改成"无边框"')
    tmp = path + '.tmp'
    with open(tmp, 'wb') as f:
        f.write(bmp_bytes(dw, dh, pixels))
    os.replace(tmp, path)
    return {'path': path, 'scale': scale, 'left': sx, 'top': sy, 'w': dw, 'h': dh,
            'win': (gx, gy, gw, gh), 'crop': (x1, y1, x2, y2), 'fp': fingerprint(pixels),
            'via': 'gdi' if src is None else 'dxgi'}


_dup_errors = set()


def _note_dup_error(e):
    """桌面复制失败时回退 GDI；同一种错误只记一次日志。"""
    msg = str(e)
    if msg not in _dup_errors:
        _dup_errors.add(msg)
        log.warning('desktop duplication unavailable, using GDI: %s', msg)


class Capture:
    """给 mayhem.Watcher 用：window() 取游戏窗口，调用时截默认区域或指定的标题条。只在识别线程里调用。"""

    def __init__(self, path):
        self.path = path
        self.dup = Duplicator() if os.name == 'nt' else None

    def window(self):
        return find_game_window()

    def __call__(self, region=None):
        return capture(self.path, crop=region, dup=self.dup)


LIVE_URL = 'https://127.0.0.1:2999/liveclientdata/activeplayer'
_live_ctx = ssl.create_default_context()
_live_ctx.check_hostname = False
_live_ctx.verify_mode = ssl.CERT_NONE  # 游戏自带的本机接口是自签名证书


def live_level(timeout=1.0):
    """游戏内 Live Client Data API（本机 2999 端口，Riot 官方）里我的等级；游戏没开 / 加载中返回 None。"""
    try:
        with urllib.request.urlopen(LIVE_URL, timeout=timeout, context=_live_ctx) as res:
            return int(json.loads(res.read()).get('level') or 0) or None
    except (OSError, ValueError, TypeError):
        return None


class OcrError(Exception):
    pass


class WinOcr:
    """常驻的 Windows OCR 子进程（PowerShell + winocr.ps1）。出错时下次调用自动重启。"""

    def __init__(self, lang='zh-Hans-CN', script=SCRIPT, timeout=10):
        self.lang = lang
        self.script = script
        self.timeout = timeout
        self.proc = None
        self.lock = threading.Lock()
        self.unavailable = ''  # 系统缺 OCR 语言包等无法恢复的错误

    def _start(self):
        with open(self.script, encoding='ascii') as f:
            enc = base64.b64encode(f.read().encode('utf-16-le')).decode('ascii')
        env = {**os.environ, 'BPH_OCR_LANG': self.lang}
        self.proc = subprocess.Popen(
            ['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            encoding='utf-8', env=env,
            creationflags=CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS if os.name == 'nt' else 0)
        ready = self._read()
        if not ready.get('ready'):
            self.close()
            err = ready.get('error') or 'OCR 启动失败'
            if 'not installed' in err:
                self.unavailable = f'系统没有简体中文 OCR 组件（设置 → 时间和语言 → 语言 → 中文(简体) → 语言选项里安装"光学字符识别"）'
            raise OcrError(self.unavailable or err)
        log.info('windows ocr ready (%s)', self.lang)

    def _read(self):
        box = {}

        def reader():
            box['line'] = self.proc.stdout.readline()

        t = threading.Thread(target=reader, daemon=True)
        t.start()
        t.join(self.timeout)
        if t.is_alive() or not box.get('line'):
            self.close()
            raise OcrError('OCR 没有响应')
        try:
            return json.loads(box['line'])
        except ValueError:
            self.close()
            raise OcrError(f"OCR 输出看不懂：{box['line'][:100]!r}") from None

    def __call__(self, path):
        with self.lock:
            if self.unavailable:
                raise OcrError(self.unavailable)
            if self.proc is None or self.proc.poll() is not None:
                self._start()
            try:
                self.proc.stdin.write(path + '\n')
                self.proc.stdin.flush()
            except OSError:
                self.close()
                raise OcrError('OCR 进程退出了') from None
            out = self._read()
        if not out.get('ok'):
            raise OcrError(out.get('error') or 'OCR 失败')
        lines = out.get('lines') or []
        return [lines] if isinstance(lines, dict) else lines  # PowerShell 只有一行时不输出数组

    def close(self):
        p, self.proc = self.proc, None
        if p is None:
            return
        try:
            p.stdin.write('exit\n')
            p.stdin.flush()
            p.wait(2)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            p.kill()
