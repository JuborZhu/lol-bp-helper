"""
BP 助手 exe 入口：安装器 + 窗口启动器 + 后台服务（PyInstaller 打包成单个 exe，见 ../build_exe.py）。

双击运行（或桌面 / 开始菜单里的「BP 助手」）：
  没装过：找到已激活的 Pengu Loader（没有就装 exe 里自带的一份并激活，需要一次管理员确认）
          → 放入插件 → exe 复制到 %LOCALAPPDATA%\\bp-helper、设为开机自启、建快捷方式 → 打开窗口
  装过了：双击的是新版 exe 就先静默更新；确保后台服务在运行；打开窗口（已开着就切到前台）
命令行：
  BP助手.exe --uninstall         卸载（开始菜单里的「卸载 BP 助手」）
  BP助手.exe --daemon            后台服务本体（开机自启用）
  BP助手.exe --serve --port N    其余参数原样交给 lolalytics_proxy（调试用）
  BP助手.exe --pengu-on DIR / --pengu-off   写 / 删 Pengu 激活注册表（安装器提权后自己调用）
"""

import ctypes
import ctypes.wintypes as wt
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import winreg

import lolalytics_proxy as proxy

TITLE = 'BP 助手'
EXE_NAME = 'BP助手.exe'
INSTALL_DIR = proxy.DATA_DIR
INSTALLED_EXE = os.path.join(INSTALL_DIR, EXE_NAME)
INFO_FILE = os.path.join(INSTALL_DIR, 'install.json')
OWN_PENGU_DIR = os.path.join(INSTALL_DIR, 'PenguLoader')
BUNDLE = getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(__file__)))
RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'
RUN_NAME = 'BPHelper'
# Pengu Loader 的"激活"：让英雄联盟客户端启动时先经过 core.dll（和 Pengu 自己点"激活"写的值一样）
IFEO_KEY = r'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\LeagueClientUx.exe'
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
WINDOW_CLASS = 'Chrome_WidgetWin_1'  # Chrome / Edge 的窗口类名，窗口标题是页面标题「BP 助手」

MB_OKCANCEL, MB_YESNO = 0x1, 0x4
MB_ICONERROR, MB_ICONQUESTION, MB_ICONWARNING, MB_ICONINFO = 0x10, 0x20, 0x30, 0x40
IDOK, IDYES = 1, 6

DONE_TEXT = """安装完成！

1. 重启英雄联盟客户端（已经开着的话先完全退出再打开），之后 BP 助手才能读到选人信息。
2. 点「确定」会打开 BP 助手窗口。先到「英雄池」页，在各个位置添加你常玩的英雄。
3. 以后双击桌面上的「BP 助手」就能打开窗口；进入选人时窗口也会自动弹出。

BP 助手会随开机在后台运行（只在本机，几乎不占资源）。
卸载：开始菜单 → BP 助手 → 卸载 BP 助手。"""


def msg(text, flags=MB_ICONINFO):
    return ctypes.windll.user32.MessageBoxW(None, text, TITLE, flags | 0x10000)  # MB_SETFOREGROUND


def same_path(a, b):
    return bool(a and b) and os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def file_hash(path):
    try:
        with open(path, 'rb') as f:
            return hashlib.sha1(f.read()).hexdigest()
    except OSError:
        return None


# ───────────────────────── Pengu Loader ─────────────────────────

def ifeo_open(access):
    return winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, IFEO_KEY, 0, access | winreg.KEY_WOW64_64KEY)


def pengu_dir():
    """已激活的 Pengu Loader 所在目录；没激活或 core.dll 不在了返回 None。"""
    try:
        with ifeo_open(winreg.KEY_READ) as k:
            debugger = winreg.QueryValueEx(k, 'Debugger')[0]
    except OSError:
        return None
    m = re.search(r'"([^"]+)\\core\.dll"', str(debugger), re.I)
    return m.group(1) if m and os.path.isfile(os.path.join(m.group(1), 'core.dll')) else None


def set_pengu(core_dir):
    """（需管理员）激活 / 停用 Pengu Loader。core_dir 为 None 表示停用。"""
    if core_dir is None:
        try:
            with ifeo_open(winreg.KEY_SET_VALUE) as k:
                winreg.DeleteValue(k, 'Debugger')
        except FileNotFoundError:
            pass
        return
    value = f'rundll32 "{os.path.join(core_dir, "core.dll")}", #6000 '
    with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, IFEO_KEY, 0,
                            winreg.KEY_SET_VALUE | winreg.KEY_WOW64_64KEY) as k:
        winreg.SetValueEx(k, 'Debugger', 0, winreg.REG_SZ, value)


class SHELLEXECUTEINFOW(ctypes.Structure):
    _fields_ = [
        ('cbSize', wt.DWORD), ('fMask', ctypes.c_ulong), ('hwnd', wt.HWND), ('lpVerb', wt.LPCWSTR),
        ('lpFile', wt.LPCWSTR), ('lpParameters', wt.LPCWSTR), ('lpDirectory', wt.LPCWSTR), ('nShow', ctypes.c_int),
        ('hInstApp', wt.HINSTANCE), ('lpIDList', ctypes.c_void_p), ('lpClass', wt.LPCWSTR), ('hkeyClass', wt.HKEY),
        ('dwHotKey', wt.DWORD), ('hIconOrMonitor', wt.HANDLE), ('hProcess', wt.HANDLE),
    ]


def run_elevated(args):
    """以管理员身份运行本 exe 并等它结束；返回退出码，用户拒绝提权返回 None。"""
    shell32 = ctypes.WinDLL('shell32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    shell32.ShellExecuteExW.argtypes = [ctypes.POINTER(SHELLEXECUTEINFOW)]
    kernel32.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
    kernel32.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
    kernel32.CloseHandle.argtypes = [wt.HANDLE]
    info = SHELLEXECUTEINFOW(cbSize=ctypes.sizeof(SHELLEXECUTEINFOW), fMask=0x40,  # SEE_MASK_NOCLOSEPROCESS
                             lpVerb='runas', lpFile=sys.executable,
                             lpParameters=subprocess.list2cmdline(args), nShow=0)
    if not shell32.ShellExecuteExW(ctypes.byref(info)):
        return None
    kernel32.WaitForSingleObject(info.hProcess, 0xFFFFFFFF)
    code = wt.DWORD()
    kernel32.GetExitCodeProcess(info.hProcess, ctypes.byref(code))
    kernel32.CloseHandle(info.hProcess)
    return code.value


def install_own_pengu():
    """把 exe 自带的 Pengu Loader 放到安装目录并激活。成功返回目录，失败返回 None（已提示用户）。"""
    if msg('BP 助手需要 Pengu Loader（开源的英雄联盟客户端插件加载器）才能读取选人信息，'
           '你的电脑上还没有。\n\n接下来会自动安装并启用它。Windows 会弹窗询问是否允许修改设备，请点「是」。',
           MB_OKCANCEL | MB_ICONINFO) != IDOK:
        return None
    src = os.path.join(BUNDLE, 'PenguLoader')
    os.makedirs(OWN_PENGU_DIR, exist_ok=True)
    for name in os.listdir(src):  # 只覆盖程序文件，保留已有的 datastore / plugins
        shutil.copyfile(os.path.join(src, name), os.path.join(OWN_PENGU_DIR, name))
    code = run_elevated(['--pengu-on', OWN_PENGU_DIR])
    if code != 0 or not same_path(pengu_dir(), OWN_PENGU_DIR):
        msg('没能启用 Pengu Loader（需要在 Windows 弹窗里点「是」）。\n\n请重新双击 BP助手.exe 再试一次。', MB_ICONWARNING)
        return None
    return OWN_PENGU_DIR


# ───────────────────────── 后台服务与窗口 ─────────────────────────

def service_up():
    try:
        with urllib.request.urlopen(f'http://{proxy.HOST}:{proxy.PORT}/health', timeout=1) as res:
            return res.status == 200
    except OSError:
        return False


def start_daemon():
    # 让新进程自己解包，不要沿用本进程（启动器退出后会删掉）的临时目录
    env = {**os.environ, 'PYINSTALLER_RESET_ENVIRONMENT': '1'}
    subprocess.Popen([INSTALLED_EXE, '--daemon'], env=env, close_fds=True,
                     creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)


def ensure_daemon(timeout=20):
    """后台服务没在运行就启动它，并等到端口可用。"""
    if service_up():
        return True
    start_daemon()
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.5)
        if service_up():
            return True
    return False


def show_window():
    """窗口已开着就切到前台，否则用 Chrome / Edge 应用模式打开。"""
    user32 = ctypes.windll.user32
    user32.FindWindowW.restype = wt.HWND
    hwnd = user32.FindWindowW(WINDOW_CLASS, TITLE)
    if hwnd:
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
        user32.SetForegroundWindow(hwnd)
        return
    if not proxy.open_window(proxy.PORT):
        msg('打不开 BP 助手窗口（没找到 Chrome / Edge，默认浏览器也没能打开）。\n\n'
            f'可以手动用浏览器打开 http://{proxy.HOST}:{proxy.PORT}/', MB_ICONWARNING)


# ───────────────────────── 安装 / 更新 / 卸载 ─────────────────────────

def stop_installed():
    """结束正在运行的已安装副本（不含自己和自己的 PyInstaller 父进程）。"""
    script = ('$me = [int]$env:BPH_PID; '
              '$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$me").ParentProcessId; '
              'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $env:BPH_EXE '
              '-and $_.ProcessId -ne $me -and $_.ProcessId -ne $parent } | '
              'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }')
    env = {**os.environ, 'BPH_PID': str(os.getpid()), 'BPH_EXE': INSTALLED_EXE}
    subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', script],
                   env=env, creationflags=NO_WINDOW, capture_output=True, timeout=60)


def copy_self():
    if same_path(sys.executable, INSTALLED_EXE):
        return
    os.makedirs(INSTALL_DIR, exist_ok=True)
    for attempt in range(10):  # 刚结束的旧进程可能还没释放文件
        try:
            shutil.copyfile(sys.executable, INSTALLED_EXE)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.5)


def set_autostart(enabled):
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
        if enabled:
            winreg.SetValueEx(k, RUN_NAME, 0, winreg.REG_SZ, f'"{INSTALLED_EXE}" --daemon')
        else:
            try:
                winreg.DeleteValue(k, RUN_NAME)
            except FileNotFoundError:
                pass


def installed():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            winreg.QueryValueEx(k, RUN_NAME)
        return True
    except OSError:
        return False


def make_shortcuts():
    """桌面「BP 助手」+ 开始菜单「BP 助手」文件夹（打开 / 卸载），返回建好的快捷方式路径。"""
    script = r'''
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ws = New-Object -ComObject WScript.Shell
$exe = $env:BPH_EXE
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) $env:BPH_TITLE
New-Item -ItemType Directory -Force -Path $menu | Out-Null
$links = @(
  @((Join-Path ([Environment]::GetFolderPath('Desktop')) ($env:BPH_TITLE + '.lnk')), ''),
  @((Join-Path $menu ($env:BPH_TITLE + '.lnk')), ''),
  @((Join-Path $menu ($env:BPH_UNINSTALL + '.lnk')), '--uninstall')
)
foreach ($l in $links) {
  $s = $ws.CreateShortcut($l[0]); $s.TargetPath = $exe; $s.Arguments = $l[1]
  $s.WorkingDirectory = Split-Path $exe; $s.Save(); $l[0]
}'''
    env = {**os.environ, 'BPH_EXE': INSTALLED_EXE, 'BPH_TITLE': TITLE, 'BPH_UNINSTALL': f'卸载 {TITLE}'}
    out = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', script],
                         env=env, creationflags=NO_WINDOW, capture_output=True, timeout=60,
                         encoding='utf-8', errors='replace')
    return [line.strip() for line in out.stdout.splitlines() if line.strip().lower().endswith('.lnk')]


def load_info():
    try:
        with open(INFO_FILE, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def install(quiet=False):
    """安装或更新。quiet=True（更新）时只在插件有变化时提示重启客户端。成功返回 True。"""
    pengu = pengu_dir()
    own = same_path(pengu, OWN_PENGU_DIR)
    if pengu is None:
        pengu = install_own_pengu()
        if pengu is None:
            return False
        own = True
    plugin_dir = os.path.join(pengu, 'plugins', 'bp-helper')
    plugin_file = os.path.join(plugin_dir, 'index.js')
    bundled_plugin = os.path.join(BUNDLE, 'index.js')
    plugin_changed = file_hash(plugin_file) != file_hash(bundled_plugin)
    try:
        os.makedirs(plugin_dir, exist_ok=True)
        shutil.copyfile(bundled_plugin, plugin_file)
    except OSError as e:
        msg(f'没法把插件放进 Pengu Loader 的目录：\n{plugin_dir}\n\n{e}\n\n'
            '可以右键 BP助手.exe →「以管理员身份运行」再试。', MB_ICONERROR)
        return False
    stop_installed()
    copy_self()
    set_autostart(True)
    shortcuts = make_shortcuts()
    with open(INFO_FILE, 'w', encoding='utf-8') as f:
        json.dump({'pengu': pengu, 'ownPengu': own, 'version': proxy.VERSION, 'shortcuts': shortcuts},
                  f, ensure_ascii=False)
    ensure_daemon()
    if not quiet:
        msg(DONE_TEXT)
    elif plugin_changed:
        msg(f'BP 助手已更新到 v{proxy.VERSION}。\n\n客户端插件也有更新，重启英雄联盟客户端后生效。')
    return True


def uninstall():
    if msg('确定要卸载 BP 助手吗？', MB_YESNO | MB_ICONQUESTION) != IDYES:
        return
    info = load_info()
    stop_installed()
    set_autostart(False)
    for path in info.get('shortcuts', []):
        try:
            os.remove(path)
        except OSError:
            pass
    for path in info.get('shortcuts', []):  # 开始菜单里的空文件夹
        try:
            os.rmdir(os.path.dirname(path))
        except OSError:
            pass
    pengu = info.get('pengu') or pengu_dir()
    if pengu:
        shutil.rmtree(os.path.join(pengu, 'plugins', 'bp-helper'), ignore_errors=True)
    note = ''
    if info.get('ownPengu') and same_path(pengu_dir(), OWN_PENGU_DIR):
        if run_elevated(['--pengu-off']) != 0:
            note = '\n\n（Pengu Loader 没能停用：Windows 弹窗里需要点「是」。不影响游戏，以后再卸载一次即可。）'
    try:
        os.remove(INFO_FILE)
    except OSError:
        pass
    msg(f'BP 助手已卸载，重启英雄联盟客户端后生效。\n\n'
        f'剩下的缓存和设置在 {INSTALL_DIR}，不需要的话可以手动删掉这个文件夹。{note}')


def launch():
    """双击：没装就安装，是新版就更新，然后打开窗口。"""
    if not installed() or not os.path.isfile(INSTALLED_EXE):
        if not install():
            return
    elif not same_path(sys.executable, INSTALLED_EXE) and file_hash(sys.executable) != file_hash(INSTALLED_EXE):
        if not install(quiet=True):
            return
    if not ensure_daemon():
        msg(f'BP 助手的后台服务没能启动，日志在：\n{proxy.LOG_FILE}', MB_ICONERROR)
        return
    show_window()


def main():
    args = sys.argv[1:]
    if args[:1] == ['--pengu-on'] and len(args) == 2:
        set_pengu(args[1])
        return
    if args == ['--pengu-off']:
        set_pengu(None)
        return
    try:
        if args == ['--uninstall']:
            uninstall()
            return
        if args:
            # --daemon 或调试参数：交给本地服务
            sys.argv = [sys.argv[0]] + [a for a in args if a != '--daemon']
            proxy.main()
            return
        launch()
    except Exception as e:  # noqa: BLE001
        msg(f'出错了：{e!r}\n\n可以把这段文字截图发给给你 BP助手.exe 的人。', MB_ICONERROR)


if __name__ == '__main__':
    main()
