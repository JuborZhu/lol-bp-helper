"""运行：python -m unittest discover -s bp-helper/proxy/test -v"""

import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import lolalytics_proxy as proxy  # noqa: E402

FIXTURE = os.path.join(os.path.dirname(__file__), 'fixtures', 'garen_top_vs_jungle.html')


class ParseTest(unittest.TestCase):
    def setUp(self):
        with open(FIXTURE, encoding='utf-8') as f:
            self.data = proxy.parse_counters(f.read())

    def test_patch(self):
        self.assertEqual(self.data['patch'], '16.23')

    def test_rows(self):
        rows = {r['key']: r for r in self.data['rows']}
        self.assertEqual(set(rows), {'skarner', 'leesin', 'qiyana'})
        self.assertEqual(rows['leesin']['name'], 'Lee Sin')
        self.assertAlmostEqual(rows['skarner']['wr'], 0.473)
        self.assertAlmostEqual(rows['skarner']['expected'], 0.4785)
        self.assertEqual(rows['qiyana']['games'], 3067)
        self.assertEqual(rows['leesin']['games'], 5746)

    def test_empty_page(self):
        self.assertEqual(proxy.parse_counters('<html></html>')['rows'], [])

    def test_links_with_query_string(self):
        # 回归：部分页面的卡片链接带 ?vslane=...，曾因正则只认 build/" 而被整批漏掉
        path = os.path.join(os.path.dirname(__file__), 'fixtures', 'jinx_bottom_vs_top.html')
        with open(path, encoding='utf-8') as f:
            rows = {r['key']: r for r in proxy.parse_counters(f.read())['rows']}
        self.assertEqual(set(rows), {'chogath', 'malphite'})
        self.assertEqual(rows['chogath']['name'], "Cho'Gath")
        self.assertEqual(rows['malphite']['games'], 5568)


class FakeFetcher(proxy.Fetcher):
    """不联网：返回解析后的样本，用于测试 HTTP 层。"""

    def get(self, champ, lane, vslane, tier):
        with open(FIXTURE, encoding='utf-8') as f:
            data = proxy.parse_counters(f.read())
        data.update({'champ': champ, 'lane': lane, 'vslane': vslane, 'tier': tier})
        return data


class HttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.server = proxy.Server(FakeFetcher(cls.tmp.name), 47399)
        cls.server.start()
        time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()
        cls.tmp.cleanup()

    def get(self, path):
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:47399{path}', timeout=5) as r:
                return r.status, dict(r.headers), json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), json.loads(e.read())

    def test_health(self):
        code, _, body = self.get('/health')
        self.assertEqual(code, 200)
        self.assertTrue(body['ok'])

    def test_counters_has_cors(self):
        code, headers, body = self.get('/counters?champ=garen&lane=top&vslane=jungle&tier=emerald_plus')
        self.assertEqual(code, 200)
        self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*')
        self.assertEqual(len(body['rows']), 3)

    def test_rejects_bad_params(self):
        for q in ['champ=../x&lane=top&vslane=jungle', 'champ=garen&lane=mid&vslane=jungle',
                  'champ=garen&lane=top&vslane=jungle&tier=gold']:
            self.assertEqual(self.get(f'/counters?{q}')[0], 400, q)


class NoDataFetcher(proxy.Fetcher):
    def get(self, champ, lane, vslane, tier):
        raise proxy.NoData('no rows')


class NoDataHttpTest(unittest.TestCase):
    def test_no_data_is_404_not_502(self):
        with tempfile.TemporaryDirectory() as d:
            server = proxy.Server(NoDataFetcher(d), 47396)
            server.start()
            try:
                with self.assertRaises(urllib.error.HTTPError) as cm:
                    urllib.request.urlopen('http://127.0.0.1:47396/counters?champ=camille&lane=middle&vslane=top', timeout=5)
                self.assertEqual(cm.exception.code, 404)
                self.assertEqual(json.loads(cm.exception.read()), {'error': 'no data'})
            finally:
                server.stop()


class CacheTest(unittest.TestCase):
    def test_disk_cache_hit_skips_network(self):
        with tempfile.TemporaryDirectory() as d:
            f = proxy.Fetcher(d)
            path = f._cache_path('garen', 'top', 'jungle', 'emerald_plus')
            with open(path, 'w', encoding='utf-8') as fp:
                json.dump({'rows': [{'key': 'x'}], 'patch': '1'}, fp)
            # 命中缓存时不会联网（这里也没有网络桩，联网就会失败或很慢）
            self.assertEqual(f.get('garen', 'top', 'jungle', 'emerald_plus')['rows'][0]['key'], 'x')


if __name__ == '__main__':
    unittest.main()


class AppStateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.opened = []
        self.state = proxy.AppState(1, os.path.join(self.tmp.name, 's.json'), opener=self.opened.append)

    def tearDown(self):
        self.tmp.cleanup()

    def test_opens_once_per_champ_select(self):
        self.state.report({'session': {'a': 1}})
        self.state.report({'session': {'a': 2}})
        self.assertEqual(len(self.opened), 1)
        self.state.report({'session': None})  # 选人结束
        self.state.report({'session': {'a': 3}})  # 下一局
        self.assertEqual(len(self.opened), 2)

    def test_no_open_when_window_alive(self):
        self.state.snapshot()  # 窗口刚轮询过
        self.state.report({'session': {'a': 1}})
        self.assertEqual(self.opened, [])

    def test_snapshot_and_seed_settings(self):
        self.assertIsNone(self.state.snapshot()['pluginAgo'])
        self.state.report({'session': None, 'pool': {'top': [86]}, 'tier': 'diamond_plus'})
        snap = self.state.snapshot()
        self.assertIsNone(snap['session'])
        self.assertLess(snap['pluginAgo'], 1)
        self.assertEqual(self.state.load_settings(), {'pool': {'top': [86]}, 'tier': 'diamond_plus'})
        # 已有设置时不再被插件覆盖
        self.state.report({'session': None, 'pool': {'top': [1]}})
        self.assertEqual(self.state.load_settings()['pool'], {'top': [86]})

    def test_opens_once_for_new_game_report(self):
        now_ms = time.time() * 1000
        done = lambda gid, at=now_ms: {'session': None, 'jobs': {'history': {'status': 'done', 'newGame': gid, 'at': at}}}  # noqa: E731
        self.state.report(done(0))
        self.assertEqual(self.opened, [])
        self.state.report(done(42))
        self.state.report(done(42))  # 同一局只弹一次
        self.assertEqual(len(self.opened), 1)
        self.state.report(done(43, now_ms - 3600 * 1000))  # 一小时前的结果不弹
        self.assertEqual(len(self.opened), 1)
        self.state.snapshot()  # 窗口开着：不再弹
        self.state.report(done(44))
        self.assertEqual(len(self.opened), 1)

    def test_no_report_popup_during_select(self):
        self.state.report({'session': {'a': 1}})
        self.state.report({'session': {'a': 1}, 'jobs': {'history': {'status': 'done', 'newGame': 7, 'at': time.time() * 1000}}})
        self.assertEqual(len(self.opened), 1)  # 只有选人那一次

    def test_scout_passthrough(self):
        # 加载界面：插件上报的对手分析原样交给窗口，且不会触发弹窗
        scout = {'gameId': 7, 'status': 'loading', 'players': []}
        self.state.report({'session': None, 'scout': scout})
        self.assertEqual(self.state.snapshot()['scout'], scout)
        self.assertEqual(self.opened, [])
        self.state.report({'session': {'a': 1}})  # 下一局选人：插件不再带 scout
        self.assertIsNone(self.state.snapshot()['scout'])


class AppHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.plugin = os.path.join(cls.tmp.name, 'plugin.js')
        with open(cls.plugin, 'w', encoding='utf-8') as f:
            f.write('export const X = 1;')
        cls.opened = []
        cls.state = proxy.AppState(47398, os.path.join(cls.tmp.name, 's.json'), opener=cls.opened.append)
        cls.server = proxy.Server(FakeFetcher(cls.tmp.name), 47398, cls.state, cls.plugin,
                                  FakeOpgg(), os.path.join(cls.tmp.name, 'store'))
        cls.server.start()
        time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()
        cls.tmp.cleanup()

    def req(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        r = urllib.request.Request(f'http://127.0.0.1:47398{path}', data=data, headers={'Content-Type': 'text/plain'})
        with urllib.request.urlopen(r, timeout=5) as res:
            raw = res.read()
            return res.status, dict(res.headers), raw

    def test_session_roundtrip_and_cors(self):
        # 其他用例轮询过 /session（相当于窗口开着），这里还原成"窗口没开、不在选人"
        self.state.page_at = 0.0
        self.state.session = None
        self.state.opened_this_select = False
        self.opened.clear()
        code, headers, _ = self.req('/session', {'session': {'localPlayerCellId': 3}, 'version': 't'})
        self.assertEqual(code, 200)
        self.assertEqual(headers.get('Access-Control-Allow-Origin'), '*')
        snap = json.loads(self.req('/session')[2])
        self.assertEqual(snap['session'], {'localPlayerCellId': 3})
        self.assertEqual(self.opened, [47398])

    def test_settings_roundtrip(self):
        self.req('/settings', {'pool': {'top': [31]}, 'tier': 'master_plus'})
        self.assertEqual(json.loads(self.req('/settings')[2]), {'pool': {'top': [31]}, 'tier': 'master_plus'})

    def test_static_files(self):
        code, headers, body = self.req('/')
        self.assertIn('text/html', headers['Content-Type'])
        self.assertIn(b'/app.js', body)
        self.assertIn(b'P.renderBody', self.req('/app.js')[2])
        self.assertEqual(self.req('/plugin.js')[2], b'export const X = 1;')

    def test_bad_post(self):
        r = urllib.request.Request('http://127.0.0.1:47398/session', data=b'not json')
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(r, timeout=5)
        self.assertEqual(cm.exception.code, 400)

    def code(self, path, body=None):
        try:
            return self.req(path, body)[0]
        except urllib.error.HTTPError as e:
            return e.code

    def test_store_roundtrip_and_key_check(self):
        self.assertIsNone(json.loads(self.req('/store?key=history_abc')[2]))  # 没存过
        self.req('/store?key=history_abc', {'games': [1, 2]})
        self.assertEqual(json.loads(self.req('/store?key=history_abc')[2]), {'games': [1, 2]})
        for key in ['', '../x', '..', 'a/b', 'a%5Cb', 'x' * 101]:
            self.assertEqual(self.code(f'/store?key={key}'), 400, key)
            self.assertEqual(self.code(f'/store?key={key}', {'a': 1}), 400, key)

    def test_jobs_handed_to_plugin_once(self):
        self.assertEqual(self.code('/jobs', {'type': 'rm -rf'}), 400)
        self.req('/jobs', {'type': 'history'})
        self.req('/jobs', {'type': 'bench', 'champ': 64, 'pos': 'jungle'})
        self.req('/jobs', {'type': 'bench', 'champ': 11, 'pos': 'jungle'})  # 同类型只留最新
        snap = json.loads(self.req('/session')[2])
        self.assertEqual(snap['jobs']['history']['status'], 'queued')
        jobs = json.loads(self.req('/session', {'session': None, 'jobs': {'history': {'status': 'old'}}})[2])['jobs']
        self.assertEqual(sorted(j['type'] for j in jobs), ['bench', 'history'])
        self.assertEqual(next(j for j in jobs if j['type'] == 'bench')['champ'], 11)
        # 插件取走前上报的旧状态不覆盖 queued；取走后插件的进度照常显示
        self.assertEqual(json.loads(self.req('/session')[2])['jobs']['history']['status'], 'queued')
        again = json.loads(self.req('/session', {'session': None, 'jobs': {'history': {'status': 'running', 'done': 3}}})[2])
        self.assertEqual(again['jobs'], [])
        self.assertEqual(json.loads(self.req('/session')[2])['jobs']['history'], {'status': 'running', 'done': 3})

    def test_me_passthrough(self):
        self.req('/session', {'session': None, 'me': {'puuid': 'p1', 'name': 'A#1'}})
        self.assertEqual(json.loads(self.req('/session')[2])['me'], {'puuid': 'p1', 'name': 'A#1'})

    def test_kr(self):
        body = json.loads(self.req('/kr?champ=64')[2])
        self.assertEqual(body, {'champ': 64, 'region': 'KR'})
        self.assertEqual(json.loads(self.req('/kr?champ=64&region=oce')[2])['region'], 'OCE')
        for q in ['champ=abc', 'champ=64&region=CN', 'champ=12345']:
            self.assertEqual(self.code(f'/kr?{q}'), 400, q)
        self.assertEqual(self.code('/kr?champ=999'), 502)


class FakeOpgg:
    def benchmark(self, champ, region='KR'):
        if champ == 999:
            raise RuntimeError('OP.GG 没有英雄 999')
        return {'champ': champ, 'region': region}
