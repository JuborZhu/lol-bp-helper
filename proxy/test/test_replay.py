"""运行：python -m unittest discover -s bp-helper/proxy/test -v"""

import json
import os
import sys
import tempfile
import time
import unittest
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import lolalytics_proxy as proxy  # noqa: E402
import replay  # noqa: E402


def write(path, text, newline='\r\n'):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(text.replace('\n', newline))


def read(path):
    with open(path, encoding='utf-8', newline='') as f:
        return f.read()


class GameCfgTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_find_global_and_cn_layouts(self):
        # 国际服：安装目录\Config\game.cfg；国服：客户端在 LeagueClient，游戏在旁边的 Game
        glob = os.path.join(self.root, 'Riot Games', 'League of Legends')
        write(os.path.join(glob, 'Config', 'game.cfg'), '[General]\n')
        cn = os.path.join(self.root, '英雄联盟')
        write(os.path.join(cn, 'Game', 'Config', 'game.cfg'), '[General]\n')
        found = replay.find_game_cfgs([glob, os.path.join(cn, 'LeagueClient'), '', glob])
        self.assertEqual(found, [os.path.normpath(os.path.join(glob, 'Config', 'game.cfg')),
                                 os.path.normpath(os.path.join(cn, 'Game', 'Config', 'game.cfg'))])
        self.assertEqual(replay.find_game_cfgs([os.path.join(self.root, 'nothing')]), [])

    def test_enable_adds_key_to_general_keeps_rest_and_backs_up(self):
        path = os.path.join(self.root, 'game.cfg')
        original = '[General]\nWindowMode=2\nCfgVersion=1\n[HUD]\nEnableReplayApi=0\nScale=1\n'
        write(path, original)
        self.assertFalse(replay.replay_api_enabled(path))  # [HUD] 里的不算
        self.assertTrue(replay.enable_replay_api(path))
        text = read(path)
        self.assertIn('\r\n', text)  # 保留原来的换行
        self.assertEqual(text.replace('\r\n', '\n'),
                         '[General]\nWindowMode=2\nCfgVersion=1\nEnableReplayApi=1\n[HUD]\nEnableReplayApi=0\nScale=1\n')
        self.assertTrue(replay.replay_api_enabled(path))
        self.assertEqual(read(path + '.bph-bak'), original.replace('\n', '\r\n'))
        self.assertFalse(replay.enable_replay_api(path))  # 已经开了：不再改

    def test_enable_replaces_zero_and_handles_missing_section(self):
        a = os.path.join(self.root, 'a.cfg')
        write(a, '[General]\nEnableReplayApi=0\nX=1\n', '\n')
        replay.enable_replay_api(a)
        self.assertEqual(read(a), '[General]\nEnableReplayApi=1\nX=1\n')
        b = os.path.join(self.root, 'b.cfg')
        write(b, '[HUD]\nScale=1\n', '\n')
        replay.enable_replay_api(b)
        self.assertEqual(read(b), '[HUD]\nScale=1\n[General]\nEnableReplayApi=1\n')
        self.assertFalse(replay.replay_api_enabled(os.path.join(self.root, 'missing.cfg')))


class SeekerTest(unittest.TestCase):
    def test_waits_for_matching_replay_then_seeks(self):
        answers = [OSError('not running'), {'length': 3000}, {'length': 0}, {'length': 1800.5}]
        posts = []

        def get():
            a = answers.pop(0)
            if isinstance(a, Exception):
                raise a
            return a

        s = replay.Seeker(get=get, post=lambda b: posts.append(b) or {}, sleep=lambda _: None)
        s.start(432, secs=1790, background=False)  # 3000 秒的是别的回放；0 = 还在加载
        self.assertEqual(posts, [{'time': 432 - replay.SEEK_BEFORE, 'paused': False}])
        self.assertEqual(s.status['status'], 'done')
        self.assertEqual(answers, [])

    def test_timeout_and_clamp(self):
        s = replay.Seeker(get=lambda: None, post=lambda b: {}, sleep=lambda _: None, timeout=4)
        s.start(5, background=False)
        self.assertEqual(s.status['status'], 'timeout')
        posts = []
        s2 = replay.Seeker(get=lambda: {'length': 100}, post=posts.append, sleep=lambda _: None)
        s2.start(5, background=False)  # 不知道对局时长时不校验长度；时间不会小于 0
        self.assertEqual(posts, [{'time': 0, 'paused': False}])

    def test_new_start_cancels_old(self):
        s = replay.Seeker(get=lambda: None, post=lambda b: {}, sleep=lambda _: time.sleep(0.01), timeout=60)
        s.start(100)
        s.start(200)
        time.sleep(0.05)
        self.assertEqual(s.status['t'], 200)
        s.gen += 1  # 让后台线程退出


class FakeSeeker:
    def __init__(self):
        self.started = []
        self.status = None

    def start(self, t, secs=None):
        self.started.append((t, secs))
        self.status = {'status': 'waiting', 't': t}


class ReplayHttpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.cfg = os.path.join(cls.tmp.name, 'Config', 'game.cfg')
        write(cls.cfg, '[General]\nWindowMode=2\n')
        cls.seeker = FakeSeeker()
        cls.state = proxy.AppState(47397, os.path.join(cls.tmp.name, 's.json'), opener=lambda p: None,
                                   seeker=cls.seeker, cfg_finder=lambda: replay.find_game_cfgs([cls.state.install_dir]))
        cls.server = proxy.Server(None, 47397, cls.state, os.path.join(cls.tmp.name, 'p.js'), None, os.path.join(cls.tmp.name, 'store'))
        cls.server.start()
        time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()
        cls.tmp.cleanup()

    def req(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        r = urllib.request.Request(f'http://127.0.0.1:47397{path}', data=data, headers={'Content-Type': 'text/plain'})
        with urllib.request.urlopen(r, timeout=10) as res:
            return json.loads(res.read())

    def test_replay_api_status_and_enable(self):
        self.assertEqual(self.req('/replay-api'), {'found': [], 'enabled': False, 'error': ''})
        self.req('/session', {'session': None, 'installDir': self.tmp.name})  # 插件上报安装目录
        st = self.req('/replay-api')
        self.assertEqual(st['found'], [os.path.normpath(self.cfg)])
        self.assertFalse(st['enabled'])
        self.assertTrue(self.req('/replay-api', {'enable': True})['enabled'])
        self.assertIn('EnableReplayApi=1', read(self.cfg))

    def test_replay_job_starts_seeker_and_reports(self):
        self.req('/jobs', {'type': 'replay', 'gameId': 1, 't': 432, 'secs': 1790, 'seek': True})
        self.req('/jobs', {'type': 'replay', 'gameId': 2, 't': 100, 'seek': False})  # 不跳转：不启动
        self.assertEqual(self.seeker.started, [(432.0, 1790.0)])
        self.assertEqual(self.req('/session')['replaySeek'], {'status': 'waiting', 't': 432})


if __name__ == '__main__':
    unittest.main()
