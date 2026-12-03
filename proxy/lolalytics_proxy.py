"""
BP 助手本地服务：LoLalytics 代理（跨分路对抗数据）+ 独立窗口。

LoLalytics 网页不带 CORS 头，客户端里的 Pengu 插件无法直接读取，所以由本程序在本机转发：
  GET http://127.0.0.1:47321/counters?champ=garen&lane=top&vslane=jungle&tier=emerald_plus
  → {"champ","lane","vslane","tier","patch","rows":[{"key","name","wr","expected","games"}]}
  其中 wr 是 champ 对该对手的胜率（0~1），expected = 1 − 对手平均胜率。

独立窗口（客户端内面板显示不了时使用）：
  POST /session   客户端插件每 2 秒上报选人会话（text/plain JSON：{session, pool, tier, scout, me, jobs}）
                  返回 {ok, jobs}：窗口排队给插件的任务（同步战绩 / 本服高分对比），插件取走后执行
  GET  /session   独立窗口读取最新会话、对手分析（scout）、当前账号（me）与任务进度（jobs）
  POST /jobs      独立窗口给插件排队任务（{type, ...}，同类型只留最新一个）
  GET/POST /store?key=K   插件存 / 窗口读的 JSON（战绩摘要、本服高分对局等，存 DATA_DIR/store）
  GET  /kr?champ=ID[&region=KR]   OP.GG 韩服本英雄绝活：排行榜 + 前几名最近的对局（见 opgg.py）
  GET  /mayhem/augments?champ=ID&slug=ezreal   海克斯大乱斗：该英雄各海克斯的国服胜率 / 腾讯分级（没有国服数据时用 OP.GG 评级），
                  见 cn_data.py、mayhem.py
  GET  /mayhem/heroes            海克斯大乱斗国服英雄胜率
  GET  /mayhem/build?champ=ID    海克斯大乱斗国服出装（三件套、成装、鞋子、出门装、加点、配合好的队友、命运之武器）
  海克斯大乱斗对局中（插件上报 game.mapId = 12）：后台循环截图识别海克斯三选一，在游戏上方显示推荐（见 mayhem.py），
                  识别结果放在 GET /session 的 ingame 里给窗口
  GET/POST /replay-api    回放控制接口是否打开 / 打开它（game.cfg 里 EnableReplayApi=1，见 replay.py）；
                  回放任务（{type: 'replay', gameId, t, secs, seek}）带 seek 时，本服务等回放加载好后跳到 t 秒前
  GET/POST /settings  独立窗口的英雄池与数据分段（存 DATA_DIR/settings.json）
  GET  /          独立窗口页面（app.html + app.js，计算逻辑复用插件 index.js）
  进入选人时自动用 Chrome 应用模式弹出窗口，每次选人只弹一次。

运行方式：
  pythonw lolalytics_proxy.py            守护模式：常驻后台（只监听本机端口），同一用户只运行一个
  python  lolalytics_proxy.py --serve    前台运行、不检查单实例（调试用）
  python  lolalytics_proxy.py --once garen top jungle   只抓一次并打印结果（调试用）

为减轻对方站点负担：结果在磁盘缓存 12 小时，请求串行且间隔至少 2 秒。
"""

import argparse
import ctypes
import hashlib
import html
import json
import logging
import logging.handlers
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cn_data
import mayhem
import opgg
import replay

VERSION = '2.4.1'
HOST = '127.0.0.1'
PORT = 47321
# 打包成 exe（bp_helper_exe.py）给朋友用时：数据放 %LOCALAPPDATA%\bp-helper，页面与插件用 exe 自带的
FROZEN = getattr(sys, 'frozen', False)
DATA_DIR = (os.path.join(os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), 'bp-helper')
            if FROZEN else r'D:\cache\bp-helper')
CACHE_DIR = os.path.join(DATA_DIR, 'lolalytics')
LOG_FILE = os.path.join(DATA_DIR, 'proxy.log')
SETTINGS_FILE = os.path.join(DATA_DIR, 'settings.json')
APP_PROFILE = os.path.join(DATA_DIR, 'app-profile')
STORE_DIR = os.path.join(DATA_DIR, 'store')
OPGG_CACHE_DIR = os.path.join(DATA_DIR, 'opgg')
MAYHEM_DIR = os.path.join(DATA_DIR, 'mayhem')
APP_DIR = getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(__file__)))
# 国服统计：打包时放进 exe（build_exe.py），运行时不联网下载；自己用 Python 跑时先执行
#   python proxy/cn_data.py fetch D:\cache\bp-helper\cn-data
CN_DATA_DIR = os.path.join(APP_DIR, 'cn-data') if FROZEN else os.path.join(DATA_DIR, 'cn-data')
PLUGIN_FILE = (os.path.join(APP_DIR, 'index.js') if FROZEN
               else r'D:\Programs\PenguLoader\plugins\bp-helper\index.js')
_LOCAL = os.environ.get('LOCALAPPDATA') or os.path.expanduser('~')
BROWSERS = [
    r'C:\Program Files\Google\Chrome\Application\chrome.exe',
    r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    os.path.join(_LOCAL, r'Google\Chrome\Application\chrome.exe'),  # Chrome 装在用户目录（不需要管理员的安装方式）
    r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    os.path.join(_LOCAL, r'Microsoft\Edge\Application\msedge.exe'),
]
PAGE_ALIVE_SECONDS = 6  # 窗口每秒轮询一次，超过这个时间没轮询就认为窗口已关闭
MAX_BODY = 8 * 1024 * 1024
CACHE_TTL = 12 * 3600
MIN_INTERVAL = 2.0

LANES = {'top', 'jungle', 'middle', 'bottom', 'support'}
TIERS = {'emerald_plus', 'diamond_plus', 'master_plus', 'platinum_plus', 'all'}
OPGG_REGIONS = {'KR', 'NA', 'EUW', 'EUNE', 'OCE', 'BR', 'LAN', 'LAS', 'JP', 'TR', 'RU', 'SG', 'TW', 'VN', 'ME'}
STORE_KEY = re.compile(r'[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}')
JOB_TYPES = {'history', 'bench', 'replay', 'itemset'}
USER_AGENT = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
              'Chrome/130.0 Safari/537.36 bp-helper/' + VERSION + ' (personal use)')

log = logging.getLogger('bp-helper-proxy')

CARD_RE = re.compile(r'href="/lol/[a-z]+/vs/([a-z]+)/build/(?:\?[^"]*)?"')
CARD_TEXT_RE = re.compile(
    r'\|([^|]+)\|([\d.]+)%\|VS\|Δ\|1\|\s*(-?[\d.]+)\|.*?Δ\|2\|\s*(-?[\d.]+)\|([\d.]+)%\|VS\|([\d,]+) Games')
PATCH_RE = re.compile(r'for Patch (\d+\.\d+)')


def parse_counters(page):
    """从 LoLalytics 克制页面解析对位卡片。"""
    rows = []
    seen = set()
    for m in CARD_RE.finditer(page):
        key = m.group(1)
        if key in seen:
            continue
        seg = re.sub(r'<!--[^>]*-->', '', page[m.start():m.start() + 2500])
        text = html.unescape(re.sub(r'\|+', '|', re.sub(r'<[^>]+>', '|', seg)))
        mm = CARD_TEXT_RE.search(text)
        if not mm:
            continue
        seen.add(key)
        rows.append({
            'key': key,
            'name': mm.group(1).strip(),
            'wr': float(mm.group(2)) / 100,
            'expected': float(mm.group(5)) / 100,
            'games': int(mm.group(6).replace(',', '')),
        })
    patch = PATCH_RE.search(page)
    return {'patch': patch.group(1) if patch else '', 'rows': rows}


class NoData(ValueError):
    """LoLalytics 上这个对局组合没有数据（该英雄很少走这条路，样本不够）。"""


class Fetcher:
    """串行、限速、带磁盘缓存的 LoLalytics 抓取器。"""

    def __init__(self, cache_dir=CACHE_DIR):
        self.cache_dir = cache_dir
        self.lock = threading.Lock()
        self.last = 0.0
        os.makedirs(cache_dir, exist_ok=True)

    def _cache_path(self, champ, lane, vslane, tier):
        name = hashlib.sha1(f'{champ}|{lane}|{vslane}|{tier}'.encode()).hexdigest()[:16]
        return os.path.join(self.cache_dir, f'{champ}-{lane}-{vslane}-{tier}-{name}.json')

    def get(self, champ, lane, vslane, tier):
        path = self._cache_path(champ, lane, vslane, tier)
        try:
            if time.time() - os.path.getmtime(path) < CACHE_TTL:
                with open(path, encoding='utf-8') as f:
                    return json.load(f)
        except OSError:
            pass
        with self.lock:
            wait = self.last + MIN_INTERVAL - time.time()
            if wait > 0:
                time.sleep(wait)
            url = 'https://lolalytics.com/lol/{}/counters/?{}'.format(
                champ, urllib.parse.urlencode({'lane': lane, 'vslane': vslane, 'tier': tier}))
            req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Accept-Language': 'en'})
            try:
                with urllib.request.urlopen(req, timeout=30) as res:
                    page = res.read().decode('utf-8', errors='replace')
            finally:
                self.last = time.time()
        data = parse_counters(page)
        if not data['rows']:
            raise NoData('页面里没有解析到对位数据（LoLalytics 可能改版，或该对局样本不足）')
        data.update({'champ': champ, 'lane': lane, 'vslane': vslane, 'tier': tier})
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
        log.info('fetched %s %s vs %s (%s): %d rows', champ, lane, vslane, tier, len(data['rows']))
        return data


class AppState:
    """插件上报的最新选人会话，以及独立窗口的开关状态。"""

    def __init__(self, port, settings_file=SETTINGS_FILE, opener=None, seeker=None, cfg_finder=None, watcher=None):
        self.port = port
        self.settings_file = settings_file
        self.opener = opener or open_window
        self.lock = threading.Lock()
        self.session = None
        self.scout = None
        self.aram = None  # 大乱斗：队友 / 对手实力（插件分析）
        self.game = None  # 正在进行的对局 {gameId, mapId, queueId, mode, championId, alias}
        self.watcher = watcher  # 大乱斗局内海克斯识别（mayhem.Watcher）
        self.plugin_at = 0.0
        self.page_at = 0.0
        self.opened_this_select = False
        self.me = None
        self.job_status = {}
        self.pending_jobs = {}
        self.reported_game = 0  # 已经为哪一局弹过赛后报告
        self.install_dir = ''
        self.seeker = seeker or replay.Seeker()
        self.cfg_finder = cfg_finder or (lambda: replay.find_game_cfgs([self.install_dir, *replay.running_client_dirs()]))

    def replay_api(self, enable=False):
        """回放控制接口的状态；enable=True 时在找到的 game.cfg 里打开它。"""
        cfgs = self.cfg_finder()
        error = ''
        if enable:
            for c in cfgs:
                try:
                    replay.enable_replay_api(c)
                except OSError as e:
                    error = f'改不了 {c}：{e}'
                    log.warning('enable replay api failed: %s', e)
        return {'found': cfgs, 'enabled': bool(cfgs) and all(replay.replay_api_enabled(c) for c in cfgs), 'error': error}

    def add_job(self, job):
        with self.lock:
            self.pending_jobs[job['type']] = job
            self.job_status[job['type']] = {'status': 'queued', **({'gameId': job['gameId']} if 'gameId' in job else {})}
        if job['type'] == 'replay' and job.get('seek'):
            secs = job.get('secs')
            self.seeker.start(float(job.get('t') or 0), float(secs) if isinstance(secs, (int, float)) else None)

    def take_jobs(self):
        with self.lock:
            jobs = list(self.pending_jobs.values())
            self.pending_jobs.clear()
            return jobs

    def report(self, payload):
        """插件上报：更新会话；新一轮选人开始、或刚打完一局有了赛后报告时（窗口没开着）弹出窗口。"""
        session = payload.get('session')
        with self.lock:
            now = time.time()
            self.plugin_at = now
            was_in_select = self.session is not None
            self.session = session
            self.scout = payload.get('scout')
            self.aram = payload.get('aram') if isinstance(payload.get('aram'), dict) else None
            self.game = payload.get('game') if isinstance(payload.get('game'), dict) else None
            if isinstance(payload.get('me'), dict):
                self.me = payload['me']
            if isinstance(payload.get('installDir'), str):
                self.install_dir = payload['installDir']
            if isinstance(payload.get('jobs'), dict):
                # 插件只报它取走过的任务；窗口刚排队、插件还没取走的保持 queued
                for k, v in payload['jobs'].items():
                    if k not in self.pending_jobs:
                        self.job_status[k] = v
            should_open = False
            if session is None:
                self.opened_this_select = False
            elif not self.opened_this_select:
                self.opened_this_select = True
                should_open = now - self.page_at > PAGE_ALIVE_SECONDS
            hist = self.job_status.get('history') or {}
            new_game = hist.get('newGame') if hist.get('status') == 'done' else 0
            # 只认刚完成的（5 分钟内），避免服务重启后把很久以前的报告再弹一次
            fresh = abs(now * 1000 - (hist.get('at') or 0)) < 300 * 1000
            if new_game and new_game != self.reported_game and fresh and session is None:
                self.reported_game = new_game
                should_open = should_open or now - self.page_at > PAGE_ALIVE_SECONDS
        if session is not None and not was_in_select:
            log.info('champ select started (plugin v%s)', payload.get('version', '?'))
        elif session is None and was_in_select:
            log.info('champ select ended')
        if self.watcher is not None:
            self.watcher.update(self.game)
        if not os.path.exists(self.settings_file) and isinstance(payload.get('pool'), dict):
            self.save_settings({'pool': payload['pool'], 'tier': payload.get('tier') or 'emerald_plus'})
            log.info('settings seeded from plugin')
        if should_open:
            self.opener(self.port)

    def snapshot(self):
        with self.lock:
            now = time.time()
            self.page_at = now
            return {
                'session': self.session,
                'scout': self.scout,
                'aram': self.aram,
                'game': self.game,
                'ingame': self.watcher.status if self.watcher is not None else None,
                'pluginAgo': round(now - self.plugin_at, 1) if self.plugin_at else None,
                'me': self.me,
                'jobs': dict(self.job_status),
                'replaySeek': self.seeker.status,
            }

    def load_settings(self):
        try:
            with open(self.settings_file, encoding='utf-8') as f:
                return json.load(f)
        except (OSError, ValueError):
            return {'pool': None, 'tier': 'emerald_plus'}

    def save_settings(self, data):
        write_json(self.settings_file, data)


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def open_window(port):
    """用 Chrome / Edge 的应用模式打开独立窗口（独立配置目录，会记住窗口位置）。
    都没有就用系统默认浏览器打开；还是打不开返回 False。"""
    exe = next((b for b in BROWSERS if os.path.exists(b)), None)
    if not exe:
        try:
            os.startfile(f'http://{HOST}:{port}/')
        except OSError as e:
            log.warning('no Chrome/Edge found and default browser failed: %s', e)
            return False
        log.info('no Chrome/Edge found, opened in default browser')
        return True
    os.makedirs(APP_PROFILE, exist_ok=True)
    subprocess.Popen([exe, f'--app=http://{HOST}:{port}/', f'--user-data-dir={APP_PROFILE}',
                      '--window-size=540,940', '--no-first-run', '--no-default-browser-check'])
    log.info('window opened with %s', os.path.basename(exe))
    return True


STATIC = {
    '/': ('app.html', 'text/html; charset=utf-8'),
    '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
    '/aram.js': ('aram.js', 'text/javascript; charset=utf-8'),
}


def make_handler(fetcher, state=None, plugin_file=PLUGIN_FILE, opgg_client=None, store_dir=STORE_DIR, augment_source=None):
    class Handler(BaseHTTPRequestHandler):
        def _send(self, code, obj):
            body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_file(self, path, ctype):
            try:
                with open(path, 'rb') as f:
                    body = f.read()
            except OSError:
                return self._send(404, {'error': 'file not found'})
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self):
            n = int(self.headers.get('Content-Length') or 0)
            if n <= 0 or n > MAX_BODY:
                raise ValueError('bad body size')
            return json.loads(self.rfile.read(n).decode('utf-8'))

        def do_POST(self):  # noqa: N802
            url = urllib.parse.urlparse(self.path)
            if state is None or url.path not in ('/session', '/settings', '/jobs', '/store', '/replay-api'):
                return self._send(404, {'error': 'not found'})
            try:
                data = self._read_json()
            except (ValueError, UnicodeDecodeError):
                return self._send(400, {'error': 'bad json'})
            if not isinstance(data, dict):
                return self._send(400, {'error': 'bad json'})
            if url.path == '/session':
                state.report(data)
                return self._send(200, {'ok': True, 'jobs': state.take_jobs()})
            if url.path == '/replay-api':
                return self._send(200, state.replay_api(enable=bool(data.get('enable'))))
            if url.path == '/jobs':
                if data.get('type') not in JOB_TYPES:
                    return self._send(400, {'error': 'bad job'})
                state.add_job(data)
            elif url.path == '/store':
                key = store_key(url)
                if not key:
                    return self._send(400, {'error': 'bad key'})
                write_json(os.path.join(store_dir, f'{key}.json'), data)
            else:
                state.save_settings({'pool': data.get('pool'), 'tier': data.get('tier') or 'emerald_plus'})
            return self._send(200, {'ok': True})

        def do_OPTIONS(self):  # noqa: N802
            self.send_response(204)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.end_headers()

        def do_GET(self):  # noqa: N802
            url = urllib.parse.urlparse(self.path)
            if url.path == '/health':
                return self._send(200, {'ok': True, 'version': VERSION})
            if state is not None:
                if url.path == '/session':
                    return self._send(200, state.snapshot())
                if url.path == '/settings':
                    return self._send(200, state.load_settings())
                if url.path == '/replay-api':
                    return self._send(200, state.replay_api())
                if url.path == '/store':
                    key = store_key(url)
                    if not key:
                        return self._send(400, {'error': 'bad key'})
                    try:
                        with open(os.path.join(store_dir, f'{key}.json'), encoding='utf-8') as f:
                            return self._send(200, json.load(f))
                    except (OSError, ValueError):
                        return self._send(200, None)
                if url.path == '/plugin.js':
                    return self._send_file(plugin_file, 'text/javascript; charset=utf-8')
                if url.path in STATIC:
                    name, ctype = STATIC[url.path]
                    return self._send_file(os.path.join(APP_DIR, name), ctype)
            if url.path == '/kr':
                return self._kr(url)
            if url.path == '/mayhem/augments':
                return self._augments(url)
            if url.path in ('/mayhem/heroes', '/mayhem/build'):
                return self._mayhem(url)
            if url.path != '/counters':
                return self._send(404, {'error': 'not found'})
            q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
            champ, lane, vslane = q.get('champ', ''), q.get('lane', ''), q.get('vslane', '')
            tier = q.get('tier', 'emerald_plus')
            if not re.fullmatch(r'[a-z]{2,20}', champ) or lane not in LANES or vslane not in LANES or tier not in TIERS:
                return self._send(400, {'error': 'bad params'})
            try:
                return self._send(200, fetcher.get(champ, lane, vslane, tier))
            except NoData:
                # 不算出错：窗口按"这条路太少见、没有数据"处理
                return self._send(404, {'error': 'no data'})
            except urllib.error.HTTPError as e:
                log.warning('upstream %s for %s', e.code, self.path)
                return self._send(502, {'error': f'LoLalytics 返回 HTTP {e.code}'})
            except Exception as e:  # noqa: BLE001
                log.warning('failed %s: %s', self.path, e)
                return self._send(502, {'error': str(e)})

        def _kr(self, url):
            q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
            champ, region = q.get('champ', ''), q.get('region', 'KR').upper()
            if opgg_client is None or not re.fullmatch(r'\d{1,4}', champ) or region not in OPGG_REGIONS:
                return self._send(400, {'error': 'bad params'})
            try:
                return self._send(200, opgg_client.benchmark(int(champ), region))
            except Exception as e:  # noqa: BLE001
                log.warning('opgg failed %s: %s', self.path, e)
                return self._send(502, {'error': str(e)})

        def _augments(self, url):
            q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
            champ, slug = q.get('champ', ''), q.get('slug', '')
            if augment_source is None or not re.fullmatch(r'\d{1,4}', champ) or not re.fullmatch(r'[a-z]{2,24}', slug):
                return self._send(400, {'error': 'bad params'})
            try:
                return self._send(200, augment_source.get(int(champ), slug))
            except (mayhem.NoAugments, LookupError) as e:
                return self._send(404, {'error': str(e)})
            except urllib.error.HTTPError as e:
                log.warning('op.gg augments %s for %s', e.code, slug)
                return self._send(502, {'error': f'OP.GG 返回 HTTP {e.code}'})
            except Exception as e:  # noqa: BLE001
                log.warning('augments failed %s: %s', self.path, e)
                return self._send(502, {'error': str(e)})

        def _mayhem(self, url):
            q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
            if not hasattr(augment_source, 'heroes'):
                return self._send(404, {'error': '没有国服数据'})
            try:
                if url.path == '/mayhem/heroes':
                    return self._send(200, augment_source.heroes())
                if not re.fullmatch(r'\d{1,4}', q.get('champ', '')):
                    return self._send(400, {'error': 'bad params'})
                return self._send(200, augment_source.build(int(q['champ'])))
            except LookupError as e:
                return self._send(404, {'error': str(e)})
            except Exception as e:  # noqa: BLE001
                log.warning('mayhem %s failed: %s', self.path, e)
                return self._send(502, {'error': str(e)})

        def log_message(self, fmt, *args):
            log.debug(fmt, *args)

    return Handler


def store_key(url):
    key = urllib.parse.parse_qs(url.query).get('key', [''])[0]
    return key if STORE_KEY.fullmatch(key) else ''


def single_instance():
    """同一用户只允许一个守护进程，返回 False 表示已有实例在运行。"""
    if os.name != 'nt':
        return True
    ctypes.windll.kernel32.CreateMutexW(None, False, 'Local\\BPHelperLolalyticsProxy')
    return ctypes.windll.kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS


class Server:
    def __init__(self, fetcher, port, state=None, plugin_file=PLUGIN_FILE, opgg_client=None, store_dir=STORE_DIR,
                 augment_source=None):
        self.fetcher = fetcher
        self.port = port
        self.state = state
        self.plugin_file = plugin_file
        self.opgg_client = opgg_client
        self.store_dir = store_dir
        self.augment_source = augment_source
        self.httpd = None

    def start(self):
        if self.httpd:
            return
        handler = make_handler(self.fetcher, self.state, self.plugin_file, self.opgg_client, self.store_dir,
                               self.augment_source)
        self.httpd = ThreadingHTTPServer((HOST, self.port), handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        log.info('serving on %s:%d', HOST, self.port)

    def stop(self):
        if not self.httpd:
            return
        self.httpd.shutdown()
        self.httpd.server_close()
        self.httpd = None
        log.info('stopped')


def make_watcher(augments):
    """大乱斗局内识别：Windows 才有（截图和 OCR 都用系统自带的）。"""
    if os.name != 'nt':
        return None
    import ocr
    import overlay
    ocr.make_dpi_aware()
    return mayhem.Watcher(augments, ocr.Capture(os.path.join(MAYHEM_DIR, 'shot.bmp')), ocr.WinOcr(), overlay.Overlay(),
                          level=ocr.live_level, calib_file=os.path.join(MAYHEM_DIR, 'calibration.json'))


def setup_logging(to_stderr):
    os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(LOG_FILE, maxBytes=256 * 1024, backupCount=1, encoding='utf-8')
    handler.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
    log.addHandler(handler)
    if to_stderr and sys.stderr:
        log.addHandler(logging.StreamHandler())
    log.setLevel(logging.INFO)


def main():
    ap = argparse.ArgumentParser(description='BP 助手 LoLalytics 本地代理')
    ap.add_argument('--serve', action='store_true', help='前台运行、不检查单实例（调试用）')
    ap.add_argument('--once', nargs=3, metavar=('CHAMP', 'LANE', 'VSLANE'), help='抓取一次并打印')
    ap.add_argument('--port', type=int, default=PORT)
    ap.add_argument('--cache-dir', default=CACHE_DIR)
    ap.add_argument('--plugin', default=PLUGIN_FILE, help='插件 index.js 路径（独立窗口复用它的计算逻辑）')
    ap.add_argument('--settings', default=SETTINGS_FILE)
    ap.add_argument('--store', default=STORE_DIR, help='战绩摘要等数据的存放目录')
    ap.add_argument('--no-window', action='store_true', help='进入选人时不自动弹窗（调试用）')
    ap.add_argument('--no-ingame', action='store_true', help='大乱斗对局里不截图识别海克斯（调试用）')
    args = ap.parse_args()
    setup_logging(to_stderr=bool(args.serve or args.once))
    fetcher = Fetcher(args.cache_dir)

    if args.once:
        data = fetcher.get(*args.once, 'emerald_plus')
        sys.stdout.reconfigure(encoding='utf-8')
        print(json.dumps(data, ensure_ascii=False, indent=1))
        return

    opener = (lambda port: log.info('window open suppressed (--no-window)')) if args.no_window else None
    augments = cn_data.MayhemData(cn_data.AramhexData(CN_DATA_DIR),
                                  cn_data.TencentData(os.path.join(MAYHEM_DIR, 'tencent')),
                                  mayhem.AugmentSource(MAYHEM_DIR))
    augments.warm()
    watcher = None if args.no_ingame else make_watcher(augments)
    state = AppState(args.port, args.settings, opener, watcher=watcher)
    server = Server(fetcher, args.port, state, args.plugin, opgg.OpggClient(OPGG_CACHE_DIR), args.store, augments)
    if not args.serve and not single_instance():
        log.info('another instance is running, exit')
        return
    log.info('started (v%s)', VERSION)
    server.start()
    while True:
        time.sleep(3600)


if __name__ == '__main__':
    main()
