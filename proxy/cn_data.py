"""
国服海克斯大乱斗数据（优先于 OP.GG 全球数据；拿不到时窗口和局内识别回退到 OP.GG）。

运行时只连腾讯和 OP.GG（国内不挂梯子也能用），不连 GitHub / jsDelivr：

1. aramhex-data（github.com/czgreat/aramhex-data，CC BY-NC 4.0，需注明来源、不能商用）：国服对局统计，
   英雄胜率、英雄 × 海克斯胜率、三件套、成装、命运之武器装备参考、装备名称图标。
   **打包时**下载一份放进 exe（build_exe.py 调用 fetch_bundle，见本文件末尾的命令行），随 BP 助手版本更新；
   运行时 AramhexData 只读这份，不联网。
   打包时的下载：jsDelivr 的几个节点 + GitHub 原始地址，按顺序错开几秒同时开始，谁先下完且 SHA-256 对得上
   就用谁（国内 cdn.jsdelivr.net 和 GitHub 常被重置、fastly 很慢，testingcf 节点快，实测见 git 记录）。
2. 腾讯官方公开数据（101.qq.com / 掌盟同源，没有公开文档，字段含义参照 aramhex 的解析），运行时实时拉：
   game.gtimg.cn kiwi_augments.json  国服客户端里的海克斯名字、稀有度、带标签的说明、图标（局内识别认名字用）
   mlol.qt.qq.com fuwen_hero_rank     单英雄的海克斯分级（按稀有度）、鞋子、出门装、加点、配合好的队友（按天更新）
   国内网络下一次零点几秒；慢的网络下先等几秒，还没拉到就后台继续拉（返回 pending，窗口过几秒再取）。
"""

import hashlib
import json
import logging
import os
import sys
import threading
import time
import urllib.error
import urllib.request

log = logging.getLogger('bp-helper-proxy')

ATTRIBUTION = '海克斯大乱斗统计数据（github.com/czgreat/aramhex-data），CC BY-NC 4.0'
# 打包时下载用。国内实测（2026-12，北京移动）：testingcf 2.4 MB 约 4 秒；fastly 能连但约 20 KB/s；
# gcore 卡住；cdn.jsdelivr.net、raw.githubusercontent.com 连接被重置
MIRRORS = [
    'https://testingcf.jsdelivr.net/gh/czgreat/aramhex-data@{ref}/{file}',
    'https://fastly.jsdelivr.net/gh/czgreat/aramhex-data@{ref}/{file}',
    'https://gcore.jsdelivr.net/gh/czgreat/aramhex-data@{ref}/{file}',
    'https://cdn.jsdelivr.net/gh/czgreat/aramhex-data@{ref}/{file}',
    'https://raw.githubusercontent.com/czgreat/aramhex-data/{ref}/{file}',
]
FILES = ('heroes.json', 'hero_augments.json', 'augments.json', 'core_builds.json', 'hero_items.json',
         'hero_augment_items.json', 'item_metadata.json')
STAGGER = 5  # 前一个来源这么多秒还没下完，就同时开始下一个
MANIFEST = 'manifest.json'

GTIMG = 'https://game.gtimg.cn/images/lol/act/img'
ODP = 'https://mlol.qt.qq.com/go/battle_info/odp_proxy'
TX_REFERER = 'https://101.qq.com/'
TX_AUG_TTL = 24 * 3600
TX_HERO_TTL = 12 * 3600
TX_WAIT = 4  # 单英雄数据最多等几秒（国内网络零点几秒就回来），再慢就后台继续拉
RARITY = {'kSilver': 'silver', 'kGold': 'gold', 'kPrismatic': 'prismatic'}
RARITY_FIX = {'2078': 'gold'}  # 腾讯标错的稀有度（游戏里是金色），见 aramhex tencent.py
SKILL_KEYS = {'1': 'Q', '2': 'W', '3': 'E', '4': 'R'}

SMOOTH_K = 300  # 海克斯胜率向英雄平均收缩的虚拟局数（aramhex-data 建议 300 左右）
LOW_GAMES = 1000
USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'


def http_get(url, referer=None, timeout=60, ua=USER_AGENT):
    headers = {'User-Agent': ua, 'Accept': '*/*'}
    if referer:
        headers['Referer'] = referer
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as res:
        return res.read()


def write_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)


# ───────────────────────── aramhex-data：运行时只读打包进来的那份 ─────────────────────────

class AramhexData:
    """读打包进 exe 的国服统计（bundle_dir/manifest.json + 各表）。没有这份数据时 table() 抛 OSError，
    调用方回退到 OP.GG。不联网。"""

    def __init__(self, bundle_dir):
        self.dir = bundle_dir
        self.lock = threading.Lock()
        self.tables = {}
        self.current = None
        try:
            with open(os.path.join(bundle_dir, MANIFEST), encoding='utf-8') as f:
                cur = json.load(f)
            if all(os.path.exists(os.path.join(bundle_dir, n)) for n in cur['files']):
                self.current = cur
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def ensure(self):
        if not self.current:
            raise OSError('这个版本没有打包国服统计数据')
        return self.current

    def table(self, name):
        cur = self.ensure()
        with self.lock:
            if name not in self.tables:
                if name not in cur['files']:
                    self.tables[name] = {}
                else:
                    with open(os.path.join(self.dir, name), encoding='utf-8') as f:
                        self.tables[name] = json.load(f)
            return self.tables[name]

    def meta(self):
        cur = self.current or {}
        return {'seq': cur.get('seq'), 'patch': cur.get('patch'), 'snapshot': cur.get('snapshot_at'),
                'matches': cur.get('matches'), 'attribution': ATTRIBUTION}


# ───────────────────────── 打包时下载（build_exe.py 用） ─────────────────────────

def race(urls, fetch, verify, stagger=STAGGER, timeout=180):
    """按顺序错开 stagger 秒依次开始下载，第一个通过 verify 的结果胜出；都失败抛 OSError。
    已开始的都失败了（如连接被重置）就马上开始下一个，不等满 stagger。"""
    cond = threading.Condition()
    box = {'data': None, 'errors': [], 'running': 0}

    def run(url):
        try:
            data = fetch(url)
            ok = verify(data)
            err = None if ok else '内容校验不对'
        except Exception as e:  # noqa: BLE001
            data, ok, err = None, False, str(e)
        with cond:
            if ok and box['data'] is None:
                box['data'] = data
            elif err:
                box['errors'].append(f'{url}: {err}')
            box['running'] -= 1
            cond.notify_all()

    deadline = time.time() + timeout
    with cond:
        for url in urls:
            box['running'] += 1
            threading.Thread(target=run, args=(url,), daemon=True).start()
            until = min(deadline, time.time() + stagger)
            while box['data'] is None and box['running'] > 0 and time.time() < until:
                cond.wait(until - time.time())
            if box['data'] is not None or time.time() >= deadline:
                break
        while box['data'] is None and box['running'] > 0 and time.time() < deadline:
            cond.wait(deadline - time.time())
        if box['data'] is None:
            raise OSError('；'.join(box['errors']) or '超时')
        return box['data']


def fetch_bundle(out_dir, fetch=None, cache_dir=None, log_fn=print):
    """下载最新的国服统计到 out_dir（manifest.json + 各表）。下载不了时用 cache_dir 里以前的那份。
    返回 manifest。"""
    fetch = fetch or (lambda url: http_get(url, timeout=90))

    def parse_latest(data):
        d = json.loads(data)
        return isinstance(d.get('seq'), int) and bool(d.get('path')) and isinstance(d.get('files'), dict)

    try:
        latest = json.loads(race([m.format(ref='main', file='latest.json') for m in MIRRORS], fetch, parse_latest))
        names = [n for n in FILES if n in latest['files']]
        ref = f"data-v{latest['seq']}"
        for n in names:
            want = latest['files'][n]['sha256']
            t = time.time()
            data = race([m.format(ref=ref, file=f"{latest['path']}/{n}") for m in MIRRORS], fetch,
                        lambda b, want=want: hashlib.sha256(b).hexdigest() == want)
            write_atomic(os.path.join(out_dir, n), data)
            log_fn(f'  国服数据 {n}：{len(data) / 1e6:.1f} MB，{time.time() - t:.1f} 秒')
        manifest = {'seq': latest['seq'], 'patch': latest.get('patch', ''), 'mode': latest.get('mode', ''),
                    'snapshot_at': latest.get('snapshot_at', ''), 'matches': latest.get('matches'),
                    'files': {n: latest['files'][n]['sha256'] for n in names}}
    except OSError as e:
        if not cache_dir or not os.path.exists(os.path.join(cache_dir, MANIFEST)):
            raise
        log_fn(f'  国服数据下载失败（{e}），用以前下载的那份：{cache_dir}')
        with open(os.path.join(cache_dir, MANIFEST), encoding='utf-8') as f:
            manifest = json.load(f)
        for n in manifest['files']:
            with open(os.path.join(cache_dir, n), 'rb') as f:
                write_atomic(os.path.join(out_dir, n), f.read())
    write_atomic(os.path.join(out_dir, MANIFEST), json.dumps(manifest, ensure_ascii=False, indent=1).encode('utf-8'))
    return manifest


# ───────────────────────── 腾讯官方数据 ─────────────────────────

def _f(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _i(x):
    try:
        return int(float(x))
    except (TypeError, ValueError):
        return None


def field_values(raw):
    """odp_proxy 的返回：{"code":0,"data":{"_fieldValues":{"R12345":"<json 字符串>"}}} → 合并后的 dict。"""
    if not isinstance(raw, dict) or raw.get('code') not in (0, '0'):
        raise ValueError('腾讯数据接口返回异常')
    out = {}
    for v in ((raw.get('data') or {}).get('_fieldValues') or {}).values():
        try:
            inner = json.loads(v) if isinstance(v, str) else v
        except ValueError:
            continue
        if isinstance(inner, dict):
            out.update(inner)
    return out


def parse_kiwi_augments(raw):
    """kiwi_augments.json → { id → { name, en, rarity, tip, icon, modes, new } }。"""
    out = {}
    for a in raw or []:
        aid = str(a.get('augmentID') or '')
        if not aid or not a.get('name_cn'):
            continue
        out[aid] = {
            'name': str(a['name_cn']).strip(), 'en': a.get('name_en') or '',
            'rarity': RARITY_FIX.get(aid) or RARITY.get(a.get('level'), ''),
            'tip': a.get('desc') or a.get('tooltip') or '',
            'icon': a.get('small_Icon') or a.get('large_Icon') or '',
            'modes': [m.strip() for m in str(a.get('mode') or '').split(',') if m.strip()],
            'new': str(a.get('isNew')) == '1' or str(a.get('isPBE')) == '1',
        }
    return out


def _json_field(fv, key):
    try:
        v = json.loads(fv.get(key) or '{}')
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def _by_key(d):
    return [v for _, v in sorted(d.items(), key=lambda kv: _i(kv[0]) or 0)]


def parse_hero(raw):
    """单英雄：{ date, tiers: { 海克斯 id → { tier, rank, rarity } }, shoes, starter, skills, partners }。
    tiers 按稀有度分组排的名（同一次三选一的卡稀有度相同，所以只和同稀有度的比）。"""
    fv = field_values(raw)
    tiers = {}
    for section in str(fv.get('augment_json_irank') or '').split('&'):
        key, _, body = section.partition(':')
        if key == '255':  # 不分稀有度的总排名，用分组内的
            continue
        for rec in body.split('#'):
            f = rec.split('|')
            if len(f) >= 6 and f[2]:
                tiers[f[2]] = {'tier': f[5].strip() or None, 'rank': _i(f[0]), 'pick': _f(f[4]),
                               'rarity': RARITY_FIX.get(f[2]) or RARITY.get(key, key)}

    def dollar_list(key, multi):
        res = []
        for rec in str(fv.get(key) or '').split('#'):
            f = rec.split('$')
            if len(f) >= 3:
                items = [x.strip() for x in f[0].split(',') if x.strip()]
                if items:
                    res.append({'ids': items if multi else items[:1], 'pick': _f(f[1]) or 0, 'win': _f(f[2]) or 0})
        return res

    skills = []
    for v in _by_key(_json_field(fv, 'skill_json')):
        seqs = [{'order': [SKILL_KEYS.get(x, x) for x in str(s.get('sk') or '').split('&') if x],
                 'games': _i(s.get('sk_s')) or 0, 'win': (_i(s.get('sk_w')) or 0) / 10000}
                for s in _by_key(v.get('sks') or {})]
        skills.append({'max': [SKILL_KEYS.get(x, x) for x in str(v.get('qwe') or '').split('&') if x],
                       'games': _i(v.get('qwe_s')) or 0, 'win': (_i(v.get('qwe_w')) or 0) / 10000, 'orders': seqs})
    partners = []
    for rec in str(fv.get('championid_json') or '').split('#'):
        f = rec.split('|')
        if len(f) >= 4 and f[0]:
            partners.append({'hero': _i(f[0]), 'win': _f(f[1]), 'pick': _f(f[2]), 'rank': _i(f[3])})
    return {'date': str(fv.get('dtstatdate') or ''), 'tiers': tiers, 'shoes': dollar_list('itemshoes', False),
            'starter': dollar_list('itemout', True), 'skills': skills, 'partners': partners}


class TencentData:
    """腾讯公开数据，带磁盘缓存；拉取失败时用过期的缓存顶上。单英雄数据在后台拉（接口可能很慢）。"""

    def __init__(self, cache_dir, fetch=None, attempts=3, backoff=2.0, wait=TX_WAIT):
        self.dir = cache_dir
        self.attempts, self.backoff = attempts, backoff
        # 腾讯接口对完整的浏览器 UA 时常不回应（实测），用最简单的
        self.fetch = fetch or (lambda url: http_get(url, referer=TX_REFERER, timeout=40, ua='Mozilla/5.0'))
        self.lock = threading.Lock()
        self.pending = {}  # 英雄 id → 正在后台拉的线程
        self.wait = wait
        os.makedirs(cache_dir, exist_ok=True)

    def _cached(self, name, ttl, url, parse):
        path = os.path.join(self.dir, name)
        stale = None
        try:
            with open(path, encoding='utf-8') as f:
                stale = json.load(f)
            if time.time() - os.path.getmtime(path) < ttl:
                return stale
        except (OSError, ValueError):
            pass
        data, err = None, None
        for attempt in range(self.attempts):  # 腾讯接口偶尔断连接，重试几次
            try:
                data = parse(json.loads(self.fetch(url)))
                break
            except Exception as e:  # noqa: BLE001
                err = e
                time.sleep(self.backoff * (attempt + 1))
        if data is None:
            if stale is not None:
                log.warning('tencent %s failed, using stale cache: %s', name, err)
                return stale
            raise err
        write_atomic(path, json.dumps(data, ensure_ascii=False).encode('utf-8'))
        return data

    def augments(self):
        return self._cached('kiwi_augments.json', TX_AUG_TTL, f'{GTIMG}/js/kiwi/kiwi_augments.json', parse_kiwi_augments)

    def hero(self, champ, wait=False):
        """单英雄数据；wait=False 时没有新鲜缓存就开始拉，最多等 self.wait 秒，还没拉到返回旧缓存或 None
        （后台继续拉，is_pending 为真）。"""
        champ = int(champ)
        name = f'hero-{champ}.json'
        path = os.path.join(self.dir, name)
        fresh = os.path.exists(path) and time.time() - os.path.getmtime(path) < TX_HERO_TTL
        if wait or fresh:
            try:
                return self._cached(name, TX_HERO_TTL, f'{ODP}/fuwen_hero_rank?championid={champ}', parse_hero)
            except Exception as e:  # noqa: BLE001
                log.warning('tencent hero %s failed: %s', champ, e)
                return None
        with self.lock:
            t = self.pending.get(champ)
            if t is None:
                def run():
                    try:
                        self.hero(champ, wait=True)
                    finally:
                        with self.lock:
                            self.pending.pop(champ, None)
                t = threading.Thread(target=run, daemon=True, name=f'tencent-hero-{champ}')
                self.pending[champ] = t
                t.start()
        t.join(self.wait)  # 国内网络零点几秒就拉到了；慢的话先返回，后台接着拉
        return self._stale(path)

    def is_pending(self, champ):
        with self.lock:
            return int(champ) in self.pending

    @staticmethod
    def _stale(path):
        try:
            with open(path, encoding='utf-8') as f:
                return json.load(f)
        except (OSError, ValueError):
            return None


# ───────────────────────── 合并（纯函数） ─────────────────────────

def smooth(wins, games, base, k=SMOOTH_K):
    return (wins + base * k) / (games + k)


def merge_augments(champ, hero_row, hero_augs, ax_augs, tx_augs, tx_hero, opgg):
    """国服统计 + 腾讯名字 / 分级 + OP.GG（补名字、图标、说明，没有国服统计时用它的评级）→ 一个英雄的海克斯列表。

    每项：id, name, names（识别时认的所有写法）, rarity, tip, icon, games, wins, wr（原始）, score（收缩后）,
    delta（score − 英雄平均）, low（样本少）, tier（腾讯同稀有度分级 S/A/B…）, op（OP.GG 评级 0~5）, perf。
    """
    base = (hero_row or {}).get('win_rate') or 0.5
    op_by_id = {str(a['id']): a for a in opgg or []}
    ids = set(hero_augs or {}) | set(op_by_id)
    for aid, a in (tx_augs or {}).items():
        if not a.get('modes') or any(m.startswith('KIWI') for m in a['modes']):
            ids.add(aid)
    tiers = (tx_hero or {}).get('tiers') or {}
    out = []
    for aid in ids:
        tx, ax, op, st = (tx_augs or {}).get(aid, {}), (ax_augs or {}).get(aid, {}), op_by_id.get(aid, {}), (hero_augs or {}).get(aid)
        names = [n for n in (tx.get('name'), ax.get('name'), op.get('name')) if n]
        if not names:
            continue
        games, wins = (st or {}).get('games') or 0, (st or {}).get('wins') or 0
        item = {
            'id': int(aid), 'name': names[0], 'names': list(dict.fromkeys(names)),
            'rarity': tx.get('rarity') or ax.get('rarity') or {1: 'silver', 4: 'gold', 8: 'prismatic'}.get(op.get('rarity'), ''),
            'tip': tx.get('tip') or op.get('tip') or '', 'icon': tx.get('icon') or op.get('icon') or '',
            'games': games, 'wins': wins, 'wr': wins / games if games else None,
            'score': smooth(wins, games, base) if st else None,
            'low': not st or bool(st.get('low_sample')) or games < LOW_GAMES,
            'tier': (tiers.get(aid) or {}).get('tier'), 'op': op.get('tier'), 'perf': op.get('perf'), 'pop': op.get('pop'),
        }
        item['delta'] = item['score'] - base if item['score'] is not None else None
        out.append(item)
    out.sort(key=aug_sort_key)
    return {'base': base, 'games': (hero_row or {}).get('games') or 0, 'augments': out}


def aug_sort_key(a):
    """有国服统计且样本够的按收缩胜率；其次按 OP.GG 评级；都没有的最后。"""
    if a.get('score') is not None and not a.get('low'):
        return (0, -a['score'], 0)
    if a.get('op') is not None and a['op'] < 5:
        return (1, a['op'], -(a.get('perf') or 0))
    return (2, -(a.get('games') or 0), 0)


def rate_rows(rows, hero_games):
    """腾讯只给出场率和胜率：按英雄局数折算成 play / win（和 OP.GG、aramhex 的行格式一致）。"""
    out = []
    for r in rows or []:
        play = round((r.get('pick') or 0) * hero_games)
        if play > 0:
            out.append({'ids': [str(x) for x in r['ids']], 'play': play, 'win': round(play * (r.get('win') or 0))})
    return out


def merge_build(champ, hero_row, core_rows, hero_items, augment_items, item_meta, tx_hero):
    """国服出装：三件套与成装（aramhex，带局数）、鞋子 / 出门装 / 加点 / 配合（腾讯）、命运之武器参考。"""
    games = (hero_row or {}).get('games') or 0
    core = [{'ids': [str(x) for x in r.get('items') or []], 'play': r.get('games') or 0, 'win': r.get('wins') or 0}
            for r in core_rows or [] if r.get('games')]
    items = []
    for iid, r in (hero_items or {}).items():
        meta = (item_meta or {}).get(iid) or {}
        if r.get('games') and meta.get('category', 'complete_equipment') == 'complete_equipment' and 'Boots' not in (meta.get('types') or []):
            items.append({'ids': [iid], 'play': r['games'], 'win': r.get('wins') or 0, 'low': bool(r.get('low_sample'))})
    items.sort(key=lambda r: -r['play'])
    tx = tx_hero or {}
    skills = [{'order': o['order'], 'play': o['games'], 'win': round(o['games'] * o['win'])} for s in tx.get('skills') or [] for o in s['orders'][:1]]
    masteries = [{'ids': s['max'], 'play': s['games'], 'win': round(s['games'] * s['win'])} for s in tx.get('skills') or [] if s['max']]
    destiny = ((augment_items or {}).get('3081') or {}).get('items') or []
    ids = {i for r in core for i in r['ids']} | {r['ids'][0] for r in items[:30]} | {str(d.get('item')) for d in destiny}
    for r in (tx.get('shoes') or []) + (tx.get('starter') or []):
        ids.update(str(x) for x in r['ids'])
    return {
        'wr': (hero_row or {}).get('win_rate') or 0.5, 'play': games, 'rank': (hero_row or {}).get('rank'),
        'core': core[:3], 'items': items[:30], 'boots': rate_rows(tx.get('shoes'), games),
        'starter': rate_rows(tx.get('starter'), games), 'skills': skills, 'masteries': masteries,
        'partners': tx.get('partners') or [],
        'destiny': [{'item': str(d.get('item')), 'name': d.get('name') or '', 'play': d.get('games') or 0,
                     'win': d.get('wins') or 0, 'style': d.get('style') or '', 'low': bool(d.get('low_sample'))}
                    for d in destiny],
        'itemMeta': {i: {'name': m.get('name') or '', 'icon': m.get('icon') or '', 'types': m.get('types') or [],
                         'gold': m.get('total') or 0}
                     for i in ids if (m := (item_meta or {}).get(i))},
    }


# ───────────────────────── 对外：国服优先、OP.GG 兜底 ─────────────────────────

class MayhemData:
    """窗口和局内识别共用的数据入口。get() 的返回格式和 mayhem.AugmentSource 一致（多了 source / base 等）。"""

    MEMO_TTL = 60

    def __init__(self, aramhex, tencent, opgg_source):
        self.ax = aramhex
        self.tx = tencent
        self.op = opgg_source
        self.lock = threading.Lock()
        self.memo = {}

    def _memo(self, key, fn):
        with self.lock:
            hit = self.memo.get(key)
            if hit and time.time() - hit[0] < self.MEMO_TTL:
                return hit[1]
        v = fn()
        if not v.get('pending'):  # 腾讯数据还在拉的不缓存，窗口过几秒再取就能拿到完整的
            with self.lock:
                self.memo[key] = (time.time(), v)
        return v

    def _tx_augments(self):
        try:
            return self.tx.augments()
        except Exception as e:  # noqa: BLE001
            log.warning('tencent augments failed: %s', e)
            return {}

    def get(self, champ, slug):
        return self._memo(('aug', int(champ)), lambda: self._get(int(champ), slug))

    def _get(self, champ, slug):
        opgg, op_err = [], ''
        try:
            opgg = self.op.get(champ, slug)['augments']
        except Exception as e:  # noqa: BLE001
            op_err = str(e)
        tx_augs = self._tx_augments()
        try:
            heroes = self.ax.table('heroes.json')
            hero_augs = self.ax.table('hero_augments.json').get(str(champ))
            ax_augs = self.ax.table('augments.json')
        except OSError as e:
            heroes, hero_augs, ax_augs = {}, None, {}
            log.warning('cn data unavailable: %s', e)
        tx_hero = self.tx.hero(champ) if hero_augs else None
        if not hero_augs and not opgg:
            raise OSError(op_err or '没有这个英雄的海克斯数据')
        res = merge_augments(champ, heroes.get(str(champ)), hero_augs, ax_augs, tx_augs, tx_hero, opgg)
        res.update({'champ': champ, 'slug': slug, 'at': int(time.time()), 'source': 'cn' if hero_augs else 'opgg',
                    'meta': self.ax.meta(), 'pending': bool(hero_augs) and tx_hero is None and self.tx.is_pending(champ)})
        return res

    def heroes(self):
        rows = self.ax.table('heroes.json')
        return {'source': 'cn', 'meta': self.ax.meta(),
                'byId': {k: {'games': v.get('games') or 0, 'wins': v.get('wins') or 0, 'wr': v.get('win_rate'),
                             'pick': v.get('pick_rate'), 'rank': v.get('rank')} for k, v in rows.items()}}

    def build(self, champ):
        champ = int(champ)

        def run():
            key = str(champ)
            row = self.ax.table('heroes.json').get(key)
            if not row:
                raise LookupError('国服数据里没有这个英雄')
            tx_hero = self.tx.hero(champ)
            res = merge_build(champ, row, self.ax.table('core_builds.json').get(key), self.ax.table('hero_items.json').get(key),
                              self.ax.table('hero_augment_items.json').get(key), self.ax.table('item_metadata.json'), tx_hero)
            res.update({'champ': champ, 'source': 'cn', 'meta': self.ax.meta(),
                        'pending': tx_hero is None and self.tx.is_pending(champ)})
            return res
        return self._memo(('build', champ), run)

    def warm(self):
        """后台预热腾讯海克斯名单（服务启动时调用，不阻塞）。"""
        def run():
            if not self.ax.current:
                log.warning('no bundled cn data, falling back to OP.GG')
            self._tx_augments()
        threading.Thread(target=run, daemon=True, name='cn-data-warm').start()


def main():
    """打包时下载国服统计：python cn_data.py fetch OUT_DIR [--cache DIR]"""
    args = sys.argv[1:]
    if len(args) < 2 or args[0] != 'fetch':
        sys.exit('用法：python cn_data.py fetch OUT_DIR [--cache 以前下载的目录]')
    cache = args[args.index('--cache') + 1] if '--cache' in args else None
    sys.stdout.reconfigure(encoding='utf-8')
    m = fetch_bundle(args[1], cache_dir=cache)
    print(f"国服数据 v{m['seq']}（{m['patch']}，{m.get('matches') or 0:,} 局，截至 {m.get('snapshot_at', '')}）→ {args[1]}")


if __name__ == '__main__':
    main()
