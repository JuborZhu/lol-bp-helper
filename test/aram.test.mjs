// 运行：node --test bp-helper/test/aram.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAramList, aramStrength, aramPlayers, aramSelectPlayers, aramScout, isMayhemGame, mergeItemSets, ITEMSET_UID,
} from '../index.js';
import {
  parseTable, parseChampInfo, parseBuild, parseItems, rankPicks, pickCandidates, champTraits,
  augmentTags, itemFit, adjustBuild, sortAugments, searchAugments, plainTip, isAramView, teamPower,
  createAramPage, shrink, upgradedItem, buildsFrom, parseCnHeroes, combineBuild, mergeItems, baseItemId,
  groupByRarity, enemyProfile, enemyFit, itemSetBlocks,
} from '../proxy/aram.js';

// ───────────────────────── 插件：嚎哭深渊战绩 → 实力 ─────────────────────────

const ME = 'me-puuid';
function game(id, { map = 12, queue = 2400, mode = 'KIWI', secs = 1100, champ = 81, win = true, k = 10, d = 5, a = 20, dmg = 40000, t = id, augs = [] } = {}) {
  const stats = { win, kills: k, deaths: d, assists: a, totalDamageDealtToChampions: dmg };
  augs.forEach((x, i) => { stats[`playerAugment${i + 1}`] = x; });
  return {
    gameId: id, mapId: map, queueId: queue, gameMode: mode, gameDuration: secs, gameCreation: t,
    participantIdentities: [{ participantId: 1, player: { puuid: ME } }],
    participants: [{ participantId: 1, championId: champ, stats }],
  };
}
const list = (...games) => ({ games: { games } });

test('parseAramList：只要嚎哭深渊、去掉重开局和重复，新的在前，带上海克斯', () => {
  const out = parseAramList(list(
    game(1, { t: 100, augs: [1060, 0, 3123] }),
    game(2, { map: 11, queue: 420, mode: 'CLASSIC' }),
    game(3, { secs: 200 }),
    game(4, { t: 300, queue: 450, mode: 'ARAM', win: false }),
    game(1, { t: 100 }),
  ), ME);
  assert.deepEqual(out.map((g) => g.gameId), [4, 1]);
  assert.equal(out[0].mayhem, false);
  assert.equal(out[1].mayhem, true);
  assert.deepEqual(out[1].augs, [1060, 3123]);
  assert.equal(out[1].mins, 1100 / 60);
});

test('isMayhemGame：按队列或 KIWI 模式认', () => {
  assert.ok(isMayhemGame({ queueId: 2400 }));
  assert.ok(isMayhemGame({ queueId: 9999, gameMode: 'KIWI' }));
  assert.ok(!isMayhemGame({ queueId: 450, gameMode: 'ARAM' }));
});

test('aramStrength：胜率收缩、KDA、每分钟伤害、本英雄熟练度和强弱判断', () => {
  const games = Array.from({ length: 20 }, (_, i) => ({
    gameId: i, champ: i < 6 ? 81 : 22, win: i % 4 !== 0, k: 8, d: 4, a: 12, dmg: 30000, mins: 15, t: 100 - i, mayhem: i < 10,
  }));
  const s = aramStrength(games, 81);
  assert.equal(s.games, 20);
  assert.equal(s.wins, 15);
  assert.equal(s.wrAdj, (15 + 5) / 30);
  assert.equal(s.kda, 5);
  assert.equal(s.dpm, 2000);
  assert.equal(s.champGames, 6);
  assert.equal(s.champWins, 4);
  assert.equal(s.mayhem, 10);
  assert.equal(s.recent.length, 10);
  assert.deepEqual(s.champs[81], [6, 4]);
  assert.equal(s.level, 'strong');
  const weak = aramStrength(games.map((g) => ({ ...g, win: g.gameId % 3 === 0, k: 2, d: 8, a: 6 })));
  assert.equal(weak.level, 'weak');
  assert.equal(aramStrength(games.slice(0, 3)).level, 'few');
  assert.deepEqual(aramStrength([]), { games: 0, level: 'few' });
});

test('aramPlayers / aramSelectPlayers：分出我方敌方、标出自己', () => {
  const gf = {
    gameData: {
      teamOne: [{ puuid: 'a', gameName: 'A', tagLine: '1', championId: 1 }],
      teamTwo: [{ puuid: ME, gameName: 'Me', tagLine: '2', championId: 0, summonerInternalName: 'me' }, { puuid: 'b', championId: 3 }],
      playerChampionSelections: [{ puuid: ME, championId: 81 }],
    },
  };
  const { allies, enemies } = aramPlayers(gf, ME);
  assert.deepEqual(allies.map((p) => [p.puuid, p.championId, p.me]), [[ME, 81, true], ['b', 3, false]]);
  assert.equal(allies[0].name, 'Me#2');
  assert.deepEqual(enemies.map((p) => p.puuid), ['a']);
  const sel = aramSelectPlayers({ localPlayerCellId: 2, myTeam: [{ cellId: 1, puuid: 'x', gameName: 'X', tagLine: 'cn', championId: 5 }, { cellId: 2, puuid: ME, championId: 81 }] });
  assert.deepEqual(sel.map((p) => [p.name, p.me]), [['X#cn', false], ['', true]]);
});

test('aramScout：后台拉战绩、先给 loading，拉完给实力；同一人不重复拉；拿不到账号报错', async () => {
  const calls = [];
  const fetchJson = async (path) => {
    calls.push(path);
    if (path.startsWith('/lol-summoner/v2')) return { gameName: 'Me', tagLine: '2' };
    return list(game(1), game(2, { win: false }), game(3));
  };
  const sc = aramScout(fetchJson);
  const players = [{ puuid: ME, championId: 81, me: true }, { puuid: '', summonerId: 0, championId: 3 }];
  const first = sc.view(players);
  assert.equal(first[0].status, 'loading');
  assert.equal(first[1].status, 'error');
  await new Promise((r) => setTimeout(r, 10));
  const [v] = sc.view(players);
  assert.equal(v.status, 'done');
  assert.equal(v.name, 'Me#2');
  assert.equal(v.games, 3);
  assert.equal(v.champGames, 3);
  assert.equal(calls.filter((c) => c.includes('/matches')).length, 1); // 不满一页就不再翻页；之后不再重复拉
});

// ───────────────────────── 窗口：选英雄推荐 ─────────────────────────

const TABLE = parseTable({
  meta: { version: '16.23' },
  data: [
    { id: 1, average_stats: { play: 50000, win_rate: 0.53, tier: 1, rank: 5 }, roles: [{ name: 'MAGE', stats: { role_rate: 1 } }] },
    { id: 2, average_stats: { play: 50000, win_rate: 0.48, tier: 4, rank: 150 }, roles: [{ name: 'MARKSMAN', stats: { role_rate: 1 } }] },
    { id: 3, average_stats: { play: 50000, win_rate: 0.51, tier: 2, rank: 40 }, roles: [{ name: 'TANK', stats: { role_rate: 0.9 } }] },
    { id: 4, average_stats: { play: 50000, win_rate: 0.5, tier: 3 }, roles: [{ name: 'MARKSMAN', stats: { role_rate: 1 } }] },
    { id: 5, average_stats: { play: 50000, win_rate: 0.5, tier: 3 }, roles: [{ name: 'ASSASSIN', stats: { role_rate: 1 } }] },
    { id: 6, average_stats: { play: 0, win_rate: 0 } },
  ],
});
const INFO = parseChampInfo({
  data: {
    A: { key: '1', tags: ['Mage'], info: { attack: 2, magic: 9 } },
    B: { key: '2', tags: ['Marksman'], info: { attack: 9, magic: 1 } },
    C: { key: '3', tags: ['Tank'], info: { attack: 4, magic: 4 } },
    D: { key: '4', tags: ['Marksman'], info: { attack: 8, magic: 2 } },
    E: { key: '5', tags: ['Assassin'], info: { attack: 9, magic: 1 } },
  },
});

function selectSession({ mine = 2, bench = [1, 3], allies = [4, 5], rerolls = 1 } = {}) {
  return {
    localPlayerCellId: 0, benchEnabled: true, rerollsRemaining: rerolls,
    myTeam: [{ cellId: 0, championId: mine }, ...allies.map((c, i) => ({ cellId: i + 1, championId: c }))],
    benchChampions: bench.map((championId) => ({ championId, isPriority: false })),
  };
}

test('parseTable / parseChampInfo：没场次的英雄不收；法术倾向按 magic 占比', () => {
  assert.equal(TABLE.version, '16.23');
  assert.ok(!TABLE.byId[6]);
  assert.equal(TABLE.byId[3].roles.TANK, 0.9);
  assert.ok(Math.abs(INFO[1].ap - 9 / 11) < 1e-9);
  assert.deepEqual(champTraits(3, TABLE, INFO), { front: 1, ap: 0.5 });
  assert.deepEqual(champTraits(1, TABLE, INFO), { front: 0, ap: 1 }); // OP.GG 里全是法师出装
});

test('pickCandidates：手上的、替补席、队友的，去重', () => {
  const c = pickCandidates(selectSession({ bench: [1, 2, 3] }));
  assert.equal(c.myChamp, 2);
  assert.deepEqual(c.list.map((x) => [x.id, x.src]), [[2, 'mine'], [1, 'bench'], [3, 'bench'], [4, 'ally'], [5, 'ally']]);
});

test('rankPicks：按收缩胜率 + 阵容排；替补席更好时提示换', () => {
  const r = rankPicks(selectSession(), { table: TABLE, info: INFO });
  assert.equal(r.list[0].id, 1);
  assert.equal(r.list[0].src, 'bench');
  near(r.list.find((c) => c.id === 2).base, shrink(0.48 * 50000, 50000, 0.5, 500));
  // 队友 4、5 都是物理输出、没前排：法师补法术伤害，坦克补前排
  assert.ok(r.list[0].adj.some((a) => a.label === '补法术伤害'));
  assert.ok(r.list.find((c) => c.id === 3).adj.some((a) => a.label === '补前排'));
  assert.match(r.advice, /替补席上有更好的/);
});

test('rankPicks：自己玩得多的英雄加分；手上偏弱、替补也不行时建议重随', () => {
  const myChamps = { 2: [10, 8] };
  const r = rankPicks(selectSession({ bench: [] }), { table: TABLE, info: INFO, myChamps });
  const cur = r.list.find((c) => c.id === 2);
  assert.ok(cur.adj.some((a) => a.label === '你玩过 10 局胜 8' && a.v > 0));
  const weak = rankPicks(selectSession({ bench: [], allies: [] }), { table: TABLE, info: INFO });
  assert.match(weak.advice, /可以重随（还剩 1 次）/);
  assert.equal(rankPicks(selectSession({ bench: [], allies: [], rerolls: 0 }), { table: TABLE, info: INFO }).advice, '');
});

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);


test('parseCnHeroes / rankPicks：有国服胜率时用国服的；和队友配合好的加分', () => {
  const cn = parseCnHeroes({ meta: { seq: 22 }, byId: { 1: { games: 10000, wins: 4600 }, 2: { games: 10000, wins: 5600 }, 9: { games: 0, wins: 0 } } });
  assert.equal(cn.meta.seq, 22);
  assert.ok(!cn.byId[9]);
  assert.equal(cn.byId[2].wr, 0.56);
  // 国服里 2 号比 1 号强，和 OP.GG（1 号强）相反
  const r = rankPicks(selectSession({ mine: 2, bench: [1], allies: [4, 5] }), { table: TABLE, cn, info: INFO });
  assert.equal(r.list[0].id, 2);
  near(r.list[0].base, shrink(5600, 10000, 0.5, 500));
  // 腾讯"配合好的队友"：1 号和 4 号一起胜率 60%
  const withP = rankPicks(selectSession({ mine: 2, bench: [1], allies: [4, 5] }), { table: TABLE, cn, info: INFO, partners: { 1: [{ hero: 4, win: 0.6 }, { hero: 99, win: 0.7 }] } });
  const one = withP.list.find((c) => c.id === 1);
  const p = one.adj.find((a) => a.hero === 4);
  near(p.v, 0.02); // (0.60 − 0.46) × 0.5 封顶 2%
  assert.ok(!one.adj.some((a) => a.hero === 99)); // 不在队里的不算
});

// ───────────────────────── 窗口：海克斯与出装 ─────────────────────────

// 本地服务给的海克斯格式（cn_data.merge_augments）
const aug = (id, name, o = {}) => ({ id, name, names: [name], rarity: 'gold', tip: '', icon: '', games: 0, wr: null, score: null, delta: null, low: true, tier: null, op: null, perf: null, ...o });
const CRIT = aug(3123, '珠光手镯', { tip: '获得<crit>25%暴击几率</crit>。<br><rules>已造成的<magicDamage>伤害</magicDamage>：?</rules>', games: 20000, score: 0.52, delta: 0.05, low: false, tier: 'S', op: 0 });
const HP = aug(1, '大块头', { tip: '获得相当于<scaleHealth>生命值</scaleHealth>的伤害', rarity: 'silver', games: 9000, score: 0.49, delta: 0.02, low: false, op: 1 });
const OPONLY = aug(5, '只有OP.GG评级', { op: 0, perf: 90 });
const LOW = aug(2, '冷门', { rarity: 'prismatic', games: 50, score: 0.6, low: true });
const NONE = aug(7, '新海克斯', { names: ['新海克斯', '新海克斯OP'] });

test('augmentTags：只看说明正文，<rules> 里的统计行不算', () => {
  assert.deepEqual(augmentTags(CRIT), { CriticalStrike: 1 });
  assert.deepEqual(augmentTags(HP), { Health: 1 });
  assert.deepEqual(augmentTags({ tip: '' }), {});
});

test('itemFit：装备属性和海克斯契合时加分，写明原因', () => {
  const ie = { name: '无尽之刃', tags: ['CriticalStrike', 'Damage'] };
  const f = itemFit(ie, [CRIT, HP]);
  assert.equal(f.bonus, 0.012);
  assert.deepEqual(f.why, [{ aug: '珠光手镯', tags: ['暴击'] }]);
  assert.equal(itemFit({ tags: ['Armor'] }, [CRIT]).bonus, 0);
});

const ITEMS = parseItems({
  data: {
    3031: { name: '无尽之刃', tags: ['CriticalStrike', 'Damage'], gold: { total: 3450 }, image: { full: '3031.png' } },
    3161: { name: '朔极之矛', tags: ['Health', 'Damage', 'AbilityHaste'], gold: { total: 3100 }, image: { full: '3161.png' } },
    3089: { name: '灭世者的死亡之帽', tags: ['SpellDamage'], gold: { total: 3500 }, image: { full: '3089.png' } },
    3111: { name: '水银之靴', tags: ['Boots', 'SpellBlock'], gold: { total: 1250 }, image: { full: '3111.png' } },
    3047: { name: '铁板靴', tags: ['Boots', 'Armor'], gold: { total: 1200 }, image: { full: '3047.png' } },
    3033: { name: '凡性的提醒', tags: ['Damage', 'ArmorPenetration'], gold: { total: 3000 }, image: { full: '3033.png' } },
    3340: { name: '监视图腾', tags: ['Vision'], maps: { 11: true, 12: false }, gold: { total: 0 }, image: { full: '3340.png' } },
  },
});
const BUILD = parseBuild({
  data: {
    summary: { average_stats: { win_rate: 0.5, play: 100000, tier: 2, rank: 20 } },
    core_items: [{ ids: [3161, 3089], play: 5000, win: 2600, pick_rate: 0.3 }, { ids: [3031, 3089], play: 5000, win: 2550, pick_rate: 0.2 }],
    boots: [{ ids: [3047], play: 1000, win: 510 }, { ids: [3111], play: 1000, win: 500 }],
    last_items: [{ ids: [3161], play: 4000, win: 2080 }, { ids: [3031], play: 4000, win: 2040 }, { ids: [3033], play: 4000, win: 2000 }, { ids: [3089], play: 0, win: 0 }],
    starter_items: [{ ids: [1055], play: 100, win: 50 }],
    runes: [{ primary_rune_ids: [8010], secondary_rune_ids: [], play: 10, win: 5 }],
    summoner_spells: [{ ids: [4, 32], play: 10, win: 5 }],
    skills: [{ order: ['Q', 'W'], play: 10, win: 5 }],
    skill_masteries: [{ ids: ['Q', 'E', 'W'], play: 10, win: 5 }],
  },
});

test('parseItems / parseBuild：去掉嚎哭深渊买不到的装备和零场次的选项；id 统一成字符串', () => {
  assert.ok(!ITEMS[3340]);
  assert.equal(BUILD.items.length, 3);
  assert.equal(BUILD.wr, 0.5);
  assert.deepEqual(BUILD.core[0].ids, ['3161', '3089']);
});

test('adjustBuild：选了暴击海克斯后，暴击装排上来', () => {
  const plain = adjustBuild(BUILD, [], ITEMS);
  assert.deepEqual(plain.items.map((r) => r.ids[0]), ['3161', '3031', '3033']);
  assert.deepEqual(plain.core[0].ids, ['3161', '3089']);
  const crit = adjustBuild(BUILD, [CRIT], ITEMS);
  assert.deepEqual(crit.items.map((r) => r.ids[0]).slice(0, 2), ['3031', '3161']);
  assert.deepEqual(crit.core[0].ids, ['3031', '3089']);
  assert.equal(crit.items[0].why[0].aug, '珠光手镯');
  assert.equal(adjustBuild(null, [], ITEMS), null);
});

test('enemyProfile / adjustBuild：对面法术多换魔抗鞋，治疗多的带重伤', () => {
  assert.equal(enemyProfile([], TABLE, INFO), null);
  const ap = enemyProfile([1, 1, 1], TABLE, INFO); // 1 号全是法师出装
  assert.equal(ap.ap, 1);
  assert.deepEqual(adjustBuild(BUILD, [], ITEMS, ap).boots.map((r) => r.ids[0]), ['3111', '3047']);
  const ad = enemyProfile([2, 4, 5], TABLE, INFO);
  assert.ok(ad.ap <= 0.35);
  assert.deepEqual(adjustBuild(BUILD, [], ITEMS, ad).boots.map((r) => r.ids[0]), ['3047', '3111']);
  const heal = { n: 5, ap: 0.5, healers: [16, 350] };
  const f = enemyFit(ITEMS[3033], '3033', heal);
  assert.deepEqual(f, { bonus: 0.015, tags: ['对面治疗多，带重伤'] });
  assert.equal(enemyFit(ITEMS[3033], '123033', heal).bonus, 0.015); // 大乱斗专用版本也认
  const adj = adjustBuild(BUILD, [], ITEMS, heal);
  // 重伤装 +1.5%：超过无尽之刃，但还不到明显更强的朔极之矛
  assert.deepEqual(adj.items.map((r) => r.ids[0]), ['3161', '3033', '3031']);
  assert.equal(adj.items[1].why[0].aug, '敌方阵容');
});

test('升级类海克斯：对那件装备和由它合成的装备算强契合', () => {
  const items = parseItems({
    data: {
      3057: { name: '耀光', tags: [], gold: { total: 900 } },
      3078: { name: '三相之力', tags: ['Health'], from: ['3057', '1037'], gold: { total: 3333 } },
      3100: { name: '巫妖之祸', tags: ['SpellDamage'], from: ['3057', '1026'], gold: { total: 3100 } },
      3031: { name: '无尽之刃', tags: ['CriticalStrike'], from: ['1038'], gold: { total: 3450 } },
    },
  });
  const up = aug(1996, '升级：耀光', { tip: '你的<passive>咒刃</passive>效果造成<physicalDamage>额外伤害</physicalDamage>' });
  assert.equal(upgradedItem(up), '耀光');
  assert.equal(upgradedItem(CRIT), '');
  assert.ok(buildsFrom(items, '3100', '耀光'));
  assert.ok(buildsFrom(items, '123100', '耀光')); // 大乱斗专用版本按原装备的合成树
  assert.ok(!buildsFrom(items, '3031', '耀光'));
  const lich = itemFit(items[3100], [up], items, '3100');
  assert.equal(lich.bonus, 0.024);
  assert.deepEqual(lich.why, [{ aug: '升级：耀光', tags: ['升级耀光'] }]);
  assert.equal(itemFit(items[3031], [up], items, '3031').bonus, 0);
});

test('baseItemId / mergeItems：大乱斗专用装备用国服资料的名字图标，合成树沿用原装备', () => {
  assert.equal(baseItemId('126697'), '6697');
  assert.equal(baseItemId('323109'), '3109');
  assert.equal(baseItemId('3078'), '3078');
  const merged = mergeItems(ITEMS, { 123161: { name: '朔极之矛（大乱斗）', icon: 'https://x/123161.png', types: ['Damage'], gold: 3000 } });
  assert.equal(merged[123161].name, '朔极之矛（大乱斗）');
  assert.deepEqual(merged[123161].tags, ['Damage']);
  assert.equal(merged[3031].name, '无尽之刃');
});

test('combineBuild：国服为主，缺的鞋子 / 加点 / 符文用 OP.GG 的', () => {
  assert.equal(combineBuild(null, BUILD), BUILD);
  assert.equal(combineBuild(null, null), null);
  const cn = { wr: 0.47, play: 1000, core: [{ ids: ['3078'], play: 10, win: 5 }], items: [], boots: [], starter: [], skills: [], masteries: [], partners: [{ hero: 157, win: 0.56 }], destiny: [], itemMeta: {} };
  const b = combineBuild(cn, BUILD);
  assert.equal(b.source, 'cn');
  assert.equal(b.wr, 0.47);
  assert.deepEqual(b.core, cn.core);
  assert.equal(b.boots, BUILD.boots);
  assert.deepEqual(b.fallback, ['starter', 'boots', 'skills', 'masteries']); // 界面上标"OP.GG 全球数据"
  assert.equal(b.runes, BUILD.runes);
  assert.equal(b.partners[0].hero, 157);
});

test('itemSetBlocks：写进商店的方案（大乱斗专用装备换回原装备、去重、买不到的跳过）', () => {
  const adj = adjustBuild({ ...BUILD, items: [...BUILD.items, { ids: ['123031'], play: 3000, win: 1500 }, { ids: ['9999'], play: 3000, win: 1500 }] }, [], ITEMS);
  const set = itemSetBlocks(adj, '安妮', ITEMS);
  assert.equal(set.title, 'BP助手 · 安妮 · 大乱斗');
  const block = (t) => set.blocks.find((b) => b.type.startsWith(t))?.items;
  assert.deepEqual(block('核心三件'), ['3161', '3089']);
  assert.deepEqual(block('鞋子'), ['3047', '3111']);
  assert.deepEqual(block('后续可选'), ['3161', '3031', '3033']); // 123031 换成 3031 后去重，9999 买不到
  assert.equal(block('出门装'), undefined); // 1055 不在装备表里
  assert.equal(itemSetBlocks(null, 'x', ITEMS), null);
  // 原装备在嚎哭深渊买不到（Data Dragon 里 maps.12 为 false，装备表里没有）：保留大乱斗专用 id
  const only = { ...ITEMS, 123430: { name: '毁坏仪式', tags: [], gold: 3100, from: [] } };
  const adj2 = adjustBuild({ ...BUILD, core: [{ ids: ['123430', '3089'], play: 3000, win: 1600 }] }, [], only);
  assert.deepEqual(itemSetBlocks(adj2, '安妮', only).blocks.find((b) => b.type.startsWith('核心三件')).items, ['123430', '3089']);
});

test('mergeItemSets：只替换 BP助手 自己的那一套，玩家自己的方案不动', () => {
  const current = { accountId: 1, itemSets: [{ uid: 'mine', title: '我自己的' }, { uid: `${ITEMSET_UID}-22`, title: '旧的' }] };
  const out = mergeItemSets(current, { champ: 81, title: 'BP助手 · 伊泽瑞尔 · 大乱斗', blocks: [{ type: '核心', items: ['3078', '3004'] }] });
  assert.equal(out.accountId, 1);
  assert.deepEqual(out.itemSets.map((s) => s.uid), ['mine', `${ITEMSET_UID}-81`]);
  const set = out.itemSets[1];
  assert.deepEqual(set.associatedChampions, [81]);
  assert.deepEqual(set.associatedMaps, [12]);
  assert.deepEqual(set.blocks[0].items, [{ id: '3078', count: 1 }, { id: '3004', count: 1 }]);
  assert.deepEqual(mergeItemSets(current, null).itemSets.map((s) => s.uid), ['mine']);
  assert.deepEqual(mergeItemSets({}, null).itemSets, []);
});

test('sortAugments / groupByRarity / searchAugments / plainTip', () => {
  const sorted = sortAugments([NONE, LOW, OPONLY, HP, CRIT]);
  // 样本够的国服胜率 → OP.GG 评级 → 其他（样本少的、没数据的）
  assert.deepEqual(sorted.map((a) => a.id), [3123, 1, 5, 2, 7]);
  const groups = groupByRarity([NONE, LOW, OPONLY, HP, CRIT]);
  assert.deepEqual(groups.map((g) => g.rarity), ['prismatic', 'gold', 'silver']);
  assert.deepEqual(groups[1].list.map((a) => a.id), [3123, 5, 7]);
  assert.deepEqual(searchAugments(sorted, '暴击').map((a) => a.id), [3123]);
  assert.deepEqual(searchAugments(sorted, ' 珠光 ').map((a) => a.id), [3123]);
  assert.deepEqual(searchAugments(sorted, '新海克斯OP').map((a) => a.id), [7]); // 别的写法也能搜
  assert.equal(searchAugments(sorted, '').length, 5);
  assert.equal(plainTip(CRIT.tip), '获得25%暴击几率。');
  assert.equal(plainTip('获得<scaleAF>@Value@适应之力</scaleAF>'), '获得?适应之力');
  assert.equal(plainTip('附带<magicDamage>@Dmg@魔法伤害</magicDamage>%i:OnHit%攻击特效'), '附带?魔法伤害攻击特效');
  assert.equal(plainTip('{{ Item_Keyword_OnHit }}使技能冷却缩短，用【{{SpellName}}】打中时'), '使技能冷却缩短，用【?】打中时');
});

test('isAramView / teamPower', () => {
  assert.ok(isAramView({ session: { benchEnabled: true } }));
  assert.ok(isAramView({ session: null, game: { mapId: 12 } }));
  assert.ok(!isAramView({ session: { benchEnabled: false } }));
  assert.ok(!isAramView({ session: null }));
  assert.equal(teamPower([{ status: 'loading' }]), null);
  assert.deepEqual(teamPower([{ status: 'done', games: 10, wrAdj: 0.6 }, { status: 'done', games: 10, wrAdj: 0.4 }]), { wr: 0.5, n: 2 });
});

// ───────────────────────── 窗口：整页渲染（假的网络） ─────────────────────────

test('createAramPage：国服数据出推荐、实力、出装和海克斯；点海克斯后出装按它调整；选人时写装备方案', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = u.endsWith('/aram') ? { meta: {}, data: [{ id: 1, average_stats: { play: 50000, win_rate: 0.53, tier: 1 }, roles: [] }, { id: 2, average_stats: { play: 50000, win_rate: 0.48, tier: 4 }, roles: [] }] }
      : u.includes('/mayhem/heroes') ? { meta: { seq: 22, patch: '16.23', matches: 8400000, attribution: '海克斯大乱斗统计数据（github.com/czgreat/aramhex-data），CC BY-NC 4.0' }, byId: { 1: { games: 10000, wins: 5100 }, 2: { games: 10000, wins: 4800 } } }
        : u.includes('/mayhem/build?champ=1') ? { source: 'cn', wr: 0.51, play: 10000, core: [], items: [{ ids: ['3161'], play: 4000, win: 2080 }, { ids: ['3031'], play: 4000, win: 2040 }], boots: [], starter: [], skills: [], masteries: [], partners: [], destiny: [{ item: '3031', name: '无尽之刃', play: 2000, win: 1100, style: 'AD' }], itemMeta: {}, pending: false }
          : u.includes('/mayhem/build') ? { source: 'cn', wr: 0.48, play: 10000, core: [], items: [], boots: [], starter: [], skills: [], masteries: [], partners: [{ hero: 1, win: 0.6 }], destiny: [], itemMeta: {} }
            : u.includes('/aram/1/none') ? { data: { summary: { average_stats: { win_rate: 0.5, play: 1000 } }, core_items: [], boots: [{ ids: [3111], play: 100, win: 50 }], last_items: [], starter_items: [] } }
              : u.includes('/mayhem/augments') ? { champ: 1, source: 'cn', augments: [CRIT, HP, LOW, aug(3081, '命运之武器', { games: 5000, score: 0.5, low: false })] }
                : u.includes('item.json') ? { data: { 3031: { name: '无尽之刃', tags: ['CriticalStrike'], gold: { total: 1 }, image: { full: '3031.png' } }, 3161: { name: '朔极之矛', tags: ['Health'], gold: { total: 1 }, image: { full: '3161.png' } }, 3111: { name: '水银之靴', tags: ['Boots', 'SpellBlock'], gold: { total: 1 }, image: { full: '3111.png' } } } }
                  : u.includes('runesReforged') ? [] : { data: {} };
    return { ok: true, status: 200, json: async () => body };
  };
  try {
    let changes = 0;
    const jobs = [];
    const page = createAramPage({ proxy: 'http://p', onChange: () => { changes++; }, onJob: (j) => jobs.push(j) });
    const idx = { version: '16.23.1', byId: { 1: { id: 1, alias: 'Annie', name: '安妮', title: '黑暗之女', img: 'Annie.png' }, 2: { id: 2, alias: 'Olaf', name: '奥拉夫', title: '狂战士', img: 'Olaf.png' } } };
    const session = { localPlayerCellId: 0, benchEnabled: true, myTeam: [{ cellId: 0, championId: 1 }], benchChampions: [{ championId: 2 }] };
    const aram = { phase: 'select', queue: { id: 2400, mode: 'KIWI', mapId: 12 }, allies: [{ name: 'Me#1', championId: 1, me: true, status: 'done', games: 12, wr: 0.6, wrAdj: 0.57, kda: 4, dpm: 2100, champGames: 5, champWins: 4, recent: [true, false], level: 'strong', champs: { 1: [5, 4] } }], enemies: [] };
    const view = { idx, session, aram, game: null, ingame: null };
    page.render(view);
    const ready = () => page.st.table && page.st.cn && page.st.items && page.st.augs[1]?.status === 'done' && page.st.builds[1]?.status === 'done' && page.st.builds[2]?.status === 'done';
    for (let i = 0; i < 50 && !ready(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(changes > 0);
    let html = page.render(view);
    assert.match(html, /海克斯大乱斗/);
    assert.match(html, /按国服胜率/);
    assert.match(html, /安妮/);
    assert.match(html, /你玩过 5 局胜 4/);
    assert.match(html, /绝活/);
    assert.match(html, /珠光手镯/);
    assert.match(html, /52\.0%/); // 国服胜率（收缩后）
    assert.match(html, /tx-s/); // 腾讯分级
    assert.match(html, /aramhex-data/); // 署名
    assert.match(html, /敌方要进游戏/);
    // 选人时把出装写进商店：发了一次任务，重绘不重复发
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].type, 'itemset');
    assert.equal(jobs[0].champ, 1);
    page.render(view);
    assert.equal(jobs.length, 1);
    // 关掉写入：发删除任务
    assert.ok(page.input({ dataset: { act: 'aram-itemset' }, checked: false }));
    assert.deepEqual(jobs[1], { type: 'itemset', remove: true });
    // 默认朔极之矛在前；标记"珠光手镯"（暴击）后无尽之刃排上来
    const order = (h) => [...h.slice(h.indexOf('后续可选')).matchAll(/item\/(\d+)\.png/g)].map((m) => m[1]);
    assert.deepEqual(order(html).slice(0, 2), ['3161', '3031']);
    assert.ok(page.click({ dataset: { act: 'aram-pick', id: '3123' } }, view));
    html = page.render(view);
    assert.deepEqual(order(html).slice(0, 2), ['3031', '3161']);
    assert.match(html, /已按 【珠光手镯】 调整/);
    // 选了命运之武器：显示首件装备参考
    page.click({ dataset: { act: 'aram-pick', id: '3081' } }, view);
    assert.match(page.render(view), /命运之武器 · 首件传说装备参考/);
    // 局内识别到的三选一
    html = page.render({ ...view, ingame: { state: 'watching', offers: [{ id: 3123, name: '珠光手镯', rank: 1, best: true, wr: 0.52 }, { id: 1, name: '大块头', rank: 2, best: false, wr: 0.49 }], history: [] } });
    assert.match(html, /现在的三选一/);
    assert.match(html, /★ 推荐/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
