"""运行：python -m unittest discover -s bp-helper/proxy/test -v"""

import hashlib
import json
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import cn_data  # noqa: E402

FIX = os.path.join(os.path.dirname(__file__), 'fixtures')


def fixture(name):
    with open(os.path.join(FIX, name), encoding='utf-8') as f:
        return json.load(f)


# ───────────────────────── aramhex-data ─────────────────────────

FILES = {
    'heroes.json': {'81': {'games': 10000, 'wins': 4700, 'win_rate': 0.47, 'name': '伊泽瑞尔', 'rank': 120}},
    'hero_augments.json': {'81': {'3123': {'games': 20000, 'wins': 10400, 'win_rate': 0.52, 'low_sample': False}}},
    'augments.json': {'3123': {'name': '珠光手镯', 'rarity': 'gold'}},
}


def site(seq, files=FILES, corrupt=(), blocked=(), slow=()):
    """假的 jsDelivr 各节点 / GitHub：latest.json + 各文件。
    corrupt：这些文件在 testingcf 节点上内容是坏的；blocked：这些主机连接被重置；slow：这些主机很慢。"""
    blobs = {n: json.dumps(v, ensure_ascii=False).encode('utf-8') for n, v in files.items()}
    latest = {'seq': seq, 'patch': '16.23', 'path': 'patches/16.23/normal', 'mode': 'normal', 'matches': 123,
              'snapshot_at': '2026-11-26T09:00:00+08:00',
              'files': {n: {'sha256': hashlib.sha256(b).hexdigest(), 'size': len(b)} for n, b in blobs.items()}}
    calls = []

    def fetch(url):
        calls.append(url)
        host = url.split('/')[2]
        if host in blocked:
            raise OSError('connection reset')
        if host in slow:
            time.sleep(0.5)
        if url.endswith('latest.json'):
            return json.dumps(latest).encode()
        name = url.rsplit('/', 1)[-1]
        if name in corrupt and host.startswith('testingcf'):
            return b'{"broken": true'
        if name not in blobs:
            raise OSError('404')
        return blobs[name]
    return fetch, calls


class BundleTest(unittest.TestCase):
    """打包时下载国服统计（fetch_bundle），运行时只读这份（AramhexData，不联网）。"""

    def test_fetch_then_read(self):
        fetch, calls = site(22, corrupt={'heroes.json'}, blocked={'cdn.jsdelivr.net', 'raw.githubusercontent.com'})
        with tempfile.TemporaryDirectory() as d:
            m = cn_data.fetch_bundle(d, fetch=fetch, log_fn=lambda *_: None)
            self.assertEqual(m['seq'], 22)
            self.assertEqual(set(m['files']), set(FILES))
            # testingcf 上的 heroes.json 坏了：换别的节点，内容校验对了才用
            self.assertTrue(any(c.endswith('heroes.json') and 'testingcf' not in c for c in calls))
            self.assertIn('@data-v22/', next(c for c in calls if c.endswith('augments.json')))
            ax = cn_data.AramhexData(d)
            self.assertEqual(ax.table('heroes.json')['81']['games'], 10000)
            self.assertEqual(ax.table('core_builds.json'), {})  # 这一期没有的文件当空表
            self.assertEqual(ax.meta()['seq'], 22)

    def test_download_fails_uses_cache(self):
        with tempfile.TemporaryDirectory() as cache, tempfile.TemporaryDirectory() as out:
            cn_data.fetch_bundle(cache, fetch=site(21)[0], log_fn=lambda *_: None)
            down = site(22, blocked={m.split('/')[2] for m in cn_data.MIRRORS})[0]
            m = cn_data.fetch_bundle(out, fetch=down, cache_dir=cache, log_fn=lambda *_: None)
            self.assertEqual(m['seq'], 21)
            self.assertEqual(cn_data.AramhexData(out).table('augments.json')['3123']['name'], '珠光手镯')

    def test_download_fails_without_cache(self):
        down = site(22, blocked={m.split('/')[2] for m in cn_data.MIRRORS})[0]
        with tempfile.TemporaryDirectory() as out:
            with self.assertRaises(OSError):
                cn_data.fetch_bundle(out, fetch=down, log_fn=lambda *_: None)

    def test_no_bundle(self):
        with tempfile.TemporaryDirectory() as d:
            ax = cn_data.AramhexData(d)
            self.assertIsNone(ax.current)
            with self.assertRaises(OSError):
                ax.table('heroes.json')

    def test_race_staggered(self):
        """第一个来源慢：错开一会儿后同时开始第二个，谁先下完用谁；第一个很快时不去碰后面的。"""
        calls = []

        def fetch(url):
            calls.append(url)
            if url == 'slow':
                time.sleep(1)
            return url.encode()
        t = time.time()
        self.assertEqual(cn_data.race(['slow', 'fast'], fetch, lambda b: True, stagger=0.1), b'fast')
        self.assertLess(time.time() - t, 0.8)
        calls.clear()
        self.assertEqual(cn_data.race(['a', 'b'], fetch, lambda b: True, stagger=0.5), b'a')
        self.assertEqual(calls, ['a'])
        with self.assertRaises(OSError):
            cn_data.race(['a', 'b'], fetch, lambda b: False, stagger=0.01)


# ───────────────────────── 腾讯数据 ─────────────────────────

class TencentParseTest(unittest.TestCase):
    def test_kiwi_augments(self):
        out = cn_data.parse_kiwi_augments(fixture('tencent_kiwi_augments.json'))
        self.assertEqual(out['3123']['name'], '珠光手镯')
        self.assertEqual(out['3123']['rarity'], 'gold')
        self.assertEqual(out['1048']['rarity'], 'prismatic')
        self.assertEqual(out['2078']['rarity'], 'gold')  # 腾讯标错成棱彩，按游戏里改
        self.assertIn('KIWI', out['1060']['modes'])
        self.assertTrue(out['3123']['icon'].startswith('https://'))

    def test_hero(self):
        h = cn_data.parse_hero(fixture('tencent_hero81.json'))
        self.assertEqual(h['date'], '20261201')
        self.assertEqual(h['tiers']['3123'], {'tier': 'S', 'rank': 1, 'pick': 0.1964, 'rarity': 'gold'})
        self.assertEqual(h['tiers']['1048']['rarity'], 'prismatic')
        self.assertEqual(h['shoes'][0], {'ids': ['3008'], 'pick': 0.1728, 'win': 0.4949})
        self.assertTrue(all(len(s['ids']) >= 1 for s in h['starter']))
        self.assertEqual(h['skills'][0]['max'], ['Q', 'E', 'W'])
        self.assertEqual(len(h['skills'][0]['orders'][0]['order']), 15)
        self.assertEqual(h['partners'][0], {'hero': 157, 'win': 0.5603, 'pick': 0.034, 'rank': 1})

    def test_bad_response(self):
        with self.assertRaises(ValueError):
            cn_data.field_values({'code': -1})


class TencentCacheTest(unittest.TestCase):
    def test_stale_cache_on_failure_and_retries(self):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            ok = cn_data.TencentData(d, fetch=lambda url: calls.append(url) or json.dumps(fixture('tencent_kiwi_augments.json')).encode('utf-8'),
                                     backoff=0)
            self.assertIn('3123', ok.augments())
            os.utime(os.path.join(d, 'kiwi_augments.json'), (0, 0))  # 过期

            def down(url):
                calls.append(url)
                raise OSError('reset')
            bad = cn_data.TencentData(d, fetch=down, attempts=3, backoff=0)
            self.assertIn('3123', bad.augments())  # 拉不到就用过期的
            self.assertEqual(len(calls), 1 + 3)

    def test_hero_fast_network_returns_directly(self):
        with tempfile.TemporaryDirectory() as d:
            tx = cn_data.TencentData(d, fetch=lambda url: json.dumps(fixture('tencent_hero81.json')).encode('utf-8'))
            self.assertEqual(tx.hero(81)['partners'][0]['hero'], 157)  # 国内网络很快：等一下就拿到了
            self.assertFalse(tx.is_pending(81))

    def test_hero_in_background(self):
        with tempfile.TemporaryDirectory() as d:
            tx = cn_data.TencentData(d, fetch=lambda url: (time.sleep(0.3), json.dumps(fixture('tencent_hero81.json')).encode('utf-8'))[1],
                                     wait=0.05)
            self.assertIsNone(tx.hero(81))  # 网络慢：等不到先返回空，后台继续拉
            self.assertTrue(tx.is_pending(81))
            end = time.time() + 5
            while tx.is_pending(81) and time.time() < end:
                time.sleep(0.02)
            self.assertEqual(tx.hero(81)['partners'][0]['hero'], 157)


# ───────────────────────── 合并 ─────────────────────────

HERO = {'games': 10000, 'wins': 4700, 'win_rate': 0.47}
HERO_AUGS = {
    '3123': {'games': 20000, 'wins': 10400, 'win_rate': 0.52, 'low_sample': False},
    '1060': {'games': 100, 'wins': 80, 'win_rate': 0.8, 'low_sample': True},
}
TX_AUGS = {
    '3123': {'name': '珠光手镯', 'rarity': 'gold', 'tip': '<crit>暴击</crit>', 'icon': 'tx3123.png', 'modes': ['KIWI']},
    '1060': {'name': '海洋龙魂', 'rarity': 'silver', 'tip': '', 'icon': '', 'modes': ['KIWI']},
    '9999': {'name': '只有斗魂竞技场有', 'rarity': 'gold', 'tip': '', 'icon': '', 'modes': ['CHERRY']},
    '5555': {'name': '新海克斯', 'rarity': 'gold', 'tip': '', 'icon': '', 'modes': ['KIWI']},
}
OPGG = [{'id': 3123, 'name': '珠光手镯OP', 'tier': 0, 'perf': 77, 'pop': 3.6, 'rarity': 4, 'icon': 'op.png', 'tip': 'op'},
        {'id': 7777, 'name': '只有OP有', 'tier': 2, 'perf': 70, 'pop': 1, 'rarity': 1, 'icon': '', 'tip': ''}]


class MergeTest(unittest.TestCase):
    def test_merge_augments(self):
        res = cn_data.merge_augments(81, HERO, HERO_AUGS, {}, TX_AUGS, {'tiers': {'3123': {'tier': 'S'}}}, OPGG)
        by = {a['id']: a for a in res['augments']}
        self.assertEqual(res['base'], 0.47)
        self.assertNotIn(9999, by)  # 别的模式的海克斯不要
        a = by[3123]
        self.assertEqual(a['name'], '珠光手镯')  # 国服名字优先
        self.assertEqual(a['names'], ['珠光手镯', '珠光手镯OP'])
        self.assertEqual(a['icon'], 'tx3123.png')
        self.assertAlmostEqual(a['score'], (10400 + 0.47 * 300) / (20000 + 300))
        self.assertAlmostEqual(a['delta'], a['score'] - 0.47)
        self.assertEqual((a['tier'], a['op'], a['low']), ('S', 0, False))
        self.assertTrue(by[1060]['low'])  # 样本少
        self.assertIsNone(by[5555]['score'])  # 新海克斯：没有统计，但名字要有（识别用）
        self.assertEqual(by[7777]['rarity'], 'silver')
        # 排序：样本够的国服胜率 → OP.GG 评级 → 其他
        self.assertEqual(res['augments'][0]['id'], 3123)
        self.assertEqual(res['augments'][1]['id'], 7777)

    def test_merge_build(self):
        core = [{'items': ['3078', '3004', '2517'], 'games': 1000, 'wins': 520}]
        items = {'3078': {'games': 500, 'wins': 240}, '3158': {'games': 900, 'wins': 450}, '1001': {'games': 10, 'wins': 5},
                 '126697': {'games': 300, 'wins': 150, 'low_sample': True}}
        meta = {'3078': {'name': '三相之力', 'category': 'complete_equipment', 'types': ['Damage'], 'icon': 'i.png', 'total': 3333},
                '3158': {'name': '明朗之靴', 'category': 'complete_equipment', 'types': ['Boots']},
                '1001': {'name': '鞋子', 'category': 'other', 'types': ['Boots']},
                '126697': {'name': '狂妄', 'category': 'complete_equipment', 'types': ['Damage']}}
        destiny = {'3081': {'items': [{'item': '2517', 'name': '无穷饥渴', 'games': 100, 'wins': 55, 'style': 'AD'}]}}
        tx = cn_data.parse_hero(fixture('tencent_hero81.json'))
        b = cn_data.merge_build(81, HERO, core, items, destiny, meta, tx)
        self.assertEqual(b['core'], [{'ids': ['3078', '3004', '2517'], 'play': 1000, 'win': 520}])
        self.assertEqual([r['ids'][0] for r in b['items']], ['3078', '126697'])  # 鞋子和散件不算成装
        self.assertTrue(b['items'][1]['low'])
        self.assertEqual(b['boots'][0], {'ids': ['3008'], 'play': round(0.1728 * 10000), 'win': round(round(0.1728 * 10000) * 0.4949)})
        self.assertEqual(b['masteries'][0]['ids'], ['Q', 'E', 'W'])
        self.assertEqual(b['destiny'][0]['item'], '2517')
        self.assertEqual(b['itemMeta']['3078']['name'], '三相之力')
        self.assertEqual(b['partners'][0]['hero'], 157)
        # 没有腾讯数据时这几项为空（窗口用 OP.GG 的补上）
        b2 = cn_data.merge_build(81, HERO, core, items, {}, meta, None)
        self.assertEqual((b2['boots'], b2['skills'], b2['partners']), ([], [], []))


class FakeAx:
    def __init__(self, tables=None, fail=False):
        self.tables, self.fail = tables or {}, fail

    def table(self, name):
        if self.fail:
            raise OSError('offline')
        return self.tables.get(name, {})

    def meta(self):
        return {'seq': 1}


class FakeTx:
    def __init__(self, hero=None, pending=False):
        self._hero, self._pending = hero, pending

    def augments(self):
        return TX_AUGS

    def hero(self, champ):
        return self._hero

    def is_pending(self, champ):
        return self._pending


class FakeOp:
    def __init__(self, fail=False):
        self.fail = fail

    def get(self, champ, slug):
        if self.fail:
            raise OSError('op.gg down')
        return {'augments': OPGG}


class MayhemDataTest(unittest.TestCase):
    TABLES = {'heroes.json': {'81': HERO}, 'hero_augments.json': {'81': HERO_AUGS}}

    def test_cn_first(self):
        md = cn_data.MayhemData(FakeAx(self.TABLES), FakeTx(), FakeOp())
        r = md.get(81, 'ezreal')
        self.assertEqual(r['source'], 'cn')
        self.assertEqual(r['augments'][0]['name'], '珠光手镯')

    def test_fallback_to_opgg(self):
        md = cn_data.MayhemData(FakeAx(fail=True), FakeTx(), FakeOp())
        r = md.get(81, 'ezreal')
        self.assertEqual(r['source'], 'opgg')
        self.assertEqual(r['augments'][0]['op'], 0)
        md2 = cn_data.MayhemData(FakeAx({'heroes.json': {}, 'hero_augments.json': {}}), FakeTx(), FakeOp(fail=True))
        with self.assertRaises(OSError):
            md2.get(81, 'ezreal')

    def test_pending_not_memoized(self):
        tx = FakeTx(pending=True)
        md = cn_data.MayhemData(FakeAx(self.TABLES), tx, FakeOp())
        self.assertTrue(md.get(81, 'ezreal')['pending'])
        tx._pending, tx._hero = False, {'tiers': {'3123': {'tier': 'S'}}}
        r = md.get(81, 'ezreal')
        self.assertFalse(r['pending'])
        self.assertEqual(r['augments'][0]['tier'], 'S')

    def test_heroes_and_build(self):
        md = cn_data.MayhemData(FakeAx(self.TABLES), FakeTx(), FakeOp())
        self.assertEqual(md.heroes()['byId']['81']['games'], 10000)
        self.assertEqual(md.build(81)['source'], 'cn')
        with self.assertRaises(LookupError):
            md.build(1)


class RoutesTest(unittest.TestCase):
    def test_heroes_and_build_routes(self):
        import urllib.error
        import urllib.request
        import lolalytics_proxy as proxy
        with tempfile.TemporaryDirectory() as d:
            md = cn_data.MayhemData(FakeAx(MayhemDataTest.TABLES), FakeTx(), FakeOp())
            state = proxy.AppState(47396, os.path.join(d, 's.json'), opener=lambda p: None)
            server = proxy.Server(proxy.Fetcher(os.path.join(d, 'l')), 47396, state, os.path.join(d, 'p.js'), None,
                                  os.path.join(d, 'store'), md)
            server.start()
            try:
                def get(path):
                    try:
                        with urllib.request.urlopen(f'http://127.0.0.1:47396{path}', timeout=5) as r:
                            return r.status, json.loads(r.read())
                    except urllib.error.HTTPError as e:
                        return e.code, json.loads(e.read())
                self.assertEqual(get('/mayhem/heroes')[1]['byId']['81']['wins'], 4700)
                self.assertEqual(get('/mayhem/build?champ=81')[1]['source'], 'cn')
                self.assertEqual(get('/mayhem/build?champ=1')[0], 404)
                self.assertEqual(get('/mayhem/build?champ=x')[0], 400)
                self.assertEqual(get('/mayhem/augments?champ=81&slug=ezreal')[1]['source'], 'cn')
            finally:
                server.stop()


if __name__ == '__main__':
    unittest.main()
