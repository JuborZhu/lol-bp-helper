"""
回放跳转：打开回放后自动跳到某个时间点（死亡复盘用）。

客户端插件负责下载 / 打开回放（客户端接口 /lol-replays/...）；本模块负责"跳到哪一秒"：
用 Riot 官方的回放控制接口（游戏进程里的 https://127.0.0.1:2999/replay/playback，自签名证书）。
这个接口要在游戏配置 game.cfg 的 [General] 里写 EnableReplayApi=1 才会开，下次启动游戏（包括回放）生效。
"""

import json
import logging
import os
import re
import shutil
import ssl
import subprocess
import threading
import time
import urllib.request

PLAYBACK_URL = 'https://127.0.0.1:2999/replay/playback'
SEEK_BEFORE = 15  # 跳到死亡前多少秒
SEEK_TIMEOUT = 300  # 等回放加载最多多少秒（含下载）
LENGTH_TOLERANCE = 90  # 回放长度和对局时长相差超过这么多秒，认为开着的是别的回放
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
CLIENT_EXES = ('LeagueClientUx.exe', 'LeagueClient.exe', 'League of Legends.exe')

log = logging.getLogger('bp-helper-proxy')


# ───────────────────────── game.cfg ─────────────────────────

def running_client_dirs():
    """正在运行的英雄联盟客户端 / 游戏进程所在目录（Windows）。"""
    if os.name != 'nt':
        return []
    names = ' or '.join(f"Name='{n}'" for n in CLIENT_EXES)
    script = f'Get-CimInstance Win32_Process -Filter "{names}" | ForEach-Object {{ $_.ExecutablePath }}'
    try:
        out = subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command',
                              '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' + script],
                             capture_output=True, timeout=20, creationflags=NO_WINDOW, encoding='utf-8', errors='replace')
    except (OSError, subprocess.SubprocessError):
        return []
    return sorted({os.path.dirname(p.strip()) for p in out.stdout.splitlines() if p.strip()})


def find_game_cfgs(dirs):
    """可能的 game.cfg：国际服在安装目录\\Config，国服在 ...\\Game\\Config（客户端在旁边的 LeagueClient 目录）。"""
    found = []
    for d in dirs:
        if not d:
            continue
        for c in (os.path.join(d, 'Config'), os.path.join(d, 'Game', 'Config'),
                  os.path.join(os.path.dirname(d), 'Game', 'Config')):
            path = os.path.normpath(os.path.join(c, 'game.cfg'))
            if os.path.isfile(path) and path not in found:
                found.append(path)
    return found


_SECTION = re.compile(r'^\s*\[(.+?)\]\s*$')
_KEY = re.compile(r'^\s*EnableReplayApi\s*=\s*(\S*)', re.I)


def replay_api_enabled(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            lines = f.read().splitlines()
    except OSError:
        return False
    section = ''
    for line in lines:
        m = _SECTION.match(line)
        if m:
            section = m.group(1).strip().lower()
            continue
        k = _KEY.match(line)
        if k and section == 'general':
            return k.group(1) in ('1', 'true', 'True')
    return False


def enable_replay_api(path):
    """在 [General] 里设 EnableReplayApi=1（第一次改之前备份成 game.cfg.bph-bak）。返回是否有改动。"""
    if replay_api_enabled(path):
        return False
    with open(path, 'rb') as f:
        raw = f.read()
    text = raw.decode('utf-8', errors='replace')
    nl = '\r\n' if '\r\n' in text else '\n'
    lines = text.splitlines()
    out = []
    in_general = False
    done = False
    for line in lines:
        m = _SECTION.match(line)
        if m:
            if in_general and not done:
                out.append('EnableReplayApi=1')
                done = True
            in_general = m.group(1).strip().lower() == 'general'
            out.append(line)
            continue
        if in_general and _KEY.match(line):
            if not done:
                out.append('EnableReplayApi=1')
                done = True
            continue
        out.append(line)
    if not done:
        if in_general:
            out.append('EnableReplayApi=1')
        else:
            out += ['[General]', 'EnableReplayApi=1']
    backup = path + '.bph-bak'
    if not os.path.exists(backup):
        shutil.copyfile(path, backup)
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(nl.join(out) + nl)
    log.info('EnableReplayApi=1 written to %s', path)
    return True


# ───────────────────────── 回放控制接口 ─────────────────────────

def _ssl_ctx():
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # 只连本机游戏进程，证书是游戏自签名的
    return ctx


def playback_get():
    with urllib.request.urlopen(PLAYBACK_URL, timeout=3, context=_ssl_ctx()) as res:
        return json.loads(res.read())


def playback_post(body):
    req = urllib.request.Request(PLAYBACK_URL, data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=3, context=_ssl_ctx()) as res:
        return json.loads(res.read() or b'{}')


class Seeker:
    """等回放加载好后跳到指定时间。新的 start 会取消上一次。get / post / sleep 可替换（测试用）。"""

    def __init__(self, get=playback_get, post=playback_post, sleep=time.sleep, timeout=SEEK_TIMEOUT):
        self.get = get
        self.post = post
        self.sleep = sleep
        self.timeout = timeout
        self.lock = threading.Lock()
        self.gen = 0
        self.status = None

    def start(self, t, secs=None, background=True):
        with self.lock:
            self.gen += 1
            gen = self.gen
            self.status = {'status': 'waiting', 't': t, 'at': time.time()}
        if background:
            threading.Thread(target=self._run, args=(gen, t, secs), daemon=True).start()
        else:
            self._run(gen, t, secs)

    def _set(self, gen, **status):
        with self.lock:
            if gen == self.gen:
                self.status = {**status, 'at': time.time()}

    def _run(self, gen, t, secs):
        target = max(0, t - SEEK_BEFORE)
        for _ in range(int(self.timeout / 2) + 1):  # 每 2 秒看一次
            if gen != self.gen:
                return
            try:
                pb = self.get()
            except Exception:  # noqa: BLE001  游戏还没开 / 接口没开
                pb = None
            length = (pb or {}).get('length') or 0
            if length > 0 and (not secs or abs(length - secs) <= LENGTH_TOLERANCE):
                try:
                    self.post({'time': target, 'paused': False})
                    self._set(gen, status='done', t=t, time=target)
                    log.info('replay seeked to %s', target)
                except Exception as e:  # noqa: BLE001
                    self._set(gen, status='error', t=t, error=str(e))
                return
            self.sleep(2)
        self._set(gen, status='timeout', t=t)
