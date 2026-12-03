"""
海克斯大乱斗：OP.GG 海克斯数据 + 局内海克斯识别。

海克斯数据：OP.GG 网页 https://op.gg/zh-cn/lol/modes/aram-mayhem/{英雄}/augments（官方接口没有完整列表：
MCP 的 lol_list_aram_augments 只给 tier ≥ 3 的，恰好漏掉最强的那些）。页面是 Next.js 服务端渲染，数据在
self.__next_f.push([1, "..."]) 里，取其中 "data":[{"id":…,"performance":…}] 那个数组。字段：
  tier         OP.GG 评级，0 最强（T0）… 4；5 表示样本太少没评级
  performance  综合表现分（越高越好，样本少时会出现 0 / 170 这种占位值）
  popular      选取率（%，同一英雄所有海克斯加起来 100）
  rarity       1 银色 / 4 金色 / 8 棱彩
  tooltip      带 <crit> <scaleAP> 等标签的中文说明（窗口按标签调整出装）

局内识别（Watcher）：插件报告"正在嚎哭深渊对局"后，每隔 1.5 秒截一次游戏窗口中间区域 → Windows OCR →
和该英雄的海克斯名字做模糊匹配；同一行认出 ≥2 个海克斯就认为正在三选一，按评级排序，在游戏上方
显示置顶提示（overlay.py），同时把结果给独立窗口。只读屏幕像素，不读写游戏内存。
"""

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request

log = logging.getLogger('bp-helper-proxy')

AUG_URL = 'https://op.gg/zh-cn/lol/modes/aram-mayhem/{slug}/augments'
CACHE_TTL = 12 * 3600
MIN_INTERVAL = 2.0
USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
NO_TIER = 5
LOW_POPULAR = 0.05  # 选取率低于这个（%）的海克斯样本太少，评分不可信
RARITY = {1: '银', 4: '金', 8: '棱彩'}

_PUSH = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')
_DATA = re.compile(r'"data":\[\{"id":')


class CaptureError(Exception):
    """截不到游戏画面（游戏窗口没找到 / 最小化 / 独占全屏截出来是黑的）。"""


class NoAugments(ValueError):
    """页面里没有海克斯数据（OP.GG 改版，或这个英雄没有大乱斗数据）。"""


def rsc_text(page):
    """把 Next.js 页面里分段推送的 RSC 数据拼成一整段文本。"""
    out = []
    for m in _PUSH.finditer(page):
        try:
            out.append(json.loads(m.group(1)))
        except ValueError:
            continue
    return ''.join(out)


def parse_augments(page):
    """OP.GG 海克斯页面 → [{id, name, key, tier, perf, pop, rarity, icon, tip}]（按评级、表现排好序）。"""
    text = rsc_text(page)
    dec = json.JSONDecoder()
    for m in _DATA.finditer(text):
        try:
            arr, _ = dec.raw_decode(text, m.start() + 7)
        except ValueError:
            continue
        if not (arr and isinstance(arr[0], dict) and 'performance' in arr[0] and 'popular' in arr[0]):
            continue
        out = []
        seen = set()
        for a in arr:
            if not isinstance(a, dict) or not a.get('name') or a.get('id') in seen:
                continue
            seen.add(a.get('id'))
            out.append({
                'id': a.get('id'), 'name': a['name'], 'key': a.get('key') or '',
                'tier': a.get('tier') if isinstance(a.get('tier'), int) else NO_TIER,
                'perf': a.get('performance') or 0, 'pop': a.get('popular') or 0,
                'rarity': a.get('rarity') or 0, 'icon': a.get('smallIcon') or a.get('largeIcon') or '',
                'tip': a.get('tooltip') or a.get('desc') or '',
            })
        if out:
            return sorted(out, key=rank_key)
    raise NoAugments('页面里没有找到海克斯数据（OP.GG 可能改版了）')


def reliable(a):
    return a['tier'] < NO_TIER and a['pop'] >= LOW_POPULAR


def rank_key(a):
    """评级高的在前；同评级按表现分；样本太少的排最后。"""
    return (0 if reliable(a) else 1, a['tier'], -a['perf'])


class AugmentSource:
    """串行、限速、带磁盘缓存的 OP.GG 海克斯数据。fetch 可替换（测试用）。"""

    def __init__(self, cache_dir, fetch=None):
        self.cache_dir = cache_dir
        self.fetch = fetch or _http_get
        self.lock = threading.Lock()
        self.last = 0.0
        os.makedirs(cache_dir, exist_ok=True)

    def get(self, champ, slug):
        if not re.fullmatch(r'[a-z]{2,24}', slug or ''):
            raise ValueError(f'英雄 key 不对：{slug!r}')
        path = os.path.join(self.cache_dir, f'augments-{int(champ)}-{slug}.json')
        try:
            if time.time() - os.path.getmtime(path) < CACHE_TTL:
                with open(path, encoding='utf-8') as f:
                    return json.load(f)
        except (OSError, ValueError):
            pass
        with self.lock:
            wait = self.last + MIN_INTERVAL - time.time()
            if wait > 0:
                time.sleep(wait)
            try:
                page = self.fetch(AUG_URL.format(slug=slug))
            finally:
                self.last = time.time()
        data = {'champ': int(champ), 'slug': slug, 'at': int(time.time()), 'augments': parse_augments(page)}
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
        log.info('mayhem augments %s: %d', slug, len(data['augments']))
        return data


def _http_get(url):
    req = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Accept-Language': 'zh-CN,zh;q=0.9'})
    with urllib.request.urlopen(req, timeout=30) as res:
        return res.read().decode('utf-8', errors='replace')


# ───────────────────────── 两种数据格式 → 统一格式 ─────────────────────────

RARITY_KEY = {1: 'silver', 4: 'gold', 8: 'prismatic'}


def as_merged(a):
    """OP.GG 原始格式（tier / perf / pop）→ cn_data.merge_augments 的格式；已经是的原样返回。"""
    if 'score' in a:
        return a
    return {
        'id': a['id'], 'name': a['name'], 'names': [a['name']], 'rarity': RARITY_KEY.get(a.get('rarity'), ''),
        'tip': a.get('tip', ''), 'icon': a.get('icon', ''), 'games': 0, 'wins': 0, 'wr': None, 'score': None,
        'delta': None, 'low': not reliable(a), 'tier': None, 'op': a['tier'], 'perf': a['perf'], 'pop': a['pop'],
    }


def offer_key(a):
    """三选一排名：有国服统计且样本够的按收缩胜率；其次按 OP.GG 评级；都没有的最后。"""
    if a.get('score') is not None and not a.get('low'):
        return (0, -a['score'], 0)
    if a.get('op') is not None and a['op'] < NO_TIER:
        return (1, a['op'], -(a.get('perf') or 0))
    return (2, -(a.get('games') or 0), 0)


# ───────────────────────── OCR 结果 → 三选一 ─────────────────────────

_PUNCT = re.compile(r'[\s!！?？:：·・,，.。、\'"“”‘’\-—_()（）【】\[\]<>《》~～]+')


def norm(s):
    return _PUNCT.sub('', str(s or '')).lower()


def similarity(a, b):
    """1 − 编辑距离 / 较长的长度：OCR 认错一个字、漏一个字、多一个字都只算一次编辑。"""
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return 1 - prev[-1] / max(len(a), len(b), 1)


MATCH_MIN = 0.66  # 三个字的名字错一个字刚好过线


def _norms(a):
    if '_ns' not in a:
        a['_ns'] = [n for n in dict.fromkeys(norm(x) for x in (a.get('names') or [a['name']])) if n]
    return a['_ns']


def match_name(text, augments):
    """一行 OCR 文字 → (最像的海克斯, 相似度)；不像任何海克斯、或同样像两个时返回 (None, 0)。
    每个海克斯可能有几种写法（国服 / OP.GG 译名），哪种最像算哪种。
    两个字的名字（如"大力"）只认完全一致，避免把普通文字误认成海克斯。"""
    t = norm(text)
    if len(t) < 2:
        return None, 0.0
    chars = set(t)
    score, tied = 0.0, {}
    for a in augments:
        best = 0.0
        for n in _norms(a):
            if n == t:
                return a, 1.0
            if len(n) < 3 or len(set(n) & chars) * 2 < len(n):
                continue
            s = similarity(n, t)
            if n in t and len(t) <= len(n) + 4:
                s = max(s, 0.9)  # 名字后面多认出了几个字（如稀有度）
            best = max(best, s)
        if best > score + 1e-9:
            score, tied = best, {a['id']: a}
        elif best > 0 and abs(best - score) <= 1e-9:
            tied[a['id']] = a
    if score < MATCH_MIN or not tied:
        return None, 0.0
    if len(tied) > 1:
        # 一样像时：OCR 常把名字最后一个生僻字漏掉（"珠光手镯"认成"珠光手"），认出的是谁的开头就算谁
        starts = [a for a in tied.values() if any(n.startswith(t) for n in _norms(a))]
        if len(starts) != 1:
            return None, 0.0
        return starts[0], score
    return next(iter(tied.values())), score


MAX_CARDS = 4  # 有的地图 / 活动一次给四张


def find_offers(lines, augments, frame_h):
    """OCR 的文字行里找"同一行排开的 2~4 个海克斯名字"（三选一 / 四选一界面）。返回按 x 排序的
    [{aug, x, y, w, h, score}]，找不到返回 []。"""
    hits = []
    for ln in lines:
        a, s = match_name(ln.get('text', ''), augments)
        if a is not None:
            hits.append({'aug': a, 'x': ln['x'], 'y': ln['y'], 'w': ln['w'], 'h': ln['h'], 'score': s})
    tol = max(8, frame_h * 0.04)
    best = []
    for h in hits:
        row = [o for o in hits if abs(o['y'] - h['y']) <= tol]
        # 同一个海克斯只留最像的那次
        uniq = {}
        for o in sorted(row, key=lambda o: -o['score']):
            uniq.setdefault(o['aug']['id'], o)
        row = sorted(uniq.values(), key=lambda o: o['x'])
        if len(row) > len(best) or (len(row) == len(best) and sum(o['score'] for o in row) > sum(o['score'] for o in best)):
            best = row
    return best[:MAX_CARDS] if len(best) >= 2 else []


def rank_offers(offers):
    """给三选一排名（同一次给的卡稀有度相同，直接比）。返回和屏幕顺序一致的
    [{id, name, rarity, icon, rank, best, low, wr, delta, games, tier, op}]。"""
    augs = [as_merged(o['aug']) for o in offers]
    order = sorted(range(len(augs)), key=lambda i: offer_key(augs[i]))
    out = []
    for i, a in enumerate(augs):
        usable = offer_key(a)[0] < 2
        out.append({
            'id': a['id'], 'name': a['name'], 'rarity': a.get('rarity', ''), 'icon': a.get('icon', ''),
            'rank': order.index(i) + 1, 'best': order[0] == i and usable, 'low': a.get('low', True),
            'wr': a.get('score'), 'delta': a.get('delta'), 'games': a.get('games', 0), 'tier': a.get('tier'), 'op': a.get('op'),
        })
    return out


def label_text(o):
    """置顶提示里每张卡上方的文字（不含海克斯名字，免得被下一次截图认出来）。
    有国服胜率时写胜率（向英雄平均收缩过的），没有时写 OP.GG 评级。"""
    if o.get('wr') is not None:
        val = f"{o['wr'] * 100:.1f}%" + (' 样本少' if o['low'] else '')
    elif o.get('op') is not None and o['op'] < NO_TIER:
        val = f"T{o['op']}"
    else:
        val = '数据少'
    return f"★ 推荐 · {val}" if o['best'] else f"第{o['rank']} · {val}"


# ───────────────────────── 局内识别线程 ─────────────────────────

PICK_LEVELS = (3, 7, 11, 15)  # 海克斯大乱斗在这几级给海克斯
FAST, SLOW = 1.0, 4.0  # 可能在三选一时每秒看一次，其余时间 4 秒看一次（兜底：活动规则可能在别的时候给）
LEVEL_WINDOW = 90  # 升到给海克斯的等级后多久内按快的看
HOLD = 6  # 三选一消失后继续快看几秒（重随、下一组）
BAND_MISSES = 3  # 标题条连续几次没认出就整块重新定位
BAND_FULL_EVERY = 8  # 快看时每隔几次标题条也整块扫一次（防止标题条位置不对一直认不出）


def band_region(found, shot):
    """认出卡片后，标题所在的一条横带（占游戏画面的比例，左右取满截图宽度）。"""
    s = shot['scale'] or 1
    gx, gy, gw, gh = shot['win']
    h = max(o['h'] for o in found) / s
    top = shot['top'] + min(o['y'] for o in found) / s - 1.2 * h
    bottom = shot['top'] + max(o['y'] + o['h'] for o in found) / s + 1.5 * h
    x1, _, x2, _ = shot['crop']
    return (x1, max(0.0, (top - gy) / gh), x2, min(1.0, (bottom - gy) / gh))


class Watcher:
    """插件每 2 秒报告一次对局；在嚎哭深渊（大乱斗）对局里循环截图识别三选一。

    capture(region) → {'path', 'scale', 'left', 'top', 'w', 'h', 'win', 'crop', 'fp'}：region 为 None 时截默认区域，
      否则截游戏画面里这个比例区域；fp 是画面的粗略指纹（没变就不用再认字）；截不到抛 CaptureError。
    ocr(path) → [{'text', 'x', 'y', 'w', 'h'}]；overlay 有 arm() / show(labels) / hide() / off()；level() → 当前等级或 None
    （Live Client Data API）。都可替换（测试用）。calib_file：记住各窗口大小下标题条的位置。
    """

    def __init__(self, source, capture, ocr, overlay=None, interval=1.5, miss_to_hide=2, level=None,
                 calib_file=None, fast=FAST, slow=SLOW):
        self.source = source
        self.capture = capture
        self.ocr = ocr
        self.overlay = overlay
        self.interval = interval  # 拿不到等级时的间隔
        self.fast, self.slow = fast, slow
        self.miss_to_hide = miss_to_hide
        self.level = level
        self.calib_file = calib_file
        self.calib = self._load_calib()
        self.lock = threading.Lock()
        self.game = None
        self.thread = None
        self.wake = threading.Event()
        self._status = {'state': 'off'}
        self._reset_scan()

    def _reset_scan(self):
        self._lvl, self._lvl_at, self._seen_at = None, -1e9, -1e9
        self._band_miss, self._band_count = 0, 0
        self._last = None  # (指纹, 认出的卡) —— 画面没变就复用
        self.stats = {'ocr': 0, 'skipped': 0, 'full': 0, 'band': 0}

    def _load_calib(self):
        try:
            with open(self.calib_file, encoding='utf-8') as f:
                d = json.load(f)
            return {k: tuple(v) for k, v in d.items() if isinstance(v, list) and len(v) == 4}
        except (OSError, ValueError, TypeError):
            return {}

    def _save_calib(self):
        if not self.calib_file:
            return
        try:
            os.makedirs(os.path.dirname(self.calib_file), exist_ok=True)
            with open(self.calib_file, 'w', encoding='utf-8') as f:
                json.dump({k: list(v) for k, v in self.calib.items()}, f)
        except OSError as e:
            log.warning('save calibration failed: %s', e)

    @property
    def status(self):
        with self.lock:
            return json.loads(json.dumps(self._status))

    def _set(self, **kw):
        with self.lock:
            self._status = {**self._status, **kw, 'at': int(time.time() * 1000)}

    def update(self, game):
        """game：{gameId, mapId, championId, alias, phase} 或 None。"""
        active = bool(game and game.get('mapId') == 12 and game.get('championId') and game.get('alias'))
        with self.lock:
            same = active and self.game and self.game.get('gameId') == game.get('gameId') \
                and self.game.get('championId') == game.get('championId')
            if active and not same:
                self.game = dict(game)
                self._status = {'state': 'starting', 'gameId': game.get('gameId'), 'champ': game.get('championId'),
                                'offers': [], 'history': [], 'at': int(time.time() * 1000)}
                start = self.thread is None or not self.thread.is_alive()
            elif not active and self.game:
                self.game = None
                self._status = {'state': 'off'}
                start = False
            else:
                return
        self.wake.set()
        if start:
            self.thread = threading.Thread(target=self._run, daemon=True, name='mayhem-watcher')
            self.thread.start()

    def _run(self):
        _lower_thread_priority()
        self._overlay('arm')  # 对局一开始就把提示窗口挂到最上层，出卡时直接画，不用切出去再切回来
        augments, misses, shown = None, 0, False
        loaded_for = None
        while True:
            with self.lock:
                game = self.game
            if game is None:
                break
            key = (game.get('gameId'), game.get('championId'))
            if loaded_for != key:
                try:
                    data = self.source.get(game['championId'], game['alias'])
                    augments = [as_merged(a) for a in data['augments']]
                    loaded_for = key
                    self._reset_scan()
                    self._set(state='watching', error='', source=data.get('source', 'opgg'))
                except Exception as e:  # noqa: BLE001
                    self._set(state='error', error=f'拿不到这个英雄的海克斯数据：{e}')
                    self._sleep(15)
                    continue
            try:
                offers = self.scan(augments)
            except CaptureError as e:
                offers = None
                self._set(state='blind', error=str(e))
            except Exception as e:  # noqa: BLE001
                offers = None
                log.warning('mayhem scan failed: %s', e)
                self._set(state='error', error=f'识别出错：{e}')
            if offers:
                misses = 0
                shown = True
            elif shown:
                misses += 1
                if misses >= self.miss_to_hide:
                    shown = False
                    self._hide()
                    self._set(offers=[])
            self._sleep(self.next_interval(shown))
        self._overlay('off')

    def next_interval(self, shown=False, now=None):
        """下一次看屏幕的间隔：三选一在 / 刚消失 / 刚升到给海克斯的等级时快看，其余慢看；拿不到等级时用默认间隔。"""
        now = time.time() if now is None else now
        if shown or now - self._seen_at < HOLD:
            return self.fast
        try:
            lvl = self.level() if self.level else None
        except Exception:  # noqa: BLE001
            lvl = None
        if lvl is None:
            return self.interval
        if lvl != self._lvl:
            if lvl in PICK_LEVELS or (self._lvl is not None and any(self._lvl < p <= lvl for p in PICK_LEVELS)):
                self._lvl_at = now
            self._lvl = lvl
        return self.fast if now - self._lvl_at < LEVEL_WINDOW else self.slow

    def _sleep(self, secs):
        self.wake.wait(secs)
        self.wake.clear()

    def _hide(self):
        self._overlay('hide')

    def _overlay(self, cmd):
        """cmd：arm（对局开始）/ hide（卡消失）/ off（对局结束）。"""
        if self.overlay:
            try:
                getattr(self.overlay, cmd)()
            except Exception:  # noqa: BLE001
                pass

    def _read(self, augments, region):
        """截一次（整块或标题条）并认字；画面指纹没变时复用上一次的结果。返回 (shot, found)。"""
        shot = self.capture(region)
        fp = shot.get('fp')
        if region is not None and fp is not None and self._last and self._last[0] == (region, fp):
            self.stats['skipped'] += 1
            return shot, self._last[1]
        self.stats['ocr'] += 1
        self.stats['band' if region is not None else 'full'] += 1
        found = find_offers(self.ocr(shot['path']), augments, shot['h'])
        self._last = ((region, fp), found) if region is not None else None
        return shot, found

    def scan(self, augments):
        """看一次屏幕；认出三选一时更新状态和置顶提示，返回排好名的列表（没认出返回 []）。
        记住了这个窗口大小下标题条的位置时只截那一条（小得多、认得快），连续认不出再整块重新定位。"""
        region = None
        if self.calib and hasattr(self.capture, 'window'):
            _, _, gw, gh = self.capture.window()
            region = self.calib.get(f'{gw}x{gh}')
        self._band_count += 1
        if region is not None and (self._band_miss >= BAND_MISSES or self._band_count % BAND_FULL_EVERY == 0):
            region = None
        shot, found = self._read(augments, region)
        if self._status.get('state') != 'watching':
            self._set(state='watching', error='')
        if not found:
            if region is not None:
                self._band_miss += 1
            return []
        if region is None and shot.get('win'):
            gx, gy, gw, gh = shot['win']
            new = band_region(found, shot)
            key = f'{gw}x{gh}'
            if self.calib.get(key) != new:
                self.calib[key] = new
                self._save_calib()
        self._band_miss = 0
        self._seen_at = time.time()
        ranked = rank_offers(found)
        with self.lock:
            hist = list(self._status.get('history') or [])
            ids = sorted(o['id'] for o in ranked)
            new = not hist or sorted(o['id'] for o in hist[-1]) != ids
            if new:
                hist.append(ranked)
            self._status = {**self._status, 'offers': ranked, 'history': hist[-8:], 'at': int(time.time() * 1000)}
        if new:
            log.info('mayhem offers %s (level %s, %.1fs after level-up, via %s, %s)', '/'.join(o['name'] for o in ranked),
                     self._lvl, time.time() - self._lvl_at if self._lvl_at > 0 else -1, shot.get('via', '?'), self.stats)
        if self.overlay:
            s = shot['scale'] or 1
            labels = []
            for o, f in zip(ranked, found):
                labels.append({
                    'x': shot['left'] + (f['x'] + f['w'] / 2) / s,
                    'y': shot['top'] + f['y'] / s,
                    'h': f['h'] / s,
                    'text': label_text(o), 'best': o['best'],
                })
            try:
                self.overlay.show(labels)
            except Exception as e:  # noqa: BLE001
                log.warning('overlay failed: %s', e)
        return ranked


def _lower_thread_priority():
    """识别线程低于正常优先级：游戏占满 CPU 时让着游戏（不用最低档，低配电脑上会一直排不上队）。"""
    if os.name != 'nt':
        return
    try:
        import ctypes
        k = ctypes.windll.kernel32
        k.GetCurrentThread.restype = ctypes.c_void_p
        k.SetThreadPriority.argtypes = [ctypes.c_void_p, ctypes.c_int]
        k.SetThreadPriority(k.GetCurrentThread(), -1)  # THREAD_PRIORITY_BELOW_NORMAL
    except (AttributeError, OSError):
        pass
