"""
DXGI 桌面复制（Desktop Duplication）截屏：拿显示器实际输出的画面。

游戏无边框全屏、上面又没有别的窗口时，Windows 会让游戏画面直接送显示器（独立翻转 / 多平面叠加），
不经过桌面合成；这时 GDI 从屏幕截到的是桌面合成留下的旧画面（可能一直停在出海克斯之前），
要切出去再切回来、或者别的窗口变化触发一次合成才会更新。桌面复制拿的是显示器真正的输出，没有这个问题，
而且和 GDI 一样不截"截图时排除"的窗口（置顶提示不会被认进去）。

只用 ctypes 调 dxgi.dll / d3d11.dll 的 COM 接口（虚函数表序号取自 Windows SDK 10.0.22621 的头文件），
不额外打包库；开了 HDR 时桌面是 16 位浮点，系统不会替我们转 8 位（实测 DuplicateOutput1 只要 BGRA 也一样），
用 numpy 按"SDR 内容亮度"换算成普通 8 位画面。同一个 Duplicator 只能在一个线程里用（局内识别线程）。
"""

import ctypes
import logging
import time
from ctypes import wintypes

log = logging.getLogger('bp-helper-proxy')

HRESULT = ctypes.c_long
WAIT_TIMEOUT = 0x887A0027  # DXGI_ERROR_WAIT_TIMEOUT：从上次取帧到现在屏幕没变
NOT_FOUND = 0x887A0002  # DXGI_ERROR_NOT_FOUND：枚举到头了
BGRA = 87  # DXGI_FORMAT_B8G8R8A8_UNORM
RGBA16F = 10  # DXGI_FORMAT_R16G16B16A16_FLOAT：开了 HDR 时的桌面格式（scRGB，线性，1.0 = 80 尼特）
D3D11_SDK_VERSION = 7
D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ, D3D11_MAP_READ = 3, 0x20000, 1

# 虚函数表序号（含 IUnknown 的 3 个）
QUERY_INTERFACE, RELEASE = 0, 2
FACTORY1_ENUM_ADAPTERS1 = 12
ADAPTER_ENUM_OUTPUTS = 7
OUTPUT_GET_DESC = 7
OUTPUT1_DUPLICATE_OUTPUT = 22
OUTPUT5_DUPLICATE_OUTPUT1 = 26
DUPL_ACQUIRE_NEXT_FRAME, DUPL_RELEASE_FRAME = 8, 14
DEVICE_CREATE_TEXTURE2D = 5
CTX_MAP, CTX_UNMAP, CTX_COPY_SUBRESOURCE_REGION = 14, 15, 46
TEXTURE2D_GET_DESC = 10


class GUID(ctypes.Structure):
    _fields_ = [('a', ctypes.c_uint32), ('b', ctypes.c_uint16), ('c', ctypes.c_uint16), ('d', ctypes.c_ubyte * 8)]

    @classmethod
    def of(cls, a, b, c, *d):
        return cls(a, b, c, (ctypes.c_ubyte * 8)(*d))


IID_FACTORY1 = GUID.of(0x770aae78, 0xf26f, 0x4dba, 0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87)
IID_OUTPUT1 = GUID.of(0x00cddea8, 0x939b, 0x4b83, 0xa3, 0x40, 0xa6, 0x85, 0x22, 0x66, 0x66, 0xcc)
IID_OUTPUT5 = GUID.of(0x80a07424, 0xab52, 0x42eb, 0x83, 0x3c, 0x0c, 0x42, 0xfd, 0x28, 0x2d, 0x98)
IID_TEXTURE2D = GUID.of(0x6f15aaf2, 0xd208, 0x4e89, 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c)


class OUTPUT_DESC(ctypes.Structure):
    _fields_ = [('DeviceName', wintypes.WCHAR * 32), ('DesktopCoordinates', wintypes.RECT),
                ('AttachedToDesktop', wintypes.BOOL), ('Rotation', ctypes.c_uint), ('Monitor', ctypes.c_void_p)]


class FRAME_INFO(ctypes.Structure):
    _fields_ = [('LastPresentTime', ctypes.c_longlong), ('LastMouseUpdateTime', ctypes.c_longlong),
                ('AccumulatedFrames', ctypes.c_uint), ('RectsCoalesced', wintypes.BOOL),
                ('ProtectedContentMaskedOut', wintypes.BOOL), ('PointerX', ctypes.c_long), ('PointerY', ctypes.c_long),
                ('PointerVisible', wintypes.BOOL), ('TotalMetadataBufferSize', ctypes.c_uint),
                ('PointerShapeBufferSize', ctypes.c_uint)]


class TEXTURE2D_DESC(ctypes.Structure):
    _fields_ = [('Width', ctypes.c_uint), ('Height', ctypes.c_uint), ('MipLevels', ctypes.c_uint),
                ('ArraySize', ctypes.c_uint), ('Format', ctypes.c_uint), ('SampleCount', ctypes.c_uint),
                ('SampleQuality', ctypes.c_uint), ('Usage', ctypes.c_uint), ('BindFlags', ctypes.c_uint),
                ('CPUAccessFlags', ctypes.c_uint), ('MiscFlags', ctypes.c_uint)]


class BOX(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint) for n in ('left', 'top', 'front', 'right', 'bottom', 'back')]


class MAPPED(ctypes.Structure):
    _fields_ = [('pData', ctypes.c_void_p), ('RowPitch', ctypes.c_uint), ('DepthPitch', ctypes.c_uint)]


class DupError(Exception):
    pass


class DupBusy(DupError):
    """暂时没拿到画面（屏幕没变、又没有这块区域的旧画面）：这次用 GDI，复制本身不用重建。"""


def _call(obj, idx, *args, argtypes=(), restype=HRESULT):
    vtbl = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    fn = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vtbl[idx])
    return fn(obj, *args)


def _check(hr, what):
    if hr < 0:
        raise DupError(f'{what} 失败 0x{hr & 0xFFFFFFFF:08X}')


def _release(obj):
    if obj:
        _call(obj, RELEASE, restype=ctypes.c_ulong)


def _qi(obj, iid, what):
    out = ctypes.c_void_p()
    _check(_call(obj, QUERY_INTERFACE, ctypes.byref(iid), ctypes.byref(out),
                 argtypes=(ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p))), what)
    return out


class Duplicator:
    """grab(x, y, w, h)：屏幕上这块区域（物理像素）→ 自顶向下、每行 w*4 字节的 BGRA。出错抛 DupError，
    下次调用自动重建（切分辨率、锁屏、UAC 弹窗都会让复制失效）。"""

    RETRY = 30  # 建不起来（不支持、远程桌面等）时隔多久再试，免得每次截图都白建一遍

    def __init__(self, acquire_ms=150):
        self.acquire_ms = acquire_ms
        self.retry_at, self.error = 0.0, ''
        self._clear()

    def _clear(self):
        self.device = self.ctx = self.dupl = None
        self.origin = (0, 0)
        self.white = 1.0  # HDR 时 SDR 白色在 scRGB 里的值
        self.bounds = None  # 这块显示器在桌面上的范围 (l, t, r, b)
        self.staging = None
        self.staging_key = None  # (区域, 尺寸)：暂存纹理里现在是哪块的画面
        self.fresh = False  # 暂存纹理里的画面是不是取过帧之后的

    def close(self):
        for o in (self.staging, self.dupl, self.ctx, self.device):
            try:
                _release(o)
            except OSError:
                pass
        self._clear()

    def _open(self, cx, cy):
        dxgi, d3d11 = ctypes.windll.dxgi, ctypes.windll.d3d11
        factory = ctypes.c_void_p()
        _check(dxgi.CreateDXGIFactory1(ctypes.byref(IID_FACTORY1), ctypes.byref(factory)), 'CreateDXGIFactory1')
        found = None
        try:
            i = 0
            while found is None:
                adapter = ctypes.c_void_p()
                hr = _call(factory, FACTORY1_ENUM_ADAPTERS1, i, ctypes.byref(adapter),
                           argtypes=(ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)))
                if hr & 0xFFFFFFFF == NOT_FOUND:
                    break
                _check(hr, 'EnumAdapters1')
                j = 0
                while True:
                    output = ctypes.c_void_p()
                    hr = _call(adapter, ADAPTER_ENUM_OUTPUTS, j, ctypes.byref(output),
                               argtypes=(ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)))
                    if hr & 0xFFFFFFFF == NOT_FOUND:
                        break
                    _check(hr, 'EnumOutputs')
                    desc = OUTPUT_DESC()
                    _call(output, OUTPUT_GET_DESC, ctypes.byref(desc), argtypes=(ctypes.POINTER(OUTPUT_DESC),))
                    r = desc.DesktopCoordinates
                    if desc.AttachedToDesktop and r.left <= cx < r.right and r.top <= cy < r.bottom:
                        found = (adapter, output, (r.left, r.top, r.right, r.bottom), desc.DeviceName)
                        break
                    _release(output)
                    j += 1
                if found is None:
                    _release(adapter)
                i += 1
        finally:
            _release(factory)
        if found is None:
            raise DupError('没找到游戏所在的显示器')
        adapter, output, bounds, name = found
        try:
            device, ctx, level = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_uint()
            # 必须用显示器所在的显卡建设备（核显 + 独显、远程桌面虚拟显卡并存时默认显卡不一定是它）
            _check(d3d11.D3D11CreateDevice(adapter, 0, None, 0, None, 0, D3D11_SDK_VERSION,
                                           ctypes.byref(device), ctypes.byref(level), ctypes.byref(ctx)),
                   'D3D11CreateDevice')
            self.device, self.ctx = device, ctx
            self.dupl = self._duplicate(output, device)
        except Exception:
            self.close()
            raise
        finally:
            _release(output)
            _release(adapter)
        self.bounds = bounds
        self.origin = bounds[:2]
        self.white = sdr_white(name)

    @staticmethod
    def _duplicate(output, device):
        """优先 DuplicateOutput1（声明能处理 BGRA 和 16 位浮点，开了 HDR 时才能复制）；
        老系统（Win10 1703 以前）没有 IDXGIOutput5，用 DuplicateOutput。"""
        dupl = ctypes.c_void_p()
        try:
            output5 = _qi(output, IID_OUTPUT5, 'IDXGIOutput5')
        except DupError:
            output5 = None
        if output5:
            try:
                fmts = (ctypes.c_uint * 2)(BGRA, RGBA16F)
                _check(_call(output5, OUTPUT5_DUPLICATE_OUTPUT1, device, 0, 2, fmts, ctypes.byref(dupl),
                             argtypes=(ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_uint),
                                       ctypes.POINTER(ctypes.c_void_p))), 'DuplicateOutput1')
                return dupl
            finally:
                _release(output5)
        output1 = _qi(output, IID_OUTPUT1, 'IDXGIOutput1')
        try:
            _check(_call(output1, OUTPUT1_DUPLICATE_OUTPUT, device, ctypes.byref(dupl),
                         argtypes=(ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))), 'DuplicateOutput')
            return dupl
        finally:
            _release(output1)

    def _staging_for(self, w, h, fmt):
        key = (w, h, fmt)
        if self.staging is not None and self.staging_key and self.staging_key[1] == key:
            return
        _release(self.staging)
        self.staging, self.staging_key, self.fresh = None, None, False
        desc = TEXTURE2D_DESC(w, h, 1, 1, fmt, 1, 0, D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ, 0)
        tex = ctypes.c_void_p()
        _check(_call(self.device, DEVICE_CREATE_TEXTURE2D, ctypes.byref(desc), None, ctypes.byref(tex),
                     argtypes=(ctypes.POINTER(TEXTURE2D_DESC), ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p))),
               'CreateTexture2D')
        self.staging = tex
        self.staging_key = (None, key)

    def _acquire(self, region, x, y, w, h):
        """取一帧，有新画面就把这块区域拷进暂存纹理，返回 True；没有新画面（超时、只有鼠标动了、
        刚建好复制时的第一帧是空的）返回 False。"""
        info, res = FRAME_INFO(), ctypes.c_void_p()
        hr = _call(self.dupl, DUPL_ACQUIRE_NEXT_FRAME, self.acquire_ms, ctypes.byref(info), ctypes.byref(res),
                   argtypes=(ctypes.c_uint, ctypes.POINTER(FRAME_INFO), ctypes.POINTER(ctypes.c_void_p)))
        if hr & 0xFFFFFFFF == WAIT_TIMEOUT:
            return False
        _check(hr, 'AcquireNextFrame')
        try:
            if info.LastPresentTime == 0:
                return False
            tex = _qi(res, IID_TEXTURE2D, 'ID3D11Texture2D')
            try:
                desc = TEXTURE2D_DESC()
                _call(tex, TEXTURE2D_GET_DESC, ctypes.byref(desc), argtypes=(ctypes.POINTER(TEXTURE2D_DESC),), restype=None)
                if desc.Format not in (BGRA, RGBA16F):
                    raise DupError(f'不支持的桌面格式 {desc.Format}')
                self._staging_for(w, h, desc.Format)
                ox, oy = self.origin
                box = BOX(x - ox, y - oy, 0, x - ox + w, y - oy + h, 1)
                _call(self.ctx, CTX_COPY_SUBRESOURCE_REGION, self.staging, 0, 0, 0, 0, tex, 0, ctypes.byref(box),
                      argtypes=(ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint,
                                ctypes.c_void_p, ctypes.c_uint, ctypes.POINTER(BOX)), restype=None)
                self.staging_key = (region, self.staging_key[1])
                self.fresh = True
                return True
            finally:
                _release(tex)
        finally:
            _release(res)
            _call(self.dupl, DUPL_RELEASE_FRAME)

    def grab(self, x, y, w, h):
        if self.dupl is None and time.time() < self.retry_at:
            raise DupError(self.error)
        try:
            return self._grab(x, y, w, h)
        except DupBusy:
            raise
        except (DupError, OSError) as e:
            self.close()
            self.error, self.retry_at = str(e), time.time() + self.RETRY
            raise DupError(self.error) from None

    def _grab(self, x, y, w, h):
        if self.dupl is None:
            self._open(x + w // 2, y + h // 2)
        l, t, r, b = self.bounds
        if x < l or y < t or x + w > r or y + h > b:
            self.close()  # 游戏换了显示器：下次按新位置重建
            raise DupBusy('截图区域超出显示器')
        region = (x, y, w, h)
        for _ in range(3):
            if self._acquire(region, x, y, w, h):
                break
            if self.fresh and self.staging_key and self.staging_key[0] == region:
                break  # 屏幕没变：暂存纹理里正好是这块区域，它就是最新的
        else:
            raise DupBusy('屏幕没有新画面')
        mapped = MAPPED()
        _check(_call(self.ctx, CTX_MAP, self.staging, 0, D3D11_MAP_READ, 0, ctypes.byref(mapped),
                     argtypes=(ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(MAPPED))),
               'Map')
        fmt = self.staging_key[1][2]
        try:
            row = w * (8 if fmt == RGBA16F else 4)
            buf = ctypes.create_string_buffer(row * h)
            if mapped.RowPitch == row:
                ctypes.memmove(buf, mapped.pData, row * h)
            else:
                for i in range(h):
                    ctypes.memmove(ctypes.byref(buf, i * row), mapped.pData + i * mapped.RowPitch, row)
        finally:
            _call(self.ctx, CTX_UNMAP, self.staging, 0, argtypes=(ctypes.c_void_p, ctypes.c_uint), restype=None)
        return hdr_to_bgra(buf, w, h, self.white) if fmt == RGBA16F else buf


_SRGB = None


def hdr_to_bgra(buf, w, h, white=1.0):
    """scRGB 16 位浮点（RGBA，线性）→ 8 位 BGRA（sRGB）：先除以 SDR 白色，超过的截掉（游戏界面的字本来就是白的）。"""
    global _SRGB
    import numpy as np
    if _SRGB is None:
        x = np.arange(4096, dtype=np.float32) / 4095
        _SRGB = np.round(np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055) * 255).astype(np.uint8)
    px = np.frombuffer(buf, dtype=np.float16).reshape(h, w, 4)[:, :, 2::-1].astype(np.float32)  # RGB → BGR
    idx = np.clip(px * (4095 / white), 0, 4095).astype(np.uint16)
    out = np.empty((h, w, 4), dtype=np.uint8)
    out[:, :, :3] = _SRGB[idx]
    out[:, :, 3] = 255
    return out.tobytes()


# ───────── SDR 白色亮度（Windows 设置 → 显示 → HDR →"SDR 内容亮度"）─────────

class LUID(ctypes.Structure):
    _fields_ = [('LowPart', wintypes.DWORD), ('HighPart', ctypes.c_long)]


class DC_HEADER(ctypes.Structure):
    _fields_ = [('type', ctypes.c_uint), ('size', ctypes.c_uint), ('adapterId', LUID), ('id', ctypes.c_uint)]


class DC_PATH(ctypes.Structure):
    _fields_ = [('srcAdapter', LUID), ('srcId', ctypes.c_uint), ('srcMode', ctypes.c_uint), ('srcFlags', ctypes.c_uint),
                ('tgtAdapter', LUID), ('tgtId', ctypes.c_uint), ('tgtMode', ctypes.c_uint), ('tech', ctypes.c_uint),
                ('rotation', ctypes.c_uint), ('scaling', ctypes.c_uint), ('refreshN', ctypes.c_uint),
                ('refreshD', ctypes.c_uint), ('scanline', ctypes.c_uint), ('available', wintypes.BOOL),
                ('tgtFlags', ctypes.c_uint), ('flags', ctypes.c_uint)]


class DC_SOURCE_NAME(ctypes.Structure):
    _fields_ = [('header', DC_HEADER), ('name', wintypes.WCHAR * 32)]


class DC_SDR_WHITE(ctypes.Structure):
    _fields_ = [('header', DC_HEADER), ('level', ctypes.c_ulong)]


def sdr_white(device_name):
    """这块显示器的 SDR 白色在 scRGB 里是多少（1.0 = 80 尼特，默认设置下约 2.5）；查不到返回 1.0。"""
    try:
        u = ctypes.windll.user32
        n_path, n_mode = ctypes.c_uint(), ctypes.c_uint()
        if u.GetDisplayConfigBufferSizes(2, ctypes.byref(n_path), ctypes.byref(n_mode)):  # QDC_ONLY_ACTIVE_PATHS
            return 1.0
        paths = (DC_PATH * n_path.value)()
        modes = (ctypes.c_ubyte * (64 * n_mode.value))()
        if u.QueryDisplayConfig(2, ctypes.byref(n_path), paths, ctypes.byref(n_mode), modes, None):
            return 1.0
        for p in paths[:n_path.value]:
            src = DC_SOURCE_NAME(DC_HEADER(1, ctypes.sizeof(DC_SOURCE_NAME), p.srcAdapter, p.srcId))  # GET_SOURCE_NAME
            if u.DisplayConfigGetDeviceInfo(ctypes.byref(src)) or src.name != device_name:
                continue
            white = DC_SDR_WHITE(DC_HEADER(11, ctypes.sizeof(DC_SDR_WHITE), p.tgtAdapter, p.tgtId))  # GET_SDR_WHITE_LEVEL
            if u.DisplayConfigGetDeviceInfo(ctypes.byref(white)) == 0 and white.level >= 1000:
                return white.level / 1000
        return 1.0
    except (AttributeError, OSError):
        return 1.0
