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
import mayhem  # noqa: E402

TIP_CRIT = "【<font color='#F0C200'>?</font>】可产生<crit>暴击</crit>。<br><br>获得<crit>25%暴击几率</crit>。<br><rules>已造成的伤害：?</rules>"


def aug(id_, name, tier=1, perf=80.0, pop=1.0, rarity=4, tip=''):
    return {'id': id_, 'tier': tier, 'performance': perf, 'popular': pop, 'name': name, 'key': f'K{id_}',
            'largeIcon': f'https://x/{id_}_l.png', 'smallIcon': f'https://x/{id_}.png', 'rarity': rarity,
            'desc': '', 'tooltip': tip}


SAMPLE = [
    aug(3123, '珠光手镯', tier=0, perf=77.01, pop=3.61, tip=TIP_CRIT),
    aug(1048, '珠光护手', tier=0, perf=83.3, pop=2.97, rarity=8),
    aug(1996, '升级：耀光', tier=0, perf=85.34, pop=2.76),
    aug(1060, '海洋龙魂', tier=3, perf=81.78, pop=0.22),
    aug(2031, '夺金', tier=3, perf=84.15, pop=0.19),
    aug(1039, '冷门海克斯', tier=5, perf=170, pop=0),
    {'id': 2002, 'tier': 5, 'performance': 170, 'popular': 0, 'name': None},  # OP.GG 里有些没名字
]


def page_with(data):
    """仿 OP.GG 页面：RSC 数据是 JS 字符串字面量，分几段推送，数据数组在其中一段里。"""
    chunk = '70:["$","$L71",null,{"data":' + json.dumps(data, ensure_ascii=False) + '}]\n'
    other = '5:[["$","$L58",null,{"main":"modes","sub":"aram_mayhem"}]]\n'
    push = lambda s: f'<script>self.__next_f.push([1,{json.dumps(s, ensure_ascii=False)}])</script>'  # noqa: E731
    return f'<html><body>{push(other)}{push(chunk[:40])}{push(chunk[40:])}</body></html>'


def line(text, x, y, w=120, h=30):
    return {'text': text, 'x': x, 'y': y, 'w': w, 'h': h}


class ParseTest(unittest.TestCase):
    def test_parse_augments(self):
        out = mayhem.parse_augments(page_with(SAMPLE))
        self.assertEqual([a['id'] for a in out], [1996, 1048, 3123, 2031, 1060, 1039])  # 评级 → 表现分；没评级的最后
        a = next(a for a in out if a['id'] == 3123)
        self.assertEqual(a['name'], '珠光手镯')
        self.assertEqual((a['tier'], a['perf'], a['pop'], a['rarity']), (0, 77.01, 3.61, 4))
        self.assertEqual(a['icon'], 'https://x/3123.png')
        self.assertIn('<crit>', a['tip'])

    def test_no_data(self):
        with self.assertRaises(mayhem.NoAugments):
            mayhem.parse_augments('<html></html>')
        # 页面里有别的 data 数组（不是海克斯的）也不算
        with self.assertRaises(mayhem.NoAugments):
            mayhem.parse_augments(page_with([{'id': 1, 'name': 'x'}]))

    def test_reliable(self):
        out = {a['id']: a for a in mayhem.parse_augments(page_with(SAMPLE))}
        self.assertTrue(mayhem.reliable(out[2031]))
        self.assertFalse(mayhem.reliable(out[1039]))


class SourceTest(unittest.TestCase):
    def test_cache_and_slug_check(self):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            src = mayhem.AugmentSource(d, fetch=lambda url: calls.append(url) or page_with(SAMPLE))
            a = src.get(81, 'ezreal')
            b = src.get(81, 'ezreal')
            self.assertEqual(a, b)
            self.assertEqual(calls, ['https://op.gg/zh-cn/lol/modes/aram-mayhem/ezreal/augments'])
            with self.assertRaises(ValueError):
                src.get(81, '../x')


class MatchTest(unittest.TestCase):
    def setUp(self):
        self.augs = mayhem.parse_augments(page_with(SAMPLE))

    def name(self, text):
        a, _ = mayhem.match_name(text, self.augs)
        return a and a['name']

    def test_ocr_spacing_and_punct(self):
        self.assertEqual(self.name('珠 光 手 镯'), '珠光手镯')
        self.assertEqual(self.name('升 级 : 耀 光'), '升级：耀光')

    def test_misread_char_prefers_closest(self):
        # 回归：Windows OCR 把"镯"认成"躅"，曾被匹配成字形相近的"珠光护手"
        self.assertEqual(self.name('珠 光 手 躅'), '珠光手镯')

    def test_dropped_last_char(self):
        # Windows OCR 有时把最后一个生僻字整个漏掉："珠光手" 和 珠光护手 / 珠光手镯 一样像，按开头判给珠光手镯
        self.assertEqual(self.name('珠 光 手'), '珠光手镯')

    def test_ambiguous_returns_none(self):
        augs = mayhem.parse_augments(page_with([aug(1, '甲乙丙丁'), aug(2, '甲乙丙戊')]))
        self.assertEqual(mayhem.match_name('甲乙丙己', augs), (None, 0.0))

    def test_two_char_names_need_exact(self):
        self.assertEqual(self.name('夺 金'), '夺金')
        self.assertIsNone(self.name('夺命'))

    def test_unrelated_text(self):
        self.assertIsNone(self.name('获得一些效果和属性加成'))
        self.assertIsNone(self.name('x'))

    def test_find_offers_same_row(self):
        lines = [line('升 级 : 耀 光', 900, 400), line('珠 光 手 躅', 100, 405), line('海 洋 龙 魂', 500, 398),
                 line('获 得 2 5 % 暴 击 几 率', 100, 460), line('夺 金', 300, 900)]  # 夺金在别的行，单独一个不算
        offers = mayhem.find_offers(lines, self.augs, 1000)
        self.assertEqual([o['aug']['name'] for o in offers], ['珠光手镯', '海洋龙魂', '升级：耀光'])

    def test_find_offers_needs_two(self):
        self.assertEqual(mayhem.find_offers([line('夺金', 100, 100)], self.augs, 1000), [])

    def test_match_any_name_variant(self):
        merged = [{**mayhem.as_merged(a), 'names': [a['name'], '国服叫法']} for a in mayhem.parse_augments(page_with(SAMPLE))]
        a, s = mayhem.match_name('国 服 叫 法', merged[:1])
        self.assertEqual((a['id'], s), (merged[0]['id'], 1.0))

    def test_four_cards(self):
        lines = [line('海洋龙魂', 100, 400), line('珠光手镯', 500, 400), line('升级：耀光', 900, 400), line('夺金', 1300, 400)]
        self.assertEqual(len(mayhem.find_offers(lines, self.augs, 1000)), 4)

    def test_rank_by_cn_win_rate(self):
        def cn(id_, score, low=False):
            return {'id': id_, 'name': f'海克斯{id_}', 'names': [f'海克斯{id_}'], 'score': score, 'delta': score - 0.5,
                    'low': low, 'games': 5000, 'op': 0, 'perf': 99, 'tier': 'S', 'rarity': 'gold'}
        offers = [{'aug': cn(1, 0.51)}, {'aug': cn(2, 0.55)}, {'aug': cn(3, 0.60, low=True)}]
        ranked = mayhem.rank_offers(offers)
        self.assertEqual([o['rank'] for o in ranked], [2, 1, 3])  # 样本少的即使胜率高也排后面
        self.assertEqual(mayhem.label_text(ranked[1]), '★ 推荐 · 55.0%')
        self.assertEqual(mayhem.label_text(ranked[2]), '第3 · 60.0% 样本少')

    def test_rank_offers(self):
        lines = [line('海洋龙魂', 100, 400), line('珠光手镯', 500, 400), line('冷门海克斯', 900, 400)]
        ranked = mayhem.rank_offers(mayhem.find_offers(lines, self.augs, 1000))
        self.assertEqual([o['name'] for o in ranked], ['海洋龙魂', '珠光手镯', '冷门海克斯'])  # 屏幕顺序不变
        self.assertEqual([o['rank'] for o in ranked], [2, 1, 3])
        self.assertEqual([o['best'] for o in ranked], [False, True, False])
        self.assertTrue(ranked[2]['low'])
        self.assertEqual(mayhem.label_text(ranked[1]), '★ 推荐 · T0')
        self.assertEqual(mayhem.label_text(ranked[2]), '第3 · 数据少')
        self.assertNotIn('珠光', mayhem.label_text(ranked[1]))  # 提示里不能有名字（否则会被下一次截图认出来）


class FakeSource:
    def __init__(self, fail=False):
        self.fail = fail
        self.calls = []

    def get(self, champ, slug):
        self.calls.append((champ, slug))
        if self.fail:
            raise OSError('offline')
        return {'augments': mayhem.parse_augments(page_with(SAMPLE))}


class FakeOverlay:
    def __init__(self):
        self.shown = []
        self.hidden = 0
        self.calls = []

    def show(self, labels):
        self.shown.append(labels)

    def hide(self):
        self.hidden += 1

    def arm(self):
        self.calls.append('arm')

    def off(self):
        self.calls.append('off')


GAME = {'gameId': 7, 'mapId': 12, 'championId': 81, 'alias': 'ezreal'}
SHOT = {'path': 'shot.bmp', 'scale': 0.5, 'left': 100, 'top': 50, 'w': 1600, 'h': 900,
        'win': (0, 0, 3600, 2000), 'crop': (0.08, 0.12, 0.92, 0.80), 'fp': 'x'}


class FakeCapture:
    """记下每次截的区域；window() 给游戏窗口大小（标题条按窗口大小记）。"""

    def __init__(self, fps=None):
        self.regions = []
        self.fps = list(fps or [])

    def window(self):
        return SHOT['win']

    def __call__(self, region=None):
        self.regions.append(region)
        fp = self.fps.pop(0) if len(self.fps) > 1 else (self.fps[0] if self.fps else f'fp{len(self.regions)}')
        return {**SHOT, 'fp': fp}


class WatcherTest(unittest.TestCase):
    def wait(self, cond, secs=3):
        end = time.time() + secs
        while time.time() < end:
            if cond():
                return True
            time.sleep(0.02)
        return False

    def make(self, screens, source=None, capture=None):
        self.screens = list(screens)
        self.overlay = FakeOverlay()

        def ocr(path):
            return self.screens.pop(0) if len(self.screens) > 1 else self.screens[0]

        self.ocr_calls = 0

        def counting(path):
            self.ocr_calls += 1
            return ocr(path)

        return mayhem.Watcher(source or FakeSource(), capture or FakeCapture(), counting, self.overlay, interval=0.02,
                              fast=0.02, slow=0.02)

    def test_detects_offers_and_hides_after(self):
        offer = [line('海洋龙魂', 100, 400, 200, 40), line('珠光手镯', 700, 400, 200, 40), line('夺金', 1300, 400, 80, 40)]
        w = self.make([offer, offer, [], [], []])
        w.update(GAME)
        self.assertTrue(self.wait(lambda: self.overlay.shown and self.overlay.hidden))
        st = w.status
        self.assertEqual(st['gameId'], 7)
        self.assertEqual([[o['name'] for o in h] for h in st['history']], [['海洋龙魂', '珠光手镯', '夺金']])  # 同一组只记一次
        self.assertEqual(st['offers'], [])  # 三选一消失后清空
        lb = self.overlay.shown[0]
        self.assertEqual(len(lb), 3)
        # 截图坐标按缩放换回屏幕坐标：x = left + (x + w/2) / scale
        self.assertAlmostEqual(lb[1]['x'], 100 + (700 + 100) / 0.5)
        self.assertAlmostEqual(lb[1]['y'], 50 + 400 / 0.5)
        self.assertEqual([x['best'] for x in lb], [False, True, False])
        w.update(None)
        self.assertTrue(self.wait(lambda: not w.thread.is_alive()))
        self.assertEqual(w.status, {'state': 'off'})
        # 提示窗口对局一开始就挂上去（出卡时不用切出去再切回来），对局结束才整个关掉
        self.assertEqual(self.overlay.calls, ['arm', 'off'])

    def test_not_howling_abyss(self):
        w = self.make([[]])
        w.update({**GAME, 'mapId': 11})
        self.assertIsNone(w.thread)
        w.update({**GAME, 'alias': ''})
        self.assertIsNone(w.thread)

    def test_capture_error_is_reported(self):
        def capture(region=None):
            raise mayhem.CaptureError('截到的游戏画面是黑的')

        w = self.make([[]], capture=capture)
        w.update(GAME)
        self.assertTrue(self.wait(lambda: w.status.get('state') == 'blind'))
        self.assertIn('黑', w.status['error'])
        w.update(None)

    def test_source_error(self):
        src = FakeSource(fail=True)
        w = self.make([[]], source=src)
        w.update(GAME)
        self.assertTrue(self.wait(lambda: w.status.get('state') == 'error'))
        self.assertIn('海克斯数据', w.status['error'])
        w.update(None)
        self.assertTrue(self.wait(lambda: not w.thread.is_alive(), secs=3))

    def test_new_game_resets(self):
        offer = [line('海洋龙魂', 100, 400), line('珠光手镯', 700, 400)]
        w = self.make([offer])
        w.update(GAME)
        self.assertTrue(self.wait(lambda: w.status.get('history')))
        w.update({**GAME, 'gameId': 8})
        self.assertEqual(w.status['gameId'], 8)
        self.assertTrue(self.wait(lambda: w.status.get('history')))
        w.update(None)

    def test_band_after_calibration_and_fingerprint_skip(self):
        """整块认出一次后记住标题条，之后只截那一条；标题条画面指纹没变就不再认字。"""
        offer = [line('海洋龙魂', 100, 400, 200, 40), line('珠光手镯', 700, 400, 200, 40)]
        cap = FakeCapture(fps=['a', 'b', 'b', 'b'])
        w = self.make([offer], capture=cap)
        augs = [mayhem.as_merged(a) for a in mayhem.parse_augments(page_with(SAMPLE))]
        self.assertEqual(len(w.scan(augs)), 2)
        self.assertIsNone(cap.regions[0])  # 第一次整块
        band = w.calib['3600x2000']
        self.assertEqual((band[0], band[2]), (0.08, 0.92))  # 左右取满截图宽度
        # 标题在截图 y=400（缩放 0.5 → 屏幕 50 + 800 = 850），高 80：上沿留 1.2 个字高
        self.assertAlmostEqual(band[1], (850 - 1.2 * 80) / 2000)
        self.assertEqual(len(w.scan(augs)), 2)
        self.assertEqual(cap.regions[1], band)
        before = self.ocr_calls
        self.assertEqual(len(w.scan(augs)), 2)  # 指纹 b 没变：复用上一次结果
        self.assertEqual(self.ocr_calls, before)
        self.assertEqual(w.stats['skipped'], 1)

    def test_band_misses_fall_back_to_full_scan(self):
        w = self.make([[]])
        w.calib = {'3600x2000': (0.08, 0.4, 0.92, 0.5)}
        cap = w.capture
        augs = [mayhem.as_merged(a) for a in mayhem.parse_augments(page_with(SAMPLE))]
        for _ in range(mayhem.BAND_MISSES + 1):
            w.scan(augs)
        self.assertEqual(cap.regions[:mayhem.BAND_MISSES], [(0.08, 0.4, 0.92, 0.5)] * mayhem.BAND_MISSES)
        self.assertIsNone(cap.regions[mayhem.BAND_MISSES])  # 连续认不出：整块重新定位

    def test_calibration_persisted(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'calib.json')
            w = mayhem.Watcher(FakeSource(), FakeCapture(), lambda p: [line('海洋龙魂', 100, 400), line('珠光手镯', 700, 400)],
                               calib_file=path)
            w.scan([mayhem.as_merged(a) for a in mayhem.parse_augments(page_with(SAMPLE))])
            w2 = mayhem.Watcher(FakeSource(), FakeCapture(), lambda p: [], calib_file=path)
            self.assertEqual(w2.calib, w.calib)

    def test_interval_by_level(self):
        lvl = [2]
        w = mayhem.Watcher(FakeSource(), FakeCapture(), lambda p: [], level=lambda: lvl[0], interval=1.5)
        self.assertEqual(w.next_interval(now=1000), mayhem.SLOW)
        lvl[0] = 3  # 升到给海克斯的等级：快看
        self.assertEqual(w.next_interval(now=1001), mayhem.FAST)
        self.assertEqual(w.next_interval(now=1001 + mayhem.LEVEL_WINDOW + 1), mayhem.SLOW)
        lvl[0] = 8  # 一下跳过了 7 级（复活时连升）也算
        self.assertEqual(w.next_interval(now=2000), mayhem.FAST)
        self.assertEqual(w.next_interval(shown=True, now=5000), mayhem.FAST)
        lvl[0] = None  # 拿不到等级：默认间隔
        self.assertEqual(w.next_interval(now=9000), 1.5)


class FakeWatcher:
    def __init__(self):
        self.games = []

    def update(self, game):
        self.games.append(game)

    @property
    def status(self):
        return {'state': 'watching', 'offers': []}


class AppTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.watcher = FakeWatcher()
        cls.state = proxy.AppState(47397, os.path.join(cls.tmp.name, 's.json'), opener=lambda port: None, watcher=cls.watcher)
        src = mayhem.AugmentSource(os.path.join(cls.tmp.name, 'mayhem'), fetch=lambda url: page_with(SAMPLE))
        cls.server = proxy.Server(proxy.Fetcher(os.path.join(cls.tmp.name, 'l')), 47397, cls.state,
                                  os.path.join(cls.tmp.name, 'plugin.js'), None, os.path.join(cls.tmp.name, 'store'), src)
        cls.server.start()
        time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()
        cls.tmp.cleanup()

    def get(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        r = urllib.request.Request(f'http://127.0.0.1:47397{path}', data=data, headers={'Content-Type': 'text/plain'})
        try:
            with urllib.request.urlopen(r, timeout=5) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_augments_route(self):
        code, body = self.get('/mayhem/augments?champ=81&slug=ezreal')
        self.assertEqual(code, 200)
        self.assertEqual(body['champ'], 81)
        self.assertEqual(body['augments'][0]['name'], '升级：耀光')
        for q in ['champ=81&slug=Ez', 'champ=x&slug=ezreal', 'slug=ezreal']:
            self.assertEqual(self.get(f'/mayhem/augments?{q}')[0], 400, q)

    def test_report_passes_game_to_watcher(self):
        aram = {'phase': 'game', 'allies': [], 'enemies': []}
        self.get('/session', {'session': None, 'aram': aram, 'game': GAME})
        self.assertEqual(self.watcher.games[-1], GAME)
        snap = self.get('/session')[1]
        self.assertEqual(snap['aram'], aram)
        self.assertEqual(snap['game'], GAME)
        self.assertEqual(snap['ingame']['state'], 'watching')
        self.get('/session', {'session': None, 'game': 'bad'})
        self.assertIsNone(self.watcher.games[-1])

    def test_static_aram_js(self):
        with urllib.request.urlopen('http://127.0.0.1:47397/aram.js', timeout=5) as res:
            self.assertIn('javascript', res.headers['Content-Type'])
            self.assertIn(b'createAramPage', res.read())


@unittest.skipUnless(os.name == 'nt', 'Windows only')
class OcrHelpersTest(unittest.TestCase):
    def test_bmp_header(self):
        import ocr
        w, h = 3, 2
        row = (w * 3 + 3) // 4 * 4
        data = ocr.bmp_bytes(w, h, b'\x10' * (row * h))
        self.assertEqual(data[:2], b'BM')
        self.assertEqual(int.from_bytes(data[2:6], 'little'), len(data))
        self.assertEqual(int.from_bytes(data[10:14], 'little'), 54)
        self.assertEqual(int.from_bytes(data[18:22], 'little'), w)

    def test_looks_black(self):
        import ocr
        self.assertTrue(ocr.looks_black(b'\x00' * 5000))
        self.assertFalse(ocr.looks_black(b'\x00' * 2000 + b'\xff' * 3000))

    @unittest.skipIf(os.environ.get('BPH_OFFLINE') == '1', '需要 Windows OCR')
    def test_windows_ocr_roundtrip(self):
        """真跑一次 Windows OCR：画一张写着海克斯名字的 BMP，识别后能匹配上。"""
        import ocr
        try:
            from PIL import Image, ImageDraw, ImageFont
        except ImportError:
            self.skipTest('没有 Pillow')
        try:
            font = ImageFont.truetype(r'C:\Windows\Fonts\msyhbd.ttc', 30)
        except OSError:
            self.skipTest('没有微软雅黑')
        img = Image.new('RGB', (900, 200), (12, 14, 30))
        d = ImageDraw.Draw(img)
        for i, n in enumerate(['海洋龙魂', '珠光手镯', '升级：耀光']):
            d.text((40 + i * 300, 80), n, font=font, fill=(240, 230, 210))
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, 'shot.bmp')
            img.save(path)
            engine = ocr.WinOcr()
            try:
                lines = engine(path)
            except ocr.OcrError as e:
                self.skipTest(f'Windows OCR 不可用：{e}')
            finally:
                engine.close()
        offers = mayhem.find_offers(lines, mayhem.parse_augments(page_with(SAMPLE)), 200)
        self.assertEqual([o['aug']['name'] for o in offers], ['海洋龙魂', '珠光手镯', '升级：耀光'])


if __name__ == '__main__':
    unittest.main()
