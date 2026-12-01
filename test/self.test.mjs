// 自我分析 / 手动分路的测试。运行：node --test bp-helper/test/self.test.mjs   （联网测试可用 BPH_OFFLINE=1 跳过）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeGame, curveOf, ladderPuuids, filterGames, aggregate, krAggregate, compareMetrics, laneDiff, avgCurve,
  deathProfile, groupStats, streakStats, winLossSplit, matchupRecord, itemFreq, keystoneFreq, practiceRecs,
  selfInsights, setEnemyPos, niceTicks, lineChart, renderSelf, renderBody, selfSelection, storeKey, analyze,
  getChampionIndex, mergePool, DEFAULT_POOL, HISTORY_GAMES, gameReport, reportGame,
  GOAL_METRICS, goalMet, goalText, goalProgress, suggestGoals, routeMap, SUMMARY_VERSION, classifyDeath, deathReview, jungleOf,
} from '../index.js';

const offline = process.env.BPH_OFFLINE === '1';
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// ───── 合成的客户端对局：1~5 号蓝色方（上 野 中 下 辅），6~10 号红色方 ─────

const LANES = [
  ['TOP', 'SOLO', [4, 12]], ['JUNGLE', 'NONE', [4, 11]], ['MIDDLE', 'SOLO', [4, 14]],
  ['BOTTOM', 'DUO_CARRY', [4, 7]], ['BOTTOM', 'DUO_SUPPORT', [4, 3]],
];
const BLUE = [86, 64, 103, 222, 412]; // 盖伦 盲僧 阿狸 金克丝 锤石
const RED = [31, 254, 61, 21, 413]; // 科加斯 蔚 奥莉安娜 女枪 娜美

/**
 * opts.me：我是几号（默认 1 号上单）；opts.lanes：覆盖某人的 [lane, role]（模拟客户端记错分路）；
 * opts.stats：覆盖某人的 stats；opts.win：蓝色方是否赢。
 */
function mkLcuGame(gameId, { me = 1, puuid = 'me', win = true, duration = 1800, queueId = 420, t = gameId * 1e7, lanes = {}, stats = {}, champs = {} } = {}) {
  const participants = [];
  const participantIdentities = [];
  for (let pid = 1; pid <= 10; pid++) {
    const blue = pid <= 5;
    const [lane, role, spells] = LANES[(pid - 1) % 5];
    const [l, r] = lanes[pid] ?? [lane, role];
    participants.push({
      participantId: pid, teamId: blue ? 100 : 200,
      championId: champs[pid] ?? (blue ? BLUE : RED)[(pid - 1) % 5], spell1Id: spells[0], spell2Id: spells[1],
      timeline: { lane: l, role: r },
      stats: {
        win: blue === win, kills: 2, deaths: 3, assists: 4, goldEarned: 12000, totalMinionsKilled: 180, neutralMinionsKilled: 10,
        totalDamageDealtToChampions: 18000, totalDamageTaken: 20000, visionScore: 20, wardsPlaced: 10, visionWardsBoughtInGame: 2,
        item0: 3078, item1: 3047, item2: 2003, perk0: 8010, ...(stats[pid] ?? {}),
      },
    });
    participantIdentities.push({ participantId: pid, player: { puuid: pid === me ? puuid : `p${gameId}-${pid}` } });
  }
  return {
    gameId, gameCreation: t, gameDuration: duration, queueId, mapId: 11, gameMode: 'CLASSIC', participants, participantIdentities,
    teams: [{ teamId: 100, dragonKills: 3, riftHeraldKills: 1, hordeKills: 3, baronKills: 1 }, { teamId: 200, dragonKills: 1 }],
  };
}

/** 时间线：每分钟每人 totalGold = 500 + 400m + bonus[pid]·m，补刀 = 7m（+csBonus），events 为击杀事件。 */
function mkLcuTimeline({ minutes = 20, bonus = {}, csBonus = {}, events = [], positions = {} } = {}) {
  const frames = [];
  for (let m = 0; m <= minutes; m++) {
    const pf = {};
    for (let pid = 1; pid <= 10; pid++) {
      pf[pid] = {
        participantId: pid, totalGold: 500 + 400 * m + (bonus[pid] ?? 0) * m, minionsKilled: 7 * m + (csBonus[pid] ?? 0) * m,
        jungleMinionsKilled: 0, xp: 300 * m, position: positions[m]?.[pid] ?? { x: 7000, y: 7000 },
      };
    }
    frames.push({ timestamp: m * 60000 + 20, participantFrames: pf, events: events.filter((e) => Math.floor(e.timestamp / 60000) === m) });
  }
  return { frames };
}
const kill = (t, killerId, victimId, assists = [], position = { x: 9000, y: 1200 }) => ({ type: 'CHAMPION_KILL', timestamp: t, killerId, victimId, assistingParticipantIds: assists, position });

const ROLES = {
  86: { top: { roleRate: 0.9, play: 1000, winRate: 0.51 } }, 64: { jungle: { roleRate: 1, play: 1000, winRate: 0.49 } },
  103: { middle: { roleRate: 1, play: 1000, winRate: 0.5 } }, 222: { bottom: { roleRate: 1, play: 1000, winRate: 0.5 } },
  412: { utility: { roleRate: 1, play: 1000, winRate: 0.5 } }, 31: { top: { roleRate: 0.8, play: 1000, winRate: 0.5 }, middle: { roleRate: 0.2 } },
  254: { jungle: { roleRate: 1 } }, 61: { middle: { roleRate: 1 } }, 21: { bottom: { roleRate: 0.9 }, utility: { roleRate: 0.1 } },
  413: { utility: { roleRate: 1 } },
};

test('summarizeGame：阵容分路、对线对手、整局数据、曲线、死亡与打野路线', () => {
  const tl = mkLcuTimeline({ bonus: { 1: 50 }, csBonus: { 6: 1 }, events: [kill(300000, 6, 1), kill(600000, 7, 1, [6], { x: 7400, y: 7300 }), kill(780000, 1, 6)] });
  const s = summarizeGame(mkLcuGame(1, { stats: { 1: { kills: 5, deaths: 2 } } }), tl, 'me', ROLES);
  assert.equal(s.id, 1);
  assert.equal(s.queue, 420);
  assert.equal(s.win, true);
  assert.equal(s.champ, 86);
  assert.equal(s.pos, 'top');
  assert.deepEqual(s.allies.map((a) => [a.champ, a.pos]), [[64, 'jungle'], [103, 'middle'], [222, 'bottom'], [412, 'utility']]);
  assert.deepEqual(s.enemies.map((e) => e.pos), ['top', 'jungle', 'middle', 'bottom', 'utility']);
  assert.equal(s.opp.champ, 31);
  assert.equal(s.me.k, 5);
  assert.equal(s.me.cs, 190);
  assert.equal(s.me.teamKills, 5 + 2 * 4);
  assert.deepEqual(s.me.items, [3078, 3047, 2003]);
  assert.equal(s.me.keystone, 8010);
  assert.equal(s.me.dragons, 3);
  assert.equal(s.curve.me.g[10], 500 + 4000 + 500);
  assert.equal(s.curve.opp.cs[10], 80);
  assert.equal(s.curve.me.g.length, 21); // 0~20 分钟
  assert.deepEqual(s.deaths.map((d) => [d.t, d.zone, d.solo]), [[300000, 'bot', true], [600000, 'mid', false]]);
  assert.deepEqual(s.lane, { kills: 1, solo: 1, deaths: 2, soloDeaths: 1, firstBlood: 'gave' });
  assert.equal(s.jungle, null);
  // 我是打野：有打野路线
  const jg = summarizeGame(mkLcuGame(2, { me: 2 }), mkLcuTimeline(), 'me', ROLES);
  assert.equal(jg.pos, 'jungle');
  assert.ok(jg.jungle && 'start' in jg.jungle);
  assert.equal(jg.opp.champ, 254);
  // 没有时间线也能出整局数据
  const noTl = summarizeGame(mkLcuGame(3), null, 'me', ROLES);
  assert.equal(noTl.curve, null);
  assert.deepEqual(noTl.deaths, []);
  // 不在这局 / 不是 10 人局
  assert.equal(summarizeGame(mkLcuGame(4), tl, 'nobody', ROLES), null);
  const g5 = mkLcuGame(5);
  g5.participants.pop();
  assert.equal(summarizeGame(g5, tl, 'me', ROLES), null);
});

test('summarizeGame：客户端分路记错（两个 MIDDLE）时按英雄推断补齐；毫秒时长换算成秒', () => {
  // 红色方上单科加斯被记成 MIDDLE（和奥莉安娜重复）：应推断回上路，我的对线对手还是科加斯
  const s = summarizeGame(mkLcuGame(1, { lanes: { 6: ['MIDDLE', 'SOLO'] }, duration: 1800000 }), null, 'me', ROLES);
  assert.equal(s.opp.champ, 31);
  assert.equal(s.enemies.find((e) => e.champ === 61).pos, 'middle');
  assert.equal(s.secs, 1800);
});

test('curveOf：时间线比 25 分钟短时到结束为止，缺人返回 null', () => {
  assert.equal(curveOf(mkLcuTimeline({ minutes: 12 }), 1).g.length, 13);
  assert.equal(curveOf(mkLcuTimeline({ minutes: 40 }), 1).g.length, 26);
  assert.equal(curveOf(mkLcuTimeline(), 99), null);
  assert.equal(curveOf(null, 1), null);
});

test('ladderPuuids：从任意结构里找出 puuid，按胜点从高到低去重', () => {
  const json = { divisions: [{ standings: [{ puuid: 'aaaaaaaaaa', leaguePoints: 100 }, { puuid: 'bbbbbbbbbb', leaguePoints: 900 }] },
    { standings: [{ puuid: 'aaaaaaaaaa', leaguePoints: 100 }, { puuid: 'short' }, { other: { puuid: 'cccccccccc', leaguePoints: 500 } }] }] };
  assert.deepEqual(ladderPuuids(json), ['bbbbbbbbbb', 'cccccccccc', 'aaaaaaaaaa']);
  assert.deepEqual(ladderPuuids(null), []);
});

test('storeKey：只留字母数字和 -_', () => {
  assert.equal(storeKey('history', 'ab-12_x'), 'history_ab-12_x');
  assert.equal(storeKey('bench', 64, 'jungle'), 'bench_64_jungle');
  assert.equal(storeKey('history', '../a/b'), 'history____a_b');
});

// ───── 统计 ─────

/** 摘要格式的对局（直接造，不经 summarizeGame）。gold10：我 10 分钟时比对手多多少经济。 */
function mkSummary(i, { win = true, champ = 86, pos = 'top', opp = 31, k = 2, d = 3, a = 4, cs = 180, gold = 12000, secs = 1800, gold10 = 0,
  cs10 = 0, deaths = [], queue = 420, t = i * 3600e3, jungle = null, allies, enemies, items = [3078], keystone = 8010 } = {}) {
  const line = (bonus, csb) => ({ g: Array.from({ length: 21 }, (_, m) => 500 + 400 * m + (bonus * m) / 10), cs: Array.from({ length: 21 }, (_, m) => 7 * m + (csb * m) / 10), xp: Array.from({ length: 21 }, (_, m) => 300 * m) });
  return {
    id: i, t, secs, queue, win, champ, pos, team: 100,
    allies: allies ?? [{ champ: 64, pos: 'jungle' }, { champ: 103, pos: 'middle' }, { champ: 222, pos: 'bottom' }, { champ: 412, pos: 'utility' }],
    enemies: enemies ?? [{ champ: opp, pos }, { champ: 254, pos: 'jungle' }, { champ: 61, pos: 'middle' }, { champ: 21, pos: 'bottom' }, { champ: 413, pos: 'utility' }],
    me: { k, d, a, gold, cs, dmg: 18000, taken: 20000, vision: 20, wards: 10, cw: 2, items, keystone, teamKills: 20, dragons: 2, heralds: 1, grubs: 3, barons: 0 },
    opp: opp ? { champ: opp, pos } : null,
    curve: { me: line(gold10, cs10), opp: opp ? line(0, 0) : null },
    deaths, lane: null, jungle,
  };
}

test('filterGames / aggregate：位置、英雄、只看排位；场均与分均', () => {
  const games = [mkSummary(1), mkSummary(2, { win: false, queue: 400 }), mkSummary(3, { champ: 64, pos: 'jungle' })];
  assert.equal(filterGames(games, { pos: 'top' }).length, 2);
  assert.equal(filterGames(games, { ranked: true }).length, 2);
  assert.equal(filterGames(games, { champ: 64 }).length, 1);
  const a = aggregate(filterGames(games, { pos: 'top' }));
  assert.equal(a.n, 2);
  assert.equal(a.wr, 0.5);
  near(a.csm, 180 / 30);
  near(a.kda, 12 / 6);
  near(a.kp, 12 / 40);
  near(a.mins, 30);
  assert.equal(aggregate([]), null);
});

const KR = {
  players: [{ rank: 1, name: 'A', tag: 'KR1', tier: 'MASTER', play: 100, win: 60, kill: 500, death: 300, assist: 700, cs: 20000, gold: 1200000, secs: 180000, dmg: 2e6, taken: 2e6, cw: 300 }],
  games: [
    ...Array.from({ length: 6 }, (_, i) => ({ player: 1, champ: 86, pos: 'TOP', secs: 1800, win: i < 4, k: 6, d: 2, a: 5, gold: 13500, cs: 240, dmg: 24000, taken: 21000, cw: 4, wards: 12, teamKills: 22, dragons: 2, heralds: 1, grubs: 3, barons: 1, items: [3078, 6333], keystone: 8010 })),
    { player: 1, champ: 86, pos: 'MID', secs: 1200, win: false, k: 0, d: 9, a: 0, gold: 5000, cs: 50, dmg: 1, taken: 1, cw: 0, wards: 0, teamKills: 5, dragons: 0, heralds: 0, grubs: 0, barons: 0, items: [], keystone: 8005 },
  ],
};

test('krAggregate：优先用本位置单局；不够 5 局用全部；没有单局时用赛季汇总', () => {
  const top = krAggregate(KR, 'top');
  assert.equal(top.src, 'games');
  assert.equal(top.samePos, true);
  assert.equal(top.n, 6);
  near(top.csm, 8);
  near(top.wr, 4 / 6);
  near(top.kp, 11 / 22);
  const mid = krAggregate(KR, 'middle'); // 中路只有 1 局 → 全部位置混合
  assert.equal(mid.samePos, false);
  assert.equal(mid.n, 7);
  const season = krAggregate({ players: KR.players, games: [] }, 'top');
  assert.equal(season.src, 'season');
  near(season.csm, 20000 / 3000);
  assert.equal(season.kp, null);
  assert.equal(krAggregate(null), null);
  assert.equal(krAggregate({ players: [], games: [] }), null);
});

test('compareMetrics：差距超过阈值才判好坏，死亡越少越好', () => {
  const rows = compareMetrics(aggregate([mkSummary(1, { d: 5, cs: 150 })]), krAggregate(KR, 'top'));
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.equal(by.d.verdict, 'bad');
  near(by.d.diff, 3);
  assert.equal(by.csm.verdict, 'bad');
  assert.equal(by.dtpm.verdict, ''); // 承伤不判好坏
  assert.equal(by.vspm, undefined); // 韩服没有视野分：不比
  assert.deepEqual(compareMetrics(null, {}), []);
});

test('laneDiff / avgCurve：对线期差值与每分钟平均曲线', () => {
  const games = [mkSummary(1, { gold10: 300, cs10: 5 }), mkSummary(2, { gold10: -100, cs10: -5 }), mkSummary(3, { opp: 0 })];
  const d = laneDiff(games, 10);
  assert.equal(d.n, 2); // 没有对手的那局不算
  near(d.gold, 100);
  near(d.cs, 0);
  near(d.ahead, 0.5);
  assert.equal(laneDiff(games, 30), null); // 时间线只到 20 分钟
  const c = avgCurve(games, 'g', 'diff', 2);
  assert.equal(c.length, 21);
  near(c[10].y, 100);
  assert.equal(c[10].n, 2);
  assert.equal(avgCurve(games, 'g', 'me', 4).length, 0); // 不够 4 局
  near(avgCurve(games, 'cs', 'me')[10].y, 70);
});

test('deathProfile：各时间段、区域、单杀占比、对线期死亡', () => {
  const g1 = mkSummary(1, { deaths: [{ t: 120000, zone: 'river', solo: true }, { t: 700000, zone: 'river', solo: false }, { t: 1500000, zone: 'jungle', solo: false }] });
  const g2 = mkSummary(2, { deaths: [{ t: 400000, zone: 'top', solo: true }], secs: 1000 });
  const p = deathProfile([g1, g2]);
  assert.equal(p.n, 2);
  near(p.total, 2);
  near(p.early, 1.5); // 前 14 分钟 3 次 / 2 局
  near(p.solo, 0.5);
  assert.deepEqual(p.zones, { river: 2, jungle: 1, top: 1 });
  assert.deepEqual(p.buckets.map((b) => [b.from, b.perGame, b.games]), [[0, 1, 2], [10, 0.5, 2], [20, 0.5, 1], [30, 0, 0]]);
  assert.equal(deathProfile([{ ...mkSummary(3), curve: null }]), null);
});

test('groupStats / matchupRecord：按英雄分组；对位记录按遇到次数', () => {
  const games = [mkSummary(1), mkSummary(2, { win: false, opp: 122, gold10: -500 }), mkSummary(3, { win: false, opp: 122, gold10: -300 }), mkSummary(4, { champ: 24 })];
  const g = groupStats(games, 'champ');
  assert.deepEqual(g.map((x) => [x.key, x.n]), [[86, 3], [24, 1]]);
  const mu = matchupRecord(games, 'top');
  assert.equal(mu[0].id, 122);
  assert.equal(mu[0].n, 2);
  assert.equal(mu[0].wr, 0);
  near(mu[0].gd10, -400);
});

test('streakStats：输了之后、连输两局后的胜率；隔太久的不算"接着打"', () => {
  const h = 3600e3;
  const g = (i, t, win) => mkSummary(i, { t, win, secs: 1800 });
  // 时间顺序：赢 输 输 赢 输 输 输 | 隔一天 | 赢
  const list = [g(1, 0, true), g(2, h, false), g(3, 2 * h, false), g(4, 3 * h, true), g(5, 4 * h, false), g(6, 5 * h, false), g(7, 6 * h, false), g(8, 40 * h, true)];
  const s = streakStats(list.reverse());
  assert.deepEqual(s.afterWin, { n: 2, wr: 0 });
  assert.equal(s.afterLoss.n, 4);
  near(s.afterLoss.wr, 1 / 4);
  // 连输两局后：第 4 局（赢）、第 7 局（输）
  assert.deepEqual(s.afterLoss2, { n: 2, wr: 0.5 });
});

test('winLossSplit：赢的局和输的局分开比', () => {
  const early = (n) => Array.from({ length: n }, (_, i) => ({ t: 60000 * (i + 2), zone: 'top', solo: true }));
  const s = winLossSplit([mkSummary(1, { deaths: early(0), gold10: 500 }), mkSummary(2, { win: false, deaths: early(3), d: 6, gold10: -400 })]);
  near(s.win.early, 0);
  near(s.loss.early, 3);
  near(s.loss.d, 6);
  assert.ok(s.win.gd15 > 0 && s.loss.gd15 < 0);
  near(s.win.cs10, 70);
  assert.equal(winLossSplit([mkSummary(1)]).loss, null);
});

test('itemFreq / keystoneFreq：只数成装，按出现比例', () => {
  const items = { 3078: { gold: 3333, into: [] }, 3047: { gold: 1100, into: [] }, 1001: { gold: 300, into: ['3047'] }, 2003: { gold: 50, into: [] } };
  const games = [mkSummary(1, { items: [3078, 3047, 2003] }), mkSummary(2, { items: [3078, 1001] })];
  assert.deepEqual(itemFreq(games, items), [{ id: 3078, share: 1 }, { id: 3047, share: 0.5 }]);
  assert.deepEqual(itemFreq(KR.games.slice(0, 2), { 3078: { gold: 3333 }, 6333: { gold: 3000 } }).map((x) => x.id), [3078, 6333]); // 韩服单局格式
  assert.deepEqual(keystoneFreq([mkSummary(1), mkSummary(2, { keystone: 8005 }), mkSummary(3)]), [{ id: 8010, share: 2 / 3 }, { id: 8005, share: 1 / 3 }]);
  assert.deepEqual(keystoneFreq(KR.games.slice(5)), [{ id: 8010, share: 0.5 }, { id: 8005, share: 0.5 }]);
});

test('selfInsights：补刀 / 死亡 / 对线期 / 连败 / 英雄池问题都能挑出来，严重的排前面', () => {
  const mine = aggregate([mkSummary(1, { cs: 120, d: 6 }), mkSummary(2, { cs: 120, d: 6 }), mkSummary(3, { cs: 120, d: 6 })]);
  const kr = krAggregate(KR, 'top');
  const list = selfInsights({
    mine, kr, lane10: { n: 5, gold: -400, cs: -10, xp: 0, ahead: 0.2 }, lane15: null,
    deaths: { n: 5, early: 2, solo: 0.6, zones: { river: 8, top: 4 }, buckets: [] },
    split: { win: { n: 4, early: 0.5 }, loss: { n: 4, early: 2 } },
    streak: { afterLoss2: { n: 6, wr: 0.2 } },
    champs: [{ n: 6, wr: 1 / 6, name: '提莫' }],
  });
  const titles = list.map((x) => x.title);
  for (const t of ['补刀', '死亡', '对线期', '前期阵亡', '死亡位置', '输局的共同点', '连败', '英雄池']) assert.ok(titles.includes(t), `缺 ${t}：${titles}`);
  assert.ok(list.findIndex((x) => x.level === 'warn') > list.findLastIndex((x) => x.level === 'bad'));
  assert.match(list.find((x) => x.title === '英雄池').text, /提莫/);
  // 表现好时给正面反馈，没有坏项
  const good = selfInsights({ mine: aggregate([mkSummary(1, { cs: 300, d: 1 }), mkSummary(2, { cs: 300, d: 1 }), mkSummary(3, { cs: 300, d: 1 })]), kr, lane15: { n: 4, gold: 600 } });
  assert.ok(good.some((x) => x.level === 'good') && !good.some((x) => x.level === 'bad'));
  assert.deepEqual(selfInsights({}), []);
});

test('practiceRecs（模拟 OP.GG）：按我遇到的对线环境排序，并结合我自己的战绩', async () => {
  // 环境：我上单 6 局都对上科加斯(31)。盖伦(86) 平时 50%、打科加斯 60%；剑姬(114) 平时 52%、打科加斯 45%；奥恩(516) 50%
  const games = [
    ...Array.from({ length: 6 }, (_, i) => mkSummary(i + 1, { champ: 516, win: i < 3 })),
  ];
  const base = 'https://lol-api-champion.op.gg/api/global/champions/ranked';
  const counters = { 86: [{ champion_id: 31, play: 5000, win: 3000 }], 114: [{ champion_id: 31, play: 5000, win: 2250 }], 516: [] };
  const winRates = { 86: 0.5, 114: 0.52, 516: 0.5 };
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    const json = (body) => ({ ok: true, json: async () => body });
    if (url === `${base}?tier=platinum_plus`) {
      return json({ meta: { version: 't' }, data: Object.entries(winRates).map(([id, wr]) => ({ id: Number(id), positions: [{ name: 'TOP', stats: { play: 100000, win_rate: wr, role_rate: 0.9 } }] })) });
    }
    const m = url.match(/ranked\/(\d+)\/top(\/synergies)?\?tier=platinum_plus$/);
    if (!m) throw new Error(`unexpected ${url}`);
    const id = Number(m[1]);
    if (m[2]) return json({ data: [] });
    return json({ data: { summary: { positions: [{ name: 'TOP', stats: { play: 100000, win_rate: winRates[id] } }] }, counters: counters[id] } });
  };
  try {
    const progress = [];
    const r = await practiceRecs(games, 'top', { tier: 'platinum_plus', pool: { top: [114] }, onProgress: (d, t) => progress.push([d, t]) });
    assert.equal(r.envN, 6);
    assert.deepEqual(r.opponents, [{ id: 31, n: 6 }]);
    const by = Object.fromEntries(r.list.map((x) => [x.id, x]));
    assert.ok(by[86].expected > by[114].expected, '盖伦打科加斯更好');
    assert.ok(by[86].envLift > 0.05 && by[114].envLift < 0);
    assert.equal(by[114].inPool, true);
    assert.deepEqual(by[516].mine, { n: 6, w: 3 });
    assert.equal(r.list[0].id, 86);
    for (let i = 1; i < r.list.length; i++) assert.ok(r.list[i - 1].score >= r.list[i].score);
    assert.ok(by[86].vs[0].id === 31 && by[86].vs[0].wr > 0.55);
    assert.deepEqual(progress[progress.length - 1], [6, 6]);
    assert.ok(urls.some((u) => u.includes('/synergies')));
  } finally {
    globalThis.fetch = realFetch;
  }
  const empty = await practiceRecs([], 'top', { tier: 'platinum_plus' });
  assert.deepEqual(empty, { list: [], envN: 0, opponents: [] });
});

// ───── 手动分路 ─────

test('setEnemyPos：同一路只留一个，英雄换路时让出原来的路，0 表示清掉这一路', () => {
  let s = setEnemyPos({}, 'top', 31);
  assert.deepEqual(s, { 31: 'top' });
  s = setEnemyPos(s, 'middle', 61);
  s = setEnemyPos(s, 'top', 61); // 61 改去上路：原来的上路 31、61 的中路都让出来
  assert.deepEqual(s, { 61: 'top' });
  assert.deepEqual(setEnemyPos(s, 'top', 0), {});
  assert.deepEqual(setEnemyPos(null, 'jungle', 254), { 254: 'jungle' });
});

// ───── 渲染 ─────

test('niceTicks / lineChart：整齐的刻度、0 线、终点标注、悬停提示、两条线时有图例', () => {
  assert.deepEqual(niceTicks(0, 100), [0, 25, 50, 75, 100]);
  assert.deepEqual(niceTicks(-130, 420), [-200, 0, 200, 400, 600].filter((v) => v >= -200 && v <= 600));
  assert.deepEqual(niceTicks(5, 5).length > 1, true);
  assert.deepEqual(niceTicks(0, 1, 4, 1), [0, 1]);
  const pts = Array.from({ length: 11 }, (_, x) => ({ x, y: x * 50 - 100, n: 4 }));
  const one = lineChart({ series: [{ label: '经济差', points: pts }], signed: true });
  assert.match(one, /class="bph-zero"/);
  assert.match(one, /<path class="bph-line bph-s1"/);
  assert.match(one, /\+400/); // 终点 +400
  assert.match(one, /10 分钟/);
  assert.ok(!one.includes('bph-legend'), '单条线不要图例');
  const two = lineChart({ series: [{ label: '你', points: pts }, { label: '<高分>', points: pts.map((p) => ({ ...p, y: p.y + 100 })) }] });
  assert.match(two, /bph-legend/);
  assert.ok(two.includes('&lt;高分&gt;') && !two.includes('<高分>'));
  assert.match(lineChart({ series: [{ label: 'x', points: [] }] }), /数据不够/);
});

const IDX = { version: '1', byId: {
  86: { id: 86, alias: 'Garen', name: '盖伦', title: 't', img: 'Garen.png' }, 31: { id: 31, alias: 'Chogath', name: '<科加斯>', title: 't', img: 'C.png' },
  64: { id: 64, alias: 'LeeSin', name: '李青', title: 't', img: 'L.png' },
} };

function selfView(extra = {}) {
  const games = [
    ...Array.from({ length: 5 }, (_, i) => mkSummary(i + 1, { win: i % 2 === 0, gold10: -300, deaths: [{ t: 200000, zone: 'river', solo: true }] })),
    ...Array.from({ length: 3 }, (_, i) => mkSummary(i + 10, { champ: 64, pos: 'jungle', opp: 254, jungle: { start: 'top', invade: false, roam: { top: 1, mid: 0, bot: 1 }, ganks: [{ t: 200000, zone: 'bot' }], earlyDeaths: 0, firstObj: { type: 'DRAGON', t: 400000 } } })),
  ];
  return { history: { name: '我#CN1', games }, jobs: {}, kr: {}, bench: {}, closed: {}, ...extra };
}

test('selfSelection：默认选筛选结果里玩得最多的英雄和它的主位置', () => {
  const s = selfSelection(selfView());
  assert.equal(s.champ, 86);
  assert.equal(s.champPos, 'top');
  assert.equal(s.cg.length, 5);
  const j = selfSelection(selfView({ champ: 64 }));
  assert.equal(j.champPos, 'jungle');
  assert.equal(selfSelection(selfView({ champ: 999 })).champ, 86); // 不在列表里的退回默认
  assert.equal(selfSelection(selfView({ pos: 'jungle' })).champ, 64);
  assert.equal(selfSelection(null).champ, 0);
});

test('renderSelf：没有战绩时提示同步；有战绩时各节都在，韩服数据加载中 / 出错 / 完成', () => {
  assert.match(renderSelf({ history: null, jobs: {} }, IDX), /还没有战绩数据/);
  assert.match(renderSelf({ history: null, jobs: { history: { status: 'running', done: 3, total: 60 } } }, IDX), /3\/60/);
  const loading = renderSelf(selfView({ kr: { 86: { status: 'loading' } } }), IDX);
  for (const s of ['需要提升的点', '英雄深度对比', '对比韩服绝活', '正在取 OP.GG', '对线期', '经济差曲线', '死亡分析', '推荐练的英雄', '对位记录', '状态与心态', '我#CN1']) {
    assert.ok(loading.includes(s), `缺 ${s}`);
  }
  assert.ok(loading.includes('&lt;科加斯&gt;') && !loading.includes('<科加斯>'));
  assert.match(renderSelf(selfView({ kr: { 86: { status: 'error', error: 'HTTP 502' } } }), IDX), /取不到韩服数据：HTTP 502/);
  const done = renderSelf(selfView({ kr: { 86: { status: 'done', data: KR } }, items: { 3078: { name: '三相', gold: 3333, into: [], img: '3078.png' } } }), IDX);
  assert.match(done, /韩服绝活/);
  assert.match(done, /A#KR1/);
  assert.match(done, /分均补刀/);
  assert.match(done, /三相/);
  // 打野英雄：有打野路线一节；本服高分对比显示结果
  const route = { start: 'bot', invade: true, roam: { top: 0, mid: 1, bot: 2 }, ganks: [{ t: 180000, zone: 'bot' }], earlyDeaths: 0, firstObj: null };
  const benchGames = [1, 2, 3].map((i) => mkSummary(i + 50, { champ: 64, pos: 'jungle', opp: 254, gold10: 400, jungle: route }));
  const jg = renderSelf(selfView({ champ: 64, bench: { '64_jungle': { at: 1, players: 40, games: benchGames } } }), IDX);
  assert.match(jg, /打野路线/);
  assert.match(jg, /本服高分（3 局）/);
  assert.match(jg, /经济曲线/);
  assert.match(jg, /bph-legend/);
  const none = renderSelf(selfView({ champ: 64, bench: { '64_jungle': { at: 1, players: 40, games: [] } } }), IDX);
  assert.match(none, /翻了 40 个高分玩家/);
  // 折叠状态保持
  assert.match(renderSelf(selfView({ closed: { recs: true } }), IDX), /data-sec="recs" >/);
  // renderBody 的自我页入口
  assert.match(renderBody({ tab: 'self', idx: IDX, self: selfView() }), /英雄深度对比/);
});

test('renderSelf：推荐练的英雄 加载中 / 结果', () => {
  assert.match(renderSelf(selfView({ recs: { pos: 'top', status: 'loading', progress: [3, 40] } }), IDX), /分析中… 3\/40/);
  const res = { envN: 5, opponents: [{ id: 31, n: 5 }], list: [{ id: 86, expected: 0.55, baseWr: 0.5, envLift: 0.05, mine: { n: 5, w: 3 }, score: 0.56, inPool: true, vs: [{ id: 31, wr: 0.6 }] }] };
  const html = renderSelf(selfView({ recs: { pos: 'top', status: 'done', result: res } }), IDX);
  assert.match(html, /适合你的环境/);
  assert.match(html, /你 5 局 60%/);
  assert.match(html, /5 局对局环境/);
});

test(`HISTORY_GAMES 是 60`, () => assert.equal(HISTORY_GAMES, 60));

// ───── 联网：手动指定敌方分路 ─────

test('analyze（联网）：手动把敌方英雄指到别的路，对线对手随之改变', { skip: offline }, async () => {
  const idx = await getChampionIndex();
  const s = {
    localPlayerCellId: 0,
    myTeam: [{ cellId: 0, championId: 86, assignedPosition: 'top' }, { cellId: 1, championId: 64, assignedPosition: 'jungle' }],
    theirTeam: [{ cellId: 5, championId: 31 }, { cellId: 6, championId: 61 }, { cellId: 7, championId: 254 }],
    actions: [], bans: { myTeamBans: [], theirTeamBans: [] },
  };
  const pool = mergePool({}, DEFAULT_POOL, idx);
  const auto = await analyze(s, { pool, skipCross: true });
  assert.equal(auto.laneOpp.id, 31);
  assert.deepEqual(auto.enemyIds, [31, 61, 254]);
  // 其实奥莉安娜在上路：科加斯被挤去别的路
  const manual = await analyze(s, { pool, skipCross: true, enemyPos: { 61: 'top' } });
  assert.equal(manual.laneOpp.id, 61);
  assert.equal(manual.laneOpp.manual, true);
  assert.notEqual(manual.enemyByPos.top.id, 31);
  assert.ok(Object.values(manual.enemyByPos).some((e) => e.id === 31 && !e.manual));
  const html = renderBody({ tab: 'rec', analysis: manual, idx, pool, tier: manual.tier });
  assert.match(html, /data-act="enemy-pos"/);
  assert.match(html, /重置/);
  assert.match(html, /手动指定/);
});

// ───── 单局报告 ─────

test('gameReport：和平时（同英雄≥3 局，否则同位置）比，挑出好坏点', () => {
  const usual = Array.from({ length: 4 }, (_, i) => mkSummary(i + 2, { d: 3, cs: 180, gold10: 100 }));
  const bad = mkSummary(1, { d: 8, cs: 120, gold10: -700, deaths: [{ t: 100000, zone: 'top', solo: true }, { t: 300000, zone: 'top', solo: true }, { t: 700000, zone: 'river', solo: false }] });
  const r = gameReport(bad, [bad, ...usual], krAggregate(KR, 'top'));
  assert.deepEqual(r.base, { n: 4, by: 'champ' });
  assert.equal(r.early, 3);
  near(r.avgEarly, 0);
  const text = r.highlights.map((x) => `${x.level}:${x.text}`).join('\n');
  assert.match(text, /bad:分均补刀 4\.0，比你平时少 2\.0/);
  assert.match(text, /bad:死了 8 次，比平时多 5\.0 次/);
  assert.match(text, /bad:前 14 分钟死了 3 次/);
  assert.match(text, /bad:10 分钟比对线对手少 700 经济（平时 \+100）/);
  assert.match(text, /warn:补刀比韩服绝活少/);
  assert.ok(r.highlights.findIndex((x) => x.level !== 'bad') > 3, '坏的排前面');
  assert.ok(r.rows.every((x) => !['wr', 'mins', 'dtpm'].includes(x.key)));
  assert.equal(r.krRows.find((x) => x.key === 'csm').ref, 8);
  assert.equal(r.lane[1][0], 10);
  near(r.lane[1][1].gold, -700);
  near(r.lane[1][2].gold, 100);
  // 这个英雄不到 3 局：和同位置比
  const other = mkSummary(9, { champ: 24, gold10: 900, cs: 260 });
  const r2 = gameReport(other, [other, ...usual]);
  assert.equal(r2.base.by, 'pos');
  assert.ok(r2.highlights.every((x) => x.level === 'good'));
  assert.deepEqual(r2.krRows, []);
});

test('reportGame / renderSelf：默认最新一局，可选别的局；单局报告一节', () => {
  const v = selfView();
  assert.equal(reportGame(v).id, v.history.games[0].id);
  assert.equal(reportGame({ ...v, reportId: 11 }).id, 11);
  assert.equal(reportGame({ ...v, reportId: 999 }).id, v.history.games[0].id);
  assert.equal(reportGame({}), null);
  const html = renderSelf({ ...v, reportId: 11 }, IDX);
  assert.match(html, /data-sec="report"/);
  assert.match(html, /<option value="11" selected>/);
  assert.match(html, /和对线对手比/);
  assert.match(html, /这局一次没死/);
  assert.ok(!html.includes('undefined'));
  assert.match(renderSelf({ ...v, reportId: 1 }, IDX), /这局的死亡（1 次）[\s\S]*3:20[\s\S]*河道[\s\S]*被单杀/);
});

// ───── 目标追踪 ─────

test('GOAL_METRICS / goalMet / goalText：各指标取值，越高 / 越低越好', () => {
  const g = mkSummary(1, { cs10: 5, gold10: 300, deaths: [{ t: 100000, zone: 'top', solo: true }, { t: 900000, zone: 'top', solo: true }], d: 4 });
  assert.equal(GOAL_METRICS.cs10.get(g), 75);
  assert.equal(GOAL_METRICS.early.get(g), 1);
  near(GOAL_METRICS.gd10.get(g), 300);
  near(GOAL_METRICS.kp.get(g), 6 / 20);
  assert.equal(GOAL_METRICS.gd10.get(mkSummary(2, { opp: 0 })), null);
  assert.equal(GOAL_METRICS.early.get({ ...g, curve: null }), null);
  assert.equal(goalMet({ metric: 'cs10', target: 70 }, 75), true);
  assert.equal(goalMet({ metric: 'early', target: 1 }, 2), false);
  assert.equal(goalMet({ metric: 'early', target: 1 }, 1), true);
  assert.equal(goalMet({ metric: 'nope', target: 1 }, 1), null);
  assert.equal(goalMet({ metric: 'cs10', target: 70 }, null), null);
  assert.equal(goalText({ metric: 'cs10', target: 70, pos: 'top' }), '10 分钟补刀 ≥ 70（上单）');
  assert.equal(goalText({ metric: 'kp', target: 0.55, pos: '' }), '参团率 ≥ 55%');
});

test('goalProgress：按时间从旧到新、滚动平均、最近 10 局 vs 之前 10 局', () => {
  // 25 局上单：前 15 局 10 分钟补刀 60（没达标），后 10 局 75（达标）；另有 1 局打野不算
  const games = [
    ...Array.from({ length: 15 }, (_, i) => mkSummary(i + 1, { cs10: -10 })),
    ...Array.from({ length: 10 }, (_, i) => mkSummary(i + 16, { cs10: 5 })),
    mkSummary(99, { pos: 'jungle' }),
  ].reverse();
  const p = goalProgress(games, { metric: 'cs10', target: 70, pos: 'top' });
  assert.equal(p.points.length, 25);
  assert.equal(p.points[0].id, 1);
  assert.equal(p.points[0].met, false);
  assert.equal(p.points[24].met, true);
  assert.deepEqual(p.recent, { n: 10, met: 10 });
  assert.deepEqual(p.prev, { n: 10, met: 0 });
  near(p.avg[17].y, (60 * 2 + 75 * 3) / 5);
  assert.equal(p.avg[0].n, 1);
  assert.equal(goalProgress(games, { metric: 'cs10', target: 70 }, 5).points.length, 5);
  assert.equal(goalProgress(games, { metric: 'nope', target: 1 }), null);
});

test('suggestGoals：挑最弱的几项，不重复已有目标，局数太少不推荐', () => {
  const games = Array.from({ length: 8 }, (_, i) => mkSummary(i + 1, { cs10: -10, gold10: -200, d: 7,
    deaths: [{ t: 100000, zone: 'top', solo: true }, { t: 200000, zone: 'top', solo: true }] }));
  const s = suggestGoals(games, [], 'top');
  assert.deepEqual(s.map((x) => [x.metric, x.target]), [['early', 1], ['cs10', 65], ['gd10', 0]]); // 补刀 60 → 目标 65
  assert.ok(s.every((x) => x.pos === 'top' && x.why));
  const s2 = suggestGoals(games, [{ metric: 'early', target: 1, pos: 'top' }], 'top');
  assert.ok(!s2.some((x) => x.metric === 'early'));
  assert.deepEqual(suggestGoals(games.slice(0, 3), [], 'top'), []);
  assert.ok(!suggestGoals(games.map((g) => ({ ...g, pos: 'jungle' })), [], 'jungle').some((x) => x.metric === 'cs10'), '打野不推荐补刀目标');
  // 不限位置时：补刀目标按打得最多的单人线 / 射手定，只算那条线（打野、辅助的补刀不会把平均拉低）
  const mixed = [...games.slice(0, 6), ...Array.from({ length: 8 }, (_, i) => mkSummary(i + 50, { pos: 'utility', cs10: -60 }))];
  const cs = suggestGoals(mixed, [], '').find((x) => x.metric === 'cs10');
  assert.deepEqual([cs.pos, cs.target], ['top', 65]);
  assert.match(cs.why, /上单现在平均 60/);
  assert.ok(!suggestGoals(mixed.filter((g) => g.pos === 'utility'), [], '').some((x) => x.metric === 'cs10'));
});

test('renderSelf：目标追踪（进度、图、推荐、自定义）和单局报告里的达标情况', () => {
  const v = selfView({ goals: [{ metric: 'early', target: 0, pos: 'top' }, { metric: 'cs10', target: 999, pos: '' }] });
  const html = renderSelf(v, IDX);
  assert.match(html, /data-sec="goals"/);
  assert.match(html, /前 14 分钟死亡 ≤ 0（上单）/);
  assert.match(html, /最近 5 局达标 <b>0<\/b> 局/);
  assert.match(html, /bph-ref/);
  assert.match(html, /bph-miss/);
  assert.match(html, /第 1 局 · /);
  assert.match(html, /data-act="goal-rm" data-i="1"/);
  assert.match(html, /id="bph-goal-metric"/);
  // 单局报告：上单那局两个目标都显示；打野那局只显示不限位置的目标
  assert.match(html, /目标：<span class="bph-chip bad">✖ 前 14 分钟死亡 ≤ 0（上单）：1<\/span><span class="bph-chip bad">✖ 10 分钟补刀 ≥ 999：70/);
  assert.match(renderSelf({ ...v, reportId: 11 }, IDX), /目标：<span class="bph-chip bad">✖ 10 分钟补刀 ≥ 999：70<\/span><\/div>/);
  // 整数指标的刻度不会出现重复的 0 0 1 1
  assert.ok(!/>0<\/text>[^]*?>0<\/text>[^]*?>1<\/text>[^]*?>1<\/text>/.test(html.slice(html.indexOf('data-sec="goals"'), html.indexOf('10 分钟补刀 ≥ 999 <button'))));
  assert.match(renderSelf(selfView(), IDX), /还没有目标/);
});

// ───── 打野路线图 ─────

test('summarizeGame（v2）：前 10 分钟位置、参与的击杀 / 阵亡、我方资源、死亡的位置和击杀者', () => {
  const positions = { 1: { 2: { x: 3800, y: 7900 } }, 3: { 2: { x: 7700, y: 4100 } } };
  const events = [
    kill(200000, 2, 7, [], { x: 4000, y: 8000 }), // 我（2 号打野）击杀
    kill(260000, 3, 8, [2], { x: 7400, y: 7300 }), // 助攻
    kill(400000, 7, 2, [6, 8], { x: 9866, y: 4414 }), // 阵亡：被 7 号带 6、8 号击杀
    kill(700000, 3, 9, [], { x: 1000, y: 1000 }), // 没参与
    kill(900000, 0, 2, [], { x: 5000, y: 5000 }), // 10 分钟后被塔杀：只进死亡清单
    { type: 'ELITE_MONSTER_KILL', timestamp: 330000, killerId: 2, monsterType: 'DRAGON', position: { x: 9866, y: 4414 } },
    { type: 'ELITE_MONSTER_KILL', timestamp: 340000, killerId: 7, monsterType: 'HORDE', position: { x: 5000, y: 10000 } },
  ];
  const g = summarizeGame(mkLcuGame(1, { me: 2 }), mkLcuTimeline({ positions, events }), 'me', ROLES);
  assert.equal(g.v, SUMMARY_VERSION);
  assert.equal(g.route.path.length, 11);
  assert.deepEqual(g.route.path[1], [3800, 7900]);
  assert.deepEqual(g.route.path[3], [7700, 4100]);
  assert.deepEqual(g.route.early.map((e) => [e.t, e.type]), [[200000, 'kill'], [260000, 'assist'], [400000, 'death']]);
  assert.deepEqual(g.route.objs, [{ t: 330000, type: 'DRAGON', xy: [9866, 4414] }]); // 对面拿的虚空巢虫不算
  assert.deepEqual(g.deaths.map((d) => [d.t, d.by, d.with, d.xy]), [[400000, 254, [31, 61], [9866, 4414]], [900000, 0, [], [5000, 5000]]]);
  assert.equal(summarizeGame(mkLcuGame(2), null, 'me', ROLES).route, null);
});

test('routeMap：叠加多局 / 单局细节，红色方翻转成蓝色方视角（上路还是上路）', () => {
  const g = (id, team, path, extra = {}) => ({ id, team, t: id * 1e9, win: true, route: { path, early: [], objs: [], ...extra } });
  const blue = g(1, 100, [null, [3800, 7900], [4000, 8000]]);
  const red = g(2, 200, [null, [7000, 11100], null]); // 沿反对角线翻转后 = (3800, 7900)
  const html = routeMap([blue, red], { version: '1' });
  assert.match(html, /img\/map\/map11\.png/);
  const paths = [...html.matchAll(/<path class="bph-line bph-s1 bph-route-faint" d="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(paths.length, 2);
  assert.ok(paths[0].startsWith('M61.2,112.8'), paths[0]);
  assert.equal(paths[1], 'M61.2,112.8');
  assert.ok(!html.includes('class="bph-min '), '叠加时不标分钟数');
  // 不翻转时在原位置
  assert.ok(routeMap([red], { mirror: false }).includes('M112.8,61.2'));
  // 红色方在上路（左上角）的位置翻转后还在上路；小龙坑（下河道）翻转后还在下河道
  const topRed = routeMap([g(5, 200, [null, [1500, 13500]])]).match(/d="M([\d.]+),([\d.]+)"/);
  assert.ok(Number(topRed[1]) < 40 && Number(topRed[2]) < 40, `上路应在左上：${topRed[0]}`);
  const drake = routeMap([g(6, 200, [null, [9866, 4414]])]).match(/d="M([\d.]+),([\d.]+)"/);
  assert.ok(Number(drake[1]) > 140 && Number(drake[2]) > 140, `小龙坑应在右下：${drake[0]}`);
  // 单局：分钟数、击杀 / 阵亡、资源
  const one = routeMap([g(3, 100, [null, [3800, 7900], [5000, 6000]], {
    early: [{ t: 150000, type: 'kill', xy: [5000, 6000] }, { t: 400000, type: 'death', xy: [9866, 4414] }],
    objs: [{ t: 330000, type: 'DRAGON', xy: [9866, 4414] }, { t: 340000, type: 'HORDE', xy: [5007, 10471] }, { t: 350000, type: 'HORDE', xy: [5007, 10471] }],
  })], { detail: true, cls: 'bph-s2' });
  assert.equal((one.match(/bph-objmark/g) ?? []).length, 2, '巢虫只标一次');
  assert.match(one, /class="bph-min bph-s2"[^>]*><title>1 分钟/);
  assert.match(one, /bph-killmark[^>]*><title>2:30 击杀/);
  assert.match(one, /bph-deathmark[^>]*>✖<title>6:40 阵亡/);
  assert.match(one, /我方拿下小龙/);
  assert.equal(routeMap([g(4, 100, null)]).includes('<path'), false);
});

test('renderSelf：打野路线分红蓝方，各有对比表和路线图（你 / 本服高分），可选单局', () => {
  const j = { start: 'top', invade: false, roam: { top: 1, mid: 0, bot: 1 }, ganks: [{ t: 200000, zone: 'bot' }], earlyDeaths: 0, firstObj: null };
  // 蓝色方：1 分钟在蓝buff（蓝开）；红色方：1 分钟在红色方自己的红buff（红开）
  const blueRoute = { path: [null, [3800, 7950], [3800, 6500], [8400, 2750], [9000, 1300], [9000, 1200]], early: [], objs: [] };
  const redRoute = { path: [null, [7101, 10850], [7852, 9471], [6317, 12100], [5000, 13400], [5000, 13500]], early: [], objs: [] };
  const v = selfView({ champ: 64 });
  v.history.games = v.history.games.map((x) => (x.pos !== 'jungle' ? x
    : x.id === 12 ? { ...x, team: 200, jungle: j, route: redRoute } : { ...x, team: 100, jungle: j, route: blueRoute }));
  const benchGames = [1, 2].map((i) => ({ ...mkSummary(i + 50, { champ: 64, pos: 'jungle', opp: 254 }), team: 200, jungle: j, route: redRoute }));
  const html = renderSelf({ ...v, bench: { '64_jungle': { at: 1, players: 9, games: benchGames } } }, IDX);
  const jungle = html.slice(html.indexOf('打野路线'));
  assert.match(jungle, /蓝色方[\s\S]*红色方/);
  assert.match(jungle, /起手<\/td><td>蓝开 100%<\/td><td>—<\/td>/); // 蓝色方：你 2 局都蓝开，本服高分没有蓝色方的对局
  assert.match(jungle, /起手<\/td><td>红开 100%<\/td><td>红开 100%<\/td>/);
  assert.match(jungle, /data-act="route-mine" data-side="blue"/);
  assert.match(jungle, /data-act="route-bench" data-side="red"/);
  assert.match(jungle, /本服高分<\/div><div class="bph-dim">没有在蓝色方的对局/);
  assert.match(jungle, /bph-route-ghost/); // 蓝色方你有 2 局：典型一局 + 1 条淡线
  assert.match(jungle, /最典型的一局 \+ 其他 1 局/);
  // 选了蓝色方的某一局：只画那一局
  const single = renderSelf({ ...v, routeMine: { blue: 11 } }, IDX);
  assert.match(single, /<option value="11" selected>/);
  // 旧格式的对局（有打野摘要但没有位置数据）：提示同步，不说"没有对局"
  assert.match(renderSelf(selfView({ champ: 64 }), IDX), /这几局没有位置数据/);
});

// ───── 死亡复盘 ─────

test('classifyDeath：被打野抓 / 被对线对手单杀 / 被单杀 / 两人 / 团战 / 防御塔，阶段和当时经济差', () => {
  const g = mkSummary(1, { gold10: -200 }); // 上单盖伦，对线科加斯(31)，对面打野蔚(254)
  const c = (d) => classifyDeath(g, { zone: 'top', solo: false, xy: [0, 0], with: [], ...d });
  assert.equal(c({ t: 300000, by: 254, with: [31] }).kind, 'gank');
  assert.equal(c({ t: 300000, by: 31 }).kind, 'solo-opp');
  assert.equal(c({ t: 300000, by: 61 }).kind, 'solo');
  assert.equal(c({ t: 300000, by: 61, with: [21] }).kind, 'duo');
  assert.equal(c({ t: 300000, by: 61, with: [21, 254] }).kind, 'fight');
  assert.equal(c({ t: 300000, by: 0 }).kind, 'other');
  assert.equal(c({ t: 300000, by: 31 }).phase, 'lane');
  assert.equal(c({ t: 1000000, by: 31 }).phase, 'mid');
  assert.equal(c({ t: 1600000, by: 31 }).phase, 'late');
  near(c({ t: 600000, by: 31 }).gd, -200);
  assert.deepEqual(c({ t: 300000, by: 254, with: [0, 31] }).killers, [254, 31]);
  // 我是打野：被对面打野杀不算"被抓"
  const jg = mkSummary(2, { champ: 64, pos: 'jungle', opp: 254 });
  assert.equal(classifyDeath(jg, { t: 200000, by: 254, with: [], zone: 'jungle' }).kind, 'solo-opp');
  // 旧格式：只有 solo
  assert.equal(classifyDeath(g, { t: 1, zone: 'top', solo: true }).kind, 'solo');
  assert.equal(classifyDeath(g, { t: 1, zone: 'top', solo: false }).kind, 'multi');
});

test('deathReview：统计各类次数，找出最常见的"阶段 + 死法 + 地点"', () => {
  const gank = (t) => ({ t, zone: 'river', solo: false, by: 254, with: [31], xy: [1, 1] });
  const games = [
    mkSummary(1, { deaths: [gank(300000), gank(400000)] }),
    mkSummary(2, { deaths: [gank(500000), { t: 1600000, zone: 'mid', solo: false, by: 61, with: [21, 254] }] }),
    mkSummary(3, { deaths: [] }),
    { ...mkSummary(4, { deaths: [gank(1)] }), curve: null }, // 没时间线的不算
  ];
  const r = deathReview(games);
  assert.equal(r.n, 3);
  assert.equal(r.total, 4);
  assert.deepEqual(r.byKind, { gank: 3, fight: 1 });
  assert.deepEqual(r.top, { phase: 'lane', kind: 'gank', zone: 'river', count: 3 });
  assert.equal(deathReview(games.slice(2)).top, null);
  const ins = selfInsights({ review: { ...r, top: { ...r.top, count: 5 } } });
  assert.match(ins[0].text, /有 5 次是对线期在河道被打野抓/);
});

test('renderSelf：死亡复盘一节、回放按钮、回放询问 / 进度 / 跳转结果', () => {
  const v = selfView();
  v.history.games[0] = mkSummary(1, { deaths: [{ t: 432000, zone: 'river', solo: false, by: 254, with: [31], xy: [1, 1] }] });
  const html = renderSelf(v, IDX);
  assert.match(html, /data-sec="deaths"/);
  assert.match(html, /被打野抓/);
  assert.match(html, /data-act="replay" data-game="1" data-t="432" data-secs="1800"/);
  assert.match(html, /当时经济差/);
  const prompt = renderSelf({ ...v, replayPrompt: { gameId: 1, t: 432, secs: 1800 } }, IDX);
  assert.match(prompt, /自动跳到 <b>7:12<\/b> 前 15 秒/);
  assert.match(prompt, /data-act="replay-go" data-seek="1"/);
  const req = { gameId: 1, t: 432, secs: 1800, seek: true };
  const bar = (jobs, replaySeek, r = req) => renderSelf({ ...v, replayReq: r, jobs: { replay: jobs }, replaySeek }, IDX);
  assert.match(bar({ gameId: 1, status: 'running', step: '下载回放', progress: 42.4 }), /回放：下载回放 42%/);
  assert.match(bar({ gameId: 1, status: 'error', error: '服务器上已经没有这局的回放了' }), /回放失败：服务器上已经没有/);
  assert.match(bar({ gameId: 1, status: 'done' }, { status: 'waiting', t: 432 }), /加载好后会自动跳到 6:57/);
  assert.match(bar({ gameId: 1, status: 'done' }, { status: 'done', t: 432 }), /回放已跳到 6:57/);
  assert.match(bar({ gameId: 1, status: 'done' }, { status: 'timeout', t: 432 }), /没能自动跳转[\s\S]*6:57/);
  assert.match(bar({ gameId: 1, status: 'done' }, null, { ...req, seek: false }), /把进度拖到 <b>6:57<\/b>/);
  assert.ok(!bar({ gameId: 2, status: 'done' }).includes('回放已'), '别的局的回放状态不显示');
});

test('jungleOf：旧摘要（没有起手 / 路线字段）用每分钟位置和红蓝方补上；新摘要原样返回', () => {
  const old = { team: 200, jungle: { start: 'top', invade: false }, route: { path: [null, [7101, 10850], [7852, 9471], null, [6317, 12100]] } };
  const j = jungleOf(old);
  assert.equal(j.team, 200);
  assert.equal(j.firstCamp, 'redBuff');
  assert.deepEqual(j.camps, ['redBuff', 'raptors', 'krugs']);
  assert.equal(j.path.length, 5);
  assert.equal(j.start, 'top');
  const fresh = { team: 100, jungle: { team: 100, firstCamp: 'blueBuff', camps: ['blueBuff'], path: [null] } };
  assert.equal(jungleOf(fresh), fresh.jungle);
  assert.equal(jungleOf({ jungle: null }), null);
});
