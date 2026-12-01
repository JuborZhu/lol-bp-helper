"""运行：python -m unittest discover -s bp-helper/proxy/test -v"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import opgg  # noqa: E402

BOARD = '''class LolListChampionLeaderboard: leaderboard
class Leaderboard: rank,summoner,most_champion_stat
class Summoner: game_name,tagline,league_stats
class LeagueStat: tier_info,game_type
class TierInfo: tier,lp
class MostChampionStat: play,win,kill,death,assist,minion_kill,neutral_minion_kill,gold_earned,game_length_second

LolListChampionLeaderboard([Leaderboard(1,Summoner("Askeladd","fan",[LeagueStat(TierInfo("EMERALD",22),"FLEXRANKED"),\
LeagueStat(TierInfo("MASTER",246),"SOLORANKED")]),MostChampionStat(10,6,80,50,70,30,1600,120000,18000)),\
Leaderboard(2,Summoner("\\uad75\\uace0 \\"q\\"","6974",[]),MostChampionStat(5,2,1,2,3,4,5,6,7))])'''

MATCHES = '''class LolListSummonerMatches: data
class Data: game_history
class GameHistory: id,created_at,game_type,game_length_second,participants,teams
class Participant: champion_id,team_key,position,items,rune,spells,stats
class Rune: primary_rune_id
class Stats: kill,death,assist,minion_kill,neutral_minion_kill,neutral_minion_kill_enemy_jungle,gold_earned,result
class Team: key,game_stat
class GameStat: is_win,champion_kill,dragon_kill

LolListSummonerMatches(Data([\
GameHistory("g1","2026-11-15T00:54:14+09:00","SOLORANKED",1636,[Participant(64,"BLUE","JUNGLE",[3190,0,2524],\
Rune(8010),[11,4],Stats(5,10,7,27,162,null,11909,"LOSE"))],[Team("BLUE",GameStat(false,29,0)),Team("RED",GameStat(true,30,3))]),\
GameHistory("g2","2026-11-15T00:00:00+09:00","SOLORANKED",228,[Participant(64,"RED","JUNGLE",[],Rune(8010),[11,4],\
Stats(0,0,0,0,0,0,500,"LOSE"))],[]),\
GameHistory("g3","2026-11-15T00:00:00+09:00","ARAM",1200,[Participant(64,"RED","NONE",[],Rune(8010),[4,32],\
Stats(0,0,0,0,0,0,500,"WIN"))],[]),\
GameHistory("g4","2026-11-15T00:00:00+09:00","SOLORANKED",1500,[Participant(121,"RED","JUNGLE",[],Rune(8010),[11,4],\
Stats(1,1,1,1,1,1,500,"WIN"))],[Team("RED",GameStat(true,20,2))])]))'''


class ParseTest(unittest.TestCase):
    def test_nested_classes_strings_null_bool(self):
        data = opgg.parse_text(MATCHES)
        games = data['data']['game_history']
        self.assertEqual(len(games), 4)
        g = games[0]
        self.assertEqual(g['id'], 'g1')
        self.assertEqual(g['participants'][0]['stats']['neutral_minion_kill_enemy_jungle'], None)
        self.assertEqual(g['participants'][0]['rune'], {'primary_rune_id': 8010})
        self.assertIs(g['teams'][1]['game_stat']['is_win'], True)

    def test_unicode_and_escaped_quotes(self):
        board = opgg.parse_text(BOARD)['leaderboard']
        self.assertEqual(board[1]['summoner']['game_name'], '굵고 "q"')
        self.assertEqual(board[1]['summoner']['league_stats'], [])

    def test_floats_negative_empty(self):
        text = 'class A: x,y,z\n\nA(-1.5,[],2e3)'
        self.assertEqual(opgg.parse_text(text), {'x': -1.5, 'y': [], 'z': 2000.0})

    def test_garbage_raises(self):
        for text in ['class A: x\n\nA(1', 'class A: x\n\nA(1) trailing', 'class A: x\n\nA(1 2)']:
            with self.assertRaises(opgg.McpError, msg=text):
                opgg.parse_text(text)

    def test_champion_key(self):
        cases = {"Kai'Sa": 'KAISA', 'Nunu & Willump': 'NUNU_WILLUMP', 'Dr. Mundo': 'DR_MUNDO', 'Lee Sin': 'LEE_SIN',
                 'Jarvan IV': 'JARVAN_IV', "K'Sante": 'KSANTE', 'Wukong': 'WUKONG', 'LeBlanc': 'LEBLANC',
                 'Renata Glasc': 'RENATA_GLASC'}
        for name, key in cases.items():
            self.assertEqual(opgg.champion_key(name), key)


class FakePost:
    """模拟 MCP 服务：按工具名返回文本；可模拟会话过期。"""

    def __init__(self, expire_once=False):
        self.calls = []
        self.expire_once = expire_once

    def __call__(self, body, headers):
        method = body['method']
        self.calls.append((method, body['params'].get('name'), headers.get('Mcp-Session-Id')))
        if method == 'initialize':
            return 200, {'mcp-session-id': f's{len(self.calls)}'}, {'result': {}}
        if self.expire_once:
            self.expire_once = False
            return 404, {}, {}
        name = body['params']['name']
        args = body['params']['arguments']
        assert args['client_app'] == opgg.CLIENT_APP
        if name == 'lol_list_champions':
            text = ('class LolListChampions: data\nclass Data: champions\nclass Champion: champion_id,name\n\n'
                    'LolListChampions(Data([Champion(64,"Lee Sin"),Champion(145,"Kai\'Sa")]))')
        elif name == 'lol_list_champion_leaderboard':
            assert args['champion'] == 'LEE_SIN'
            text = BOARD
        elif name == 'lol_list_summoner_matches':
            if args['game_name'] != 'Askeladd':
                return 200, {}, {'result': {'isError': True, 'content': [{'type': 'text', 'text': 'not found'}]}}
            text = MATCHES
        else:
            raise AssertionError(name)
        content = [{'type': 'text', 'text': text}, {'type': 'text', 'text': 'OP.GG page: https://www.op.gg/x'}]
        return 200, {}, {'result': {'content': content}}


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_benchmark(self):
        post = FakePost()
        c = opgg.OpggClient(self.tmp.name, post)
        b = c.benchmark(64)
        self.assertEqual(b['key'], 'LEE_SIN')
        p = b['players'][0]
        self.assertEqual((p['name'], p['tag'], p['tier'], p['lp']), ('Askeladd', 'fan', 'MASTER', 246))  # 单排段位优先
        self.assertEqual((p['play'], p['win'], p['cs'], p['secs']), (10, 6, 1630, 18000))
        # 只留本英雄、≥10 分钟的排位局；另一名玩家查询失败不影响
        self.assertEqual([g['id'] for g in b['games']], ['g1'])
        g = b['games'][0]
        self.assertEqual((g['k'], g['d'], g['a'], g['cs'], g['win'], g['pos']), (5, 10, 7, 189, False, 'JUNGLE'))
        self.assertEqual((g['teamKills'], g['items'], g['keystone'], g['player']), (29, [3190, 2524], 8010, 1))
        # 第二次走磁盘缓存，不再请求
        n = len(post.calls)
        self.assertEqual(c.benchmark(64), b)
        self.assertEqual(len(post.calls), n)

    def test_unknown_champion(self):
        c = opgg.OpggClient(self.tmp.name, FakePost())
        with self.assertRaises(opgg.McpError):
            c.benchmark(1)

    def test_session_renewed_when_expired(self):
        post = FakePost(expire_once=True)
        c = opgg.OpggClient(self.tmp.name, post)
        self.assertEqual(c.champion_keys(), {'64': 'LEE_SIN', '145': 'KAISA'})
        methods = [m for m, _, _ in post.calls]
        self.assertEqual(methods, ['initialize', 'tools/call', 'initialize', 'tools/call'])
        self.assertEqual(post.calls[-1][2], 's3')  # 用新会话重试


class DecodeTest(unittest.TestCase):
    def test_json_and_sse(self):
        self.assertEqual(opgg._decode_body('{"a":1}'), {'a': 1})
        self.assertEqual(opgg._decode_body('event: message\ndata: {"a":2}\n\n'), {'a': 2})
        self.assertEqual(opgg._decode_body(''), {})


if __name__ == '__main__':
    unittest.main()
