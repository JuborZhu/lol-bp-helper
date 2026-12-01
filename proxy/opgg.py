"""
OP.GG 官方 MCP 接口（https://mcp-api.op.gg/mcp）：韩服本英雄绝活（英雄排行榜）与他们最近的对局。

MCP 是 JSON-RPC over HTTP：先 initialize 拿会话 id，再 tools/call。工具返回的文本是紧凑的"类 + 构造"格式：
  class Leaderboard: rank,summoner
  class Summoner: game_name,tagline

  LolListChampionLeaderboard([Leaderboard(1,Summoner("Faker","KR1")), ...])
字段顺序以 class 声明为准（不是请求时 desired_output_fields 的顺序），parse_text 把它转成普通 dict / list。

为减轻对方负担：结果在磁盘缓存 24 小时，请求串行且有最小间隔。
"""

import hashlib
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

MCP_URL = 'https://mcp-api.op.gg/mcp'
CLIENT_APP = 'BP-Helper/2.1'
CACHE_TTL = 24 * 3600
CHAMPIONS_TTL = 7 * 24 * 3600
MIN_INTERVAL = 0.4
TOP_PLAYERS = 5  # 排行榜前几名拉最近对局
MATCH_LIMIT = 20  # 每人最近多少局（接口上限 20）
MIN_GAME_SECONDS = 600  # 短于 10 分钟的（重开 / 投降）不算
MATCH_FIELDS = [
    'data.game_history[].{id,created_at,game_type,game_length_second}',
    'data.game_history[].participants[].{champion_id,team_key,position,items[],spells[]}',
    'data.game_history[].participants[].rune.{primary_rune_id}',
    'data.game_history[].participants[].stats.{kill,death,assist,gold_earned,minion_kill,neutral_minion_kill,'
    'neutral_minion_kill_enemy_jungle,total_damage_dealt_to_champions,total_damage_taken,'
    'vision_wards_bought_in_game,ward_place,result}',
    'data.game_history[].teams[].key',
    'data.game_history[].teams[].game_stat.{champion_kill,dragon_kill,rift_herald_kill,horde_kill,baron_kill}',
]

log = logging.getLogger('bp-helper-proxy')


class McpError(Exception):
    pass


# ───────────────────────── 返回文本解析 ─────────────────────────

_TOKEN = re.compile(r'\s*(?:(?P<str>"(?:[^"\\]|\\.)*")|(?P<num>-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)'
                    r'|(?P<name>[A-Za-z_][A-Za-z0-9_]*)|(?P<punct>[()\[\],]))')


def parse_text(text):
    """把 MCP 工具返回的"类 + 构造"文本解析成 dict / list。"""
    classes = {}
    lines = text.split('\n')
    i = 0
    while i < len(lines) and (lines[i].startswith('class ') or not lines[i].strip()):
        m = re.match(r'class (\w+):\s*(.*)$', lines[i])
        if m:
            classes[m.group(1)] = [f.strip() for f in m.group(2).split(',') if f.strip()]
        i += 1
    body = '\n'.join(lines[i:]).strip()
    tokens = []
    pos = 0
    while pos < len(body):
        m = _TOKEN.match(body, pos)
        if not m:
            if body[pos:].strip() == '':
                break
            raise McpError(f'无法解析 OP.GG 返回内容（位置 {pos}）：{body[pos:pos + 40]!r}')
        pos = m.end()
        kind = m.lastgroup
        tokens.append((kind, m.group(kind)))
    try:
        value, n = _parse_value(tokens, 0, classes)
    except IndexError:
        raise McpError('OP.GG 返回内容不完整') from None
    if n != len(tokens):
        raise McpError('OP.GG 返回内容末尾有多余数据')
    return value


def _parse_value(tokens, i, classes):
    kind, tok = tokens[i]
    if kind == 'str':
        return json.loads(tok), i + 1
    if kind == 'num':
        return (float(tok) if any(c in tok for c in '.eE') else int(tok)), i + 1
    if kind == 'punct' and tok == '[':
        items, i = _parse_args(tokens, i + 1, ']', classes)
        return items, i
    if kind == 'name':
        if tok in ('null', 'None'):
            return None, i + 1
        if tok in ('true', 'True'):
            return True, i + 1
        if tok in ('false', 'False'):
            return False, i + 1
        if i + 1 < len(tokens) and tokens[i + 1] == ('punct', '('):
            args, j = _parse_args(tokens, i + 2, ')', classes)
            fields = classes.get(tok)
            if fields is None:
                return args, j
            return dict(zip(fields, args)), j
    raise McpError(f'无法解析 OP.GG 返回内容：意外的 {tok!r}')


def _parse_args(tokens, i, close, classes):
    items = []
    if tokens[i] == ('punct', close):
        return items, i + 1
    while True:
        v, i = _parse_value(tokens, i, classes)
        items.append(v)
        kind, tok = tokens[i]
        if tok == close and kind == 'punct':
            return items, i + 1
        if tok != ',':
            raise McpError(f'无法解析 OP.GG 返回内容：期望 , 或 {close}，得到 {tok!r}')
        i += 1


def champion_key(name):
    """英文显示名 → 排行榜接口用的英雄键：Kai'Sa → KAISA，Nunu & Willump → NUNU_WILLUMP，Dr. Mundo → DR_MUNDO。"""
    s = re.sub(r"['.]", '', name).replace('&', ' ')
    return '_'.join(s.split()).upper()


# ───────────────────────── MCP 客户端 ─────────────────────────

class OpggClient:
    """串行、带磁盘缓存的 OP.GG MCP 客户端。post 可替换（测试用）。"""

    def __init__(self, cache_dir, post=None):
        self.cache_dir = cache_dir
        self.lock = threading.Lock()
        self.session_lock = threading.Lock()
        self.last = 0.0
        self.session = None
        self.seq = 0
        self.post = post or _http_post
        os.makedirs(cache_dir, exist_ok=True)

    def _rpc(self, method, params, session):
        with self.lock:  # 只串行"发出请求"的时刻（最小间隔），请求本身可以并发
            self.seq += 1
            body = {'jsonrpc': '2.0', 'id': self.seq, 'method': method, 'params': params}
            wait = self.last + MIN_INTERVAL - time.time()
            if wait > 0:
                time.sleep(wait)
            self.last = time.time()
        status, resp_headers, data = self.post(body, {'Mcp-Session-Id': session} if session else {})
        if status in (400, 404) and method != 'initialize':
            raise _SessionExpired()
        if status != 200:
            raise McpError(f'OP.GG 返回 HTTP {status}')
        if 'error' in data:
            raise McpError(f"OP.GG：{data['error'].get('message', data['error'])}")
        return resp_headers, data.get('result') or {}

    def _session(self, renew=False):
        with self.session_lock:
            if renew or self.session is None:
                headers, _ = self._rpc('initialize', {
                    'protocolVersion': '2025-03-26', 'capabilities': {},
                    'clientInfo': {'name': 'bp-helper', 'version': CLIENT_APP.split('/')[-1]},
                }, None)
                self.session = headers.get('mcp-session-id') or ''
            return self.session

    def call(self, tool, args):
        """调用工具并解析返回文本（可多线程并发调用）。会话过期时重新 initialize 一次。"""
        params = {'name': tool, 'arguments': {**args, 'client_app': CLIENT_APP}}
        try:
            _, result = self._rpc('tools/call', params, self._session())
        except _SessionExpired:
            try:
                _, result = self._rpc('tools/call', params, self._session(renew=True))
            except _SessionExpired:
                raise McpError('OP.GG 会话失效') from None
        texts = [c.get('text', '') for c in result.get('content', []) if c.get('type') == 'text']
        if result.get('isError'):
            raise McpError(f"OP.GG：{' '.join(texts)[:200]}")
        # 第一段是数据，后面可能跟一段 "OP.GG page: https://..." 的链接说明
        data = next((t for t in texts if t.startswith('class ')), None)
        if data is None:
            raise McpError(f"OP.GG 返回了无法识别的内容：{' '.join(texts)[:200]}")
        return parse_text(data)

    def _cached(self, name, ttl, fetch):
        path = os.path.join(self.cache_dir, name)
        try:
            if time.time() - os.path.getmtime(path) < ttl:
                with open(path, encoding='utf-8') as f:
                    return json.load(f)
        except (OSError, ValueError):
            pass
        data = fetch()
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
        return data

    def champion_keys(self):
        """英雄 id（字符串）→ 排行榜英雄键。"""
        def fetch():
            data = self.call('lol_list_champions', {'lang': 'en_US'})
            champs = (data.get('data') or {}).get('champions') or []
            return {str(c['champion_id']): champion_key(c['name']) for c in champs}
        return self._cached('champions.json', CHAMPIONS_TTL, fetch)

    def benchmark(self, champ_id, region='KR'):
        """某英雄在某服的绝活：排行榜（赛季汇总）+ 前几名最近的本英雄对局（单局明细）。"""
        key = self.champion_keys().get(str(champ_id))
        if not key:
            raise McpError(f'OP.GG 没有英雄 {champ_id}')
        name = f'{region.lower()}-{champ_id}-' + hashlib.sha1(key.encode()).hexdigest()[:8] + '.json'
        return self._cached(name, CACHE_TTL, lambda: self._fetch_benchmark(champ_id, key, region))

    def _fetch_benchmark(self, champ_id, key, region):
        board = self.call('lol_list_champion_leaderboard', {
            'region': region, 'champion': key,
            'desired_output_fields': [
                'leaderboard[].rank',
                'leaderboard[].summoner.{game_name,tagline}',
                'leaderboard[].summoner.league_stats[].tier_info.{tier,lp}',
                'leaderboard[].summoner.league_stats[].game_type',
                'leaderboard[].most_champion_stat.{play,win,kill,death,assist,minion_kill,neutral_minion_kill,'
                'gold_earned,game_length_second,damage_dealt_to_champions,damage_taken,vision_wards_bought_in_game}',
            ],
        })
        players = [_player(e) for e in board.get('leaderboard') or []]
        players = [p for p in players if p['play'] > 0]
        with ThreadPoolExecutor(max_workers=TOP_PLAYERS) as pool:
            histories = list(pool.map(lambda p: self._matches(p, region), players[:TOP_PLAYERS]))
        games = []
        for p, hist in zip(players, histories):
            for g in hist:
                row = _game(g, p['rank'])
                if row and row['champ'] == champ_id:
                    games.append(row)
        log.info('opgg benchmark %s (%s): %d players, %d games', key, region, len(players), len(games))
        return {'champ': champ_id, 'key': key, 'region': region, 'at': int(time.time()), 'players': players, 'games': games}

    def _matches(self, p, region):
        """某玩家最近的对局（失败返回空列表，不影响其他人）。"""
        try:
            hist = self.call('lol_list_summoner_matches', {
                'region': region, 'game_name': p['name'], 'tag_line': p['tag'], 'limit': MATCH_LIMIT,
                'desired_output_fields': MATCH_FIELDS,
            })
        except McpError as e:
            log.warning('opgg matches for %s#%s failed: %s', p['name'], p['tag'], e)
            return []
        return (hist.get('data') or {}).get('game_history') or []


class _SessionExpired(Exception):
    pass


def _player(e):
    s = e.get('summoner') or {}
    st = e.get('most_champion_stat') or {}
    solo = next((x for x in s.get('league_stats') or [] if x.get('game_type') == 'SOLORANKED'), None)
    tier = ((solo or (s.get('league_stats') or [{}])[0]) or {}).get('tier_info') or {}
    g = lambda k: st.get(k) or 0  # noqa: E731
    return {
        'rank': e.get('rank'), 'name': s.get('game_name') or '', 'tag': s.get('tagline') or '',
        'tier': tier.get('tier') or '', 'lp': tier.get('lp'),
        'play': g('play'), 'win': g('win'), 'kill': g('kill'), 'death': g('death'), 'assist': g('assist'),
        'cs': g('minion_kill') + g('neutral_minion_kill'), 'gold': g('gold_earned'), 'secs': g('game_length_second'),
        'dmg': g('damage_dealt_to_champions'), 'taken': g('damage_taken'), 'cw': g('vision_wards_bought_in_game'),
    }


def _game(g, rank):
    """单局 → 本人一行（接口只返回被查询的本人）。重开 / 非排位返回 None。"""
    parts = g.get('participants') or []
    if not parts or (g.get('game_length_second') or 0) < MIN_GAME_SECONDS:
        return None
    if g.get('game_type') not in ('SOLORANKED', 'FLEXRANKED'):
        return None
    p = parts[0]
    st = p.get('stats') or {}
    team = next((t for t in g.get('teams') or [] if t.get('key') == p.get('team_key')), {}) or {}
    ts = team.get('game_stat') or {}
    n = lambda d, k: d.get(k) or 0  # noqa: E731
    return {
        'id': g.get('id'), 'player': rank, 'champ': p.get('champion_id'), 'pos': p.get('position') or '',
        'secs': g.get('game_length_second'), 'win': st.get('result') == 'WIN',
        'k': n(st, 'kill'), 'd': n(st, 'death'), 'a': n(st, 'assist'),
        'gold': n(st, 'gold_earned'), 'cs': n(st, 'minion_kill') + n(st, 'neutral_minion_kill'),
        'enemyJg': st.get('neutral_minion_kill_enemy_jungle'),
        'dmg': n(st, 'total_damage_dealt_to_champions'), 'taken': n(st, 'total_damage_taken'),
        'cw': n(st, 'vision_wards_bought_in_game'), 'wards': n(st, 'ward_place'),
        'items': [i for i in p.get('items') or [] if i], 'keystone': (p.get('rune') or {}).get('primary_rune_id'),
        'spells': p.get('spells') or [],
        'teamKills': n(ts, 'champion_kill'), 'dragons': n(ts, 'dragon_kill'), 'heralds': n(ts, 'rift_herald_kill'),
        'grubs': n(ts, 'horde_kill'), 'barons': n(ts, 'baron_kill'),
    }


def _http_post(body, headers):
    req = urllib.request.Request(MCP_URL, data=json.dumps(body).encode('utf-8'), method='POST', headers={
        'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
        'User-Agent': CLIENT_APP, **headers,
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            status, hdrs, raw = res.status, res.headers, res.read().decode('utf-8', errors='replace')
    except urllib.error.HTTPError as e:
        status, hdrs, raw = e.code, e.headers, e.read().decode('utf-8', errors='replace')
    resp_headers = {k.lower(): v for k, v in (hdrs.items() if hdrs else [])}
    return status, resp_headers, _decode_body(raw)


def _decode_body(raw):
    """JSON 或 SSE（event: message / data: {...}）两种响应体。"""
    raw = raw.strip()
    if not raw:
        return {}
    if raw.startswith('{'):
        return json.loads(raw)
    datas = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    for d in reversed(datas):
        try:
            return json.loads(d)
        except ValueError:
            continue
    return {}
