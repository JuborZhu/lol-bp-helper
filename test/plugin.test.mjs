// 运行：node --test bp-helper/test/plugin.test.mjs   （联网测试可用 BPH_OFFLINE=1 跳过）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  shrink, matchupWinRate, scoreCandidate, banSuggestions, pickOrder, inferRoles, teamEstimate,
  findChampion, mergePool, renderBody, analyze, getChampionIndex, lolaKey, DEFAULT_POOL, POSITIONS,
  positionCandidates, mergeSynergies, mapZone, junglePathGame, summarizeJungle, laneGame, summarizeLane,
  parseMatchList, gamePlayers, scoutGame, fetchMatchHistory,
  campAt, campName, startOf, summarizeJungleSide, summarizeJungleBySide,
} from '../index.js';

const offline = process.env.BPH_OFFLINE === '1';
const logit = (p) => Math.log(p / (1 - p));
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('shrink：无样本时等于先验，大样本时接近观测值', () => {
  assert.equal(shrink(0, 0, 0.5), 0.5);
  assert.ok(Math.abs(shrink(6000, 10000, 0.5) - 0.6) < 0.002);
  assert.equal(shrink(60, 100, 0.5, 100), 0.55);
});

test('matchupWinRate：优先用我方对位表，缺失时用对手表反算', () => {
  const mine = { base: { play: 1000, winRate: 0.5 }, counters: { 2: [400, 240] } };
  const theirs = { base: { play: 1000, winRate: 0.5 }, counters: { 1: [300, 120] } };
  const a = matchupWinRate(mine, theirs, 1, 2);
  assert.equal(a.src, 'mine');
  assert.equal(a.raw, 0.6);
  assert.equal(a.wr, shrink(240, 400, 0.5));
  const b = matchupWinRate({ base: mine.base, counters: {} }, theirs, 1, 2);
  assert.equal(b.src, 'theirs');
  assert.equal(b.raw, 0.6);
  const c = matchupWinRate(null, null, 1, 2);
  assert.equal(c.play, 0);
  assert.equal(c.wr, 0.5);
});

test('scoreCandidate：无对线无队友时等于收缩后的平均胜率', () => {
  const m = { base: { play: 10000, winRate: 0.52 }, counters: {} };
  const s = scoreCandidate({ id: 1, matchups: m, allies: [], roles: {} });
  near(s.score, shrink(5200, 10000, 0.5));
  assert.equal(s.parts.lane, null);
});

test('scoreCandidate：对线修正与配合修正的方向正确，缺数据的队友不影响分数', () => {
  const m = { base: { play: 10000, winRate: 0.5 }, counters: { 9: [1000, 600] } };
  const base = scoreCandidate({ id: 1, matchups: m, allies: [], roles: {} }).score;
  const withLane = scoreCandidate({ id: 1, matchups: m, laneOpp: 9, allies: [], roles: {} });
  assert.ok(withLane.score > base, '对位 60% 应提高综合分');

  const roles = { 7: { jungle: { winRate: 0.5 } }, 8: { utility: { winRate: 0.5 } } };
  const synergies = { jungle: { 7: [2000, 1200] } }; // 和 7 号打野组合 60%，预期 50%
  const s = scoreCandidate({
    id: 1, matchups: m, synergies, roles,
    allies: [{ id: 7, pos: 'jungle' }, { id: 8, pos: 'utility' }],
  });
  assert.ok(s.score > base);
  const j = s.parts.synergy.find((x) => x.ally === 7);
  const u = s.parts.synergy.find((x) => x.ally === 8);
  assert.ok(j.lift > 0);
  assert.equal(u.wr, null);
  assert.equal(u.lift, 0);
  // 只有 7 号贡献：综合 logit = 基础 + (logit(组合) − logit(预期))
  near(logit(s.score), logit(base) + logit(j.wr) - logit(0.5), 1e-9);
});

test('scoreCandidate：组合修正扣除队友自身强度（强势队友不等于配合好）', () => {
  const m = { base: { play: 10000, winRate: 0.5 }, counters: {} };
  const roles = { 7: { jungle: { winRate: 0.55 } } };
  // 组合胜率 55% 恰好等于"我 50% + 队友 55%"独立叠加的预期 → 无配合加成
  const synergies = { jungle: { 7: [100000, 55000] } };
  const s = scoreCandidate({ id: 1, matchups: m, synergies, roles, allies: [{ id: 7, pos: 'jungle' }] });
  assert.ok(Math.abs(s.parts.synergy[0].lift) < 0.002);
});

test('scoreCandidate：跨分路修正按敌方视角换算，缺行的不影响分数', () => {
  const m = { base: { play: 10000, winRate: 0.5 }, counters: {} };
  const base = scoreCandidate({ id: 1, key: 'garen', matchups: m, allies: [], roles: {} }).score;
  // 敌方打野对盖伦 45%（预期 48% ⇒ 盖伦平均 52%）⇒ 盖伦对他 55%，比平均高
  const cross = [{ enemy: 254, rows: { garen: [5000, 0.45, 0.48] } }, { enemy: 61, rows: {} }];
  const s = scoreCandidate({ id: 1, key: 'garen', matchups: m, cross, allies: [], roles: {} });
  const vi = s.parts.cross.find((x) => x.enemy === 254);
  near(vi.wr, shrink(0.55 * 5000, 5000, 0.52));
  assert.ok(vi.lift > 0.025 && vi.lift < 0.03);
  assert.equal(s.parts.cross.find((x) => x.enemy === 61).wr, null);
  near(logit(s.score), logit(base) + logit(vi.wr) - logit(0.52), 1e-9);
});

test('scoreCandidate：parts.lift 记录三项各自的胜率差，缺数据为 null', () => {
  const m = { base: { play: 10000, winRate: 0.5 }, counters: { 9: [1000, 600] } };
  const none = scoreCandidate({ id: 1, matchups: m, allies: [], roles: {} });
  assert.deepEqual(none.parts.lift, { lane: null, cross: null, synergy: null });
  const s = scoreCandidate({
    id: 1, key: 'garen', matchups: m, laneOpp: 9, roles: { 7: { jungle: { winRate: 0.5 } } },
    cross: [{ enemy: 254, rows: { garen: [5000, 0.45, 0.48] } }],
    synergies: { jungle: { 7: [2000, 900] } }, allies: [{ id: 7, pos: 'jungle' }],
  });
  near(s.parts.lift.lane, s.parts.lane.wr - 0.5);
  near(s.parts.lift.cross, s.parts.cross[0].lift);
  assert.ok(s.parts.lift.synergy < 0, '组合 45% 低于预期 50%');
  // 对位表里没有该对手：对线没有数据，不算"克对线"
  assert.equal(scoreCandidate({ id: 1, matchups: m, laneOpp: 99, allies: [], roles: {} }).parts.lift.lane, null);
});

test('positionCandidates：只取该位置场次占比够的英雄', () => {
  const roles = {
    1: { top: { play: 9000 } },
    2: { top: { play: 960 }, middle: { play: 5000 } },
    3: { top: { play: 40 } }, // 0.4% < 0.5%
    4: { middle: { play: 100 } },
  };
  assert.deepEqual(positionCandidates(roles, 'top').sort(), [1, 2]);
  assert.deepEqual(positionCandidates(roles, 'middle').sort(), [2, 4]);
  assert.deepEqual(positionCandidates(roles, 'utility'), []);
});

test('mergeSynergies：自己表里没有的队友，用队友那一侧的组合数据补上', () => {
  const allies = [{ id: 7, pos: 'jungle' }, { id: 8, pos: 'utility' }];
  const own = { jungle: { 7: [100, 60] } };
  const allySyn = { 7: { top: { 1: [999, 1] } }, 8: { top: { 1: [300, 170] }, middle: { 1: [5, 5] } } };
  const out = mergeSynergies(own, 1, 'top', allies, allySyn);
  assert.deepEqual(out.jungle[7], [100, 60], '自己表里有的优先');
  assert.deepEqual(out.utility[8], [300, 170]);
  assert.deepEqual(own, { jungle: { 7: [100, 60] } }, '不改原对象');
  assert.deepEqual(mergeSynergies(null, 1, 'top', allies, {}), {});
});

test('lolaKey：英文 id 转小写，悟空特殊处理', () => {
  assert.equal(lolaKey('MonkeyKing'), 'wukong');
  assert.equal(lolaKey('DrMundo'), 'drmundo');
  assert.equal(lolaKey('LeeSin'), 'leesin');
});

test('banSuggestions：按 遇到概率 × 胜率差 排序，排除不可 ban 的和打不过我的', () => {
  const t = {
    id: 1,
    matchups: {
      base: { play: 10000, winRate: 0.5 },
      // 2：常见且克我；3：更克我但很少见；4：被我克；5：克我但已被 ban
      counters: { 2: [3000, 1350], 3: [200, 60], 4: [3000, 1800], 5: [3000, 1200] },
    },
  };
  const out = banSuggestions([t], new Set([5]));
  assert.deepEqual(out.map((b) => b.id), [2, 3]);
  assert.ok(out[0].hits[0].delta < 0);
  near(out[0].hits[0].share, 3000 / 9200);
});

test('banSuggestions：多个保护目标时取平均威胁', () => {
  const mk = (cnt) => ({ base: { play: 1, winRate: 0.5 }, counters: cnt });
  const out = banSuggestions([
    { id: 1, matchups: mk({ 9: [1000, 400] }) },
    { id: 2, matchups: mk({ 9: [1000, 500], 8: [1000, 450] }) },
  ], new Set());
  assert.equal(out[0].id, 9);
  assert.equal(out[0].hits.length, 2);
  assert.deepEqual(banSuggestions([{ id: 1, matchups: null }], new Set()), []);
});

test('pickOrder：计算我是第几手、前后的敌方人数', () => {
  const myTeam = [0, 1, 2, 3, 4].map((c) => ({ cellId: c }));
  const order = [0, 5, 6, 1, 2, 7, 8, 3, 4, 9];
  const session = {
    localPlayerCellId: 1,
    myTeam,
    actions: [
      [{ type: 'ban', actorCellId: 0 }, { type: 'ban', actorCellId: 5 }],
      ...order.map((c) => [{ type: 'pick', actorCellId: c }]),
    ],
  };
  assert.deepEqual(pickOrder(session), { index: 4, total: 10, enemyBefore: 2, enemyAfter: 3 });
  assert.equal(pickOrder({ ...session, localPlayerCellId: 42 }), null);
});

test('inferRoles：固定分路优先，其余按分路占比最大似然', () => {
  const roles = {
    10: { top: { roleRate: 0.9 }, middle: { roleRate: 0.1 } },
    20: { top: { roleRate: 0.6 }, middle: { roleRate: 0.4 } },
    30: { utility: { roleRate: 1 } },
  };
  const r = inferRoles([{ key: 'a', champ: 10 }, { key: 'b', champ: 20 }, { key: 'c', champ: 30 }], roles);
  assert.equal(r.get('a').pos, 'top');
  assert.equal(r.get('b').pos, 'middle');
  assert.equal(r.get('c').pos, 'utility');
  const f = inferRoles([{ key: 'a', champ: 10, fixed: 'jungle' }, { key: 'b', champ: 20 }], roles);
  assert.equal(f.get('a').pos, 'jungle');
  assert.equal(f.get('b').pos, 'top');
});

test('teamEstimate：两路对称时为 50%，空时为 null', () => {
  assert.equal(teamEstimate([]), null);
  near(teamEstimate([{ mu: { wr: 0.6 } }, { mu: { wr: 0.4 } }, { mu: null }]).p, 0.5, 1e-12);
});

const miniIdx = { version: '1', byId: {
  31: { id: 31, alias: 'Chogath', name: '科加斯', title: '虚空恐惧', img: 'Chogath.png' },
  266: { id: 266, alias: 'Aatrox', name: '亚托克斯', title: '暗裔剑魔', img: 'Aatrox.png' },
  114: { id: 114, alias: 'Fiora', name: '菲奥娜', title: '无双剑姬', img: 'Fiora.png' },
  21: { id: 21, alias: 'MissFortune', name: '厄运小姐', title: '赏金猎人', img: 'MissFortune.png' },
} };

test('findChampion：外号、中文名、称号、英文 id、唯一子串', () => {
  assert.equal(findChampion(miniIdx, '大虫子').id, 31);
  assert.equal(findChampion(miniIdx, '女枪').id, 21);
  assert.equal(findChampion(miniIdx, '剑姬').id, 114);
  assert.equal(findChampion(miniIdx, '亚托克斯').id, 266);
  assert.equal(findChampion(miniIdx, '无双剑姬').id, 114);
  assert.equal(findChampion(miniIdx, 'aatrox').id, 266);
  assert.equal(findChampion(miniIdx, '剑'), null); // 多个都含"剑"，不唯一
  assert.equal(findChampion(miniIdx, ''), null);
});

test('mergePool：并入默认英雄、去重、保留已有顺序，未知 id 忽略', () => {
  const out = mergePool({ top: [114, 266] }, { top: ['Chogath', 'Fiora', 'NoSuchChamp'], bottom: ['MissFortune'] }, miniIdx);
  assert.deepEqual(out.top, [114, 266, 31]);
  assert.deepEqual(out.bottom, [21]);
});

test('renderBody：未选人提示、转义输入、加载失败提示', () => {
  const idx = { version: '1', byId: { 1: { id: 1, alias: 'X', name: '<b>坏名字</b>', title: 't', img: 'X.png' } } };
  assert.match(renderBody({ tab: 'rec', analysis: null, idx, pool: {}, tier: 'emerald_plus' }), /进入选人后会自动分析/);
  const pool = renderBody({ tab: 'pool', analysis: null, idx, pool: { top: [1] }, tier: 'emerald_plus' });
  assert.ok(!pool.includes('<b>坏名字</b>'));
  assert.ok(pool.includes('&lt;b&gt;坏名字'));
  assert.match(renderBody({ tab: 'rec', idx: null, error: 'x' }), /加载失败/);
});

// ───── 对手分析（加载界面）：合成的客户端战绩 / 时间线 ─────

const BLUE_BUFF = { x: 3800, y: 7900 }; // 蓝色方上半区野区
const RED_BUFF = { x: 7700, y: 4100 }; // 蓝色方下半区野区
const BOT_LANE = { x: 9000, y: 1200 };
const TOP_LANE = { x: 1500, y: 11000 };
const MID_LANE = { x: 7400, y: 7300 };

/** positions: { 分钟: { pid: {x,y} } }；events: [{ ...事件, timestamp }] → 客户端时间线格式。 */
function mkTimeline(positions, events = [], minutes = 15) {
  const frames = [];
  for (let m = 0; m <= minutes; m++) {
    const pf = {};
    for (const [pid, pos] of Object.entries(positions[m] ?? {})) pf[pid] = { participantId: Number(pid), position: pos };
    frames.push({ timestamp: m * 60000 + 30, participantFrames: pf, events: events.filter((e) => Math.floor(e.timestamp / 60000) === m) });
  }
  return { frames };
}
const kill = (t, killerId, victimId, assists = [], position = BOT_LANE) => ({ type: 'CHAMPION_KILL', timestamp: t, killerId, victimId, assistingParticipantIds: assists, position });

test('mapZone：兵线、河道、野区、基地', () => {
  assert.equal(mapZone(BLUE_BUFF), 'jungle');
  assert.equal(mapZone(RED_BUFF), 'jungle');
  assert.equal(mapZone({ x: 9866, y: 4414 }), 'river'); // 小龙坑
  assert.equal(mapZone({ x: 5007, y: 10471 }), 'river'); // 大龙坑
  assert.equal(mapZone({ x: 1500, y: 13500 }), 'top');
  assert.equal(mapZone({ x: 6000, y: 13800 }), 'top');
  assert.equal(mapZone({ x: 13500, y: 1500 }), 'bot');
  assert.equal(mapZone({ x: 13300, y: 7000 }), 'bot');
  assert.equal(mapZone(MID_LANE), 'mid');
  assert.equal(mapZone({ x: 6943, y: 5422 }), 'jungle'); // 蓝色方 F6 不算中路
  assert.equal(mapZone({ x: 1000, y: 1000 }), 'base');
  assert.equal(mapZone({ x: 14000, y: 14000 }), 'base');
});

test('junglePathGame：开野方向、入侵、游走、抓人、第一个资源', () => {
  // 蓝色方打野（2 号）：上半区开 → 4 分钟去下路配合 4 号拿人 → 6 分钟打小龙
  const tl = mkTimeline({
    1: { 2: BLUE_BUFF }, 2: { 2: BLUE_BUFF }, 3: { 2: RED_BUFF }, 4: { 2: BOT_LANE }, 5: { 2: BOT_LANE }, 6: { 2: { x: 9866, y: 4414 } }, 7: { 2: MID_LANE },
  }, [
    kill(250000, 4, 8, [2], BOT_LANE),
    kill(400000, 9, 2, [], TOP_LANE), // 自己被杀不算抓人
    kill(600000, 2, 7, [], TOP_LANE), // 8 分钟后不算前期
    { type: 'ELITE_MONSTER_KILL', timestamp: 370000, killerId: 2, monsterType: 'DRAGON' },
  ]);
  const g = junglePathGame(tl, 2, 100);
  assert.equal(g.start, 'top');
  assert.equal(g.invade, false);
  assert.deepEqual(g.roam, { top: 0, mid: 1, bot: 2 });
  assert.deepEqual(g.ganks, [{ t: 250000, zone: 'bot' }]);
  assert.equal(g.earlyDeaths, 1);
  assert.deepEqual(g.firstObj, { type: 'DRAGON', t: 370000 });

  // 红色方打野（7 号）2 分钟出现在蓝色方野区 = 入侵；对面先拿的资源不算他的
  const inv = junglePathGame(mkTimeline({ 2: { 7: RED_BUFF } }, [
    { type: 'ELITE_MONSTER_KILL', timestamp: 300000, killerId: 2, monsterType: 'HORDE' },
  ]), 7, 200);
  assert.equal(inv.invade, true);
  assert.equal(inv.start, 'bot');
  assert.equal(inv.firstObj, null);
});

test('campAt：最近的野怪营地，分自家 / 对面，河道算河蟹', () => {
  assert.deepEqual(campAt({ x: 3800, y: 7950 }, 100), { camp: 'blueBuff', own: true });
  assert.deepEqual(campAt({ x: 7900, y: 4100 }, 100), { camp: 'redBuff', own: true });
  assert.deepEqual(campAt({ x: 7100, y: 10850 }, 200), { camp: 'redBuff', own: true }); // 红色方自己的红buff
  assert.deepEqual(campAt({ x: 7100, y: 10850 }, 100), { camp: 'redBuff', own: false }); // 蓝色方打野去了对面红buff
  assert.deepEqual(campAt({ x: 10450, y: 5200 }, 100), { camp: 'scuttle', own: true });
  assert.equal(campAt({ x: 1000, y: 1000 }, 100), null);
  assert.equal(campAt(null, 100), null);
  assert.equal(campName('enemy:redBuff'), '入侵对面红buff');
  assert.equal(campName('krugs'), '石甲虫');
  assert.deepEqual(['raptors', 'krugs', 'gromp', 'enemy:redBuff', 'scuttle', null].map(startOf), ['red', 'red', 'blue', 'invade', 'river', null]);
});

test('junglePathGame：起手营地（1 分钟的位置）、1~5 分钟经过的营地、0~8 分钟路线', () => {
  // 蓝色方打野：1 分钟在红buff，2 分钟锋喙鸟，3 分钟还在锋喙鸟，4 分钟暗影狼
  const tl = mkTimeline({ 1: { 2: { x: 7800, y: 4200 } }, 2: { 2: { x: 7000, y: 5450 } }, 3: { 2: { x: 7050, y: 5400 } }, 4: { 2: { x: 3800, y: 6500 } } });
  const g = junglePathGame(tl, 2, 100);
  assert.equal(g.team, 100);
  assert.equal(g.firstCamp, 'redBuff');
  assert.deepEqual(g.camps, ['redBuff', 'raptors', 'wolves']);
  assert.equal(g.path.length, 9);
  assert.deepEqual(g.path[1], [7800, 4200]);
  assert.equal(g.path[5], null);
  // 1 分钟没有位置时看 2 分钟；1 分钟就在对面野区 = 入侵
  assert.equal(junglePathGame(mkTimeline({ 2: { 2: { x: 3850, y: 7900 } } }), 2, 100).firstCamp, 'blueBuff');
  assert.equal(junglePathGame(mkTimeline({ 1: { 7: { x: 7800, y: 4150 } } }), 7, 200).firstCamp, 'enemy:redBuff');
});

test('summarizeJungleSide / BySide：起手分布、最常见路线、最典型的一局，蓝红分开', () => {
  const g = (team, firstCamp, camps, path) => ({ team, firstCamp, camps, path, start: 'top', invade: false, roam: { top: 0, mid: 0, bot: 0 }, ganks: [], earlyDeaths: 0, firstObj: null });
  const line = (x0) => [null, ...Array.from({ length: 8 }, (_, m) => [x0 + m * 100, 5000])];
  const blue = [
    g(100, 'redBuff', ['redBuff', 'raptors', 'wolves'], line(1000)),
    g(100, 'redBuff', ['redBuff', 'raptors', 'wolves'], line(1100)),
    g(100, 'redBuff', ['redBuff', 'krugs'], line(1200)),
    g(100, 'blueBuff', ['blueBuff', 'gromp'], line(6000)), // 离群的一局
  ];
  const red = [g(200, 'blueBuff', ['blueBuff', 'gromp', 'wolves'], line(9000))];
  const s = summarizeJungleSide(blue);
  assert.equal(s.n, 4);
  assert.deepEqual(s.firstCamps.map((c) => [c.camp, c.n]), [['redBuff', 3], ['blueBuff', 1]]);
  near(s.firstCamps[0].share, 0.75);
  assert.deepEqual(s.route, { camps: ['redBuff', 'raptors', 'wolves'], n: 2, share: 0.5 });
  assert.deepEqual(s.starts.map((x) => [x.start, x.n]), [['red', 3], ['blue', 1]]);
  assert.equal(s.typical, blue[1].path, '典型路线是和其他各局最接近的那局');
  assert.equal(s.paths.length, 4);
  const both = summarizeJungleBySide([...blue, ...red]);
  assert.equal(both.blue.n, 4);
  assert.equal(both.red.n, 1);
  assert.equal(both.red.firstCamps[0].camp, 'blueBuff');
  assert.equal(summarizeJungleBySide(blue).red, null);
});

test('summarizeJungle：开野比例、前期去各路的倾向、资源偏好', () => {
  const mk = (start, ganks, roam, obj) => ({ start, invade: false, roam, ganks, earlyDeaths: 0, firstObj: obj });
  const s = summarizeJungle([
    mk('top', [{ t: 200000, zone: 'bot' }], { top: 0, mid: 0, bot: 2 }, { type: 'DRAGON', t: 400000 }),
    mk('top', [{ t: 300000, zone: 'river' }, { t: 330000, zone: 'bot' }], { top: 0, mid: 1, bot: 1 }, { type: 'DRAGON', t: 500000 }),
    mk('bot', [], { top: 1, mid: 0, bot: 0 }, { type: 'HORDE', t: 350000 }),
    mk(null, [], { top: 0, mid: 0, bot: 0 }, null),
  ]);
  assert.equal(s.n, 4);
  assert.equal(s.sidedN, 3);
  near(s.startTop, 2 / 3);
  assert.deepEqual(s.lanes, { top: 0, mid: 0, bot: 2 });
  near(s.gankGames, 2 / 4);
  near(s.firstGankAvg, (200000 + 330000) / 2); // 河道的不算"抓某一路"
  // 权重：下 2×2+3=7，中 1，上 1
  near(s.target.bot, 7 / 9);
  assert.deepEqual(s.objs, { DRAGON: 2, HORDE: 1 });
  assert.equal(summarizeJungle([]), null);
});

test('laneGame / summarizeLane：前 14 分钟的击杀、单杀、阵亡与一血', () => {
  const a = laneGame(mkTimeline({}, [kill(180000, 1, 6), kill(300000, 6, 1, [7]), kill(500000, 1, 6, [2]), kill(900000, 1, 6)]), 1);
  assert.deepEqual(a, { kills: 2, solo: 1, deaths: 1, soloDeaths: 0, firstBlood: 'got' });
  const b = laneGame(mkTimeline({}, [kill(100000, 6, 1)]), 1);
  assert.deepEqual(b, { kills: 0, solo: 0, deaths: 1, soloDeaths: 1, firstBlood: 'gave' });
  const c = laneGame(mkTimeline({}, []), 1);
  const s = summarizeLane([a, b, c]);
  near(s.killRate, 1 / 3);
  near(s.deathRate, 2 / 3);
  near(s.soloDeathRate, 1 / 3);
  near(s.fbGot, 1 / 3);
  near(s.avgKills, 2 / 3);
  assert.equal(summarizeLane([]), null);
});

function mkGame(gameId, { pid = 3, teamId = 100, championId = 64, spells = [4, 11], lane = 'JUNGLE', role = 'NONE', win = true, mapId = 11, mode = 'CLASSIC', duration = 1800, puuid = 'p' } = {}) {
  return {
    gameId, mapId, gameMode: mode, gameDuration: duration, gameCreation: gameId,
    participantIdentities: [{ participantId: pid, player: { puuid } }],
    participants: [{ participantId: pid, teamId, championId, spell1Id: spells[0], spell2Id: spells[1], stats: { win }, timeline: { lane, role } }],
  };
}

test('parseMatchList：只留召唤师峡谷正常对局，按时间倒序，识别位置', () => {
  const list = parseMatchList({ games: { games: [
    mkGame(1),
    mkGame(3, { spells: [4, 14], lane: 'BOTTOM', role: 'DUO_SUPPORT' }),
    mkGame(2, { spells: [4, 7], lane: 'BOTTOM', role: 'DUO_CARRY' }),
    mkGame(4, { mapId: 12, mode: 'ARAM' }),
    mkGame(5, { duration: 200 }), // 重开局
    mkGame(6, { spells: [4, 12], lane: 'MIDDLE' }),
  ] } }, 'p');
  assert.deepEqual(list.map((g) => [g.gameId, g.pos]), [[6, 'middle'], [3, 'utility'], [2, 'bottom'], [1, 'jungle']]);
  assert.equal(list[3].pid, 3);
  assert.equal(list[3].teamId, 100);
  assert.deepEqual(parseMatchList(null, 'p'), []);
});

test('parseMatchList：国服下路不分 DUO_CARRY / DUO_SUPPORT 时，按辅助装和召唤师技能认出辅助', () => {
  const bot = (gameId, { role = 'DUO', spells = [4, 7], items = {} } = {}) => {
    const g = mkGame(gameId, { lane: 'BOTTOM', role, spells });
    Object.assign(g.participants[0].stats, items);
    return g;
  };
  const list = parseMatchList({ games: { games: [
    bot(1), // 闪现 + 治疗：射手
    bot(2, { items: { item3: 3869 } }), // 辅助装升级
    bot(3, { spells: [4, 3] }), // 虚弱
    bot(4, { role: 'SUPPORT' }),
    bot(5, { role: 'CARRY', spells: [4, 14] }), // 明确是射手（带点燃也是）
    bot(6, { role: 'NONE', items: { item0: 3865 } }),
  ] } }, 'p');
  assert.deepEqual(Object.fromEntries(list.map((g) => [g.gameId, g.pos])), { 1: 'bottom', 2: 'utility', 3: 'utility', 4: 'utility', 5: 'bottom', 6: 'utility' });
});

function mkGameflow() {
  const p = (puuid, championId, selectedPosition = '') => ({ puuid, championId, summonerId: 0, gameName: `玩家${puuid}`, tagLine: '1234', selectedPosition });
  return {
    map: { id: 11 },
    gameData: {
      gameId: 777,
      teamOne: [p('me', 86, 'TOP'), p('a2', 64, 'JUNGLE'), p('a3', 103, 'MIDDLE'), p('a4', 222, 'BOTTOM'), p('a5', 412, 'UTILITY')],
      // 排位里对面通常没有 selectedPosition：打野靠惩戒，其余按英雄推断
      teamTwo: [p('e1', 31), p('e2', 254), p('e3', 61), p('e4', 21), p('e5', 413)],
      playerChampionSelections: [{ puuid: 'e2', championId: 254, spell1Id: 4, spell2Id: 11 }, { puuid: 'e1', championId: 31, spell1Id: 4, spell2Id: 12 }],
    },
  };
}
const scoutRoles = {
  31: { top: { roleRate: 0.8 }, middle: { roleRate: 0.2 } },
  254: { jungle: { roleRate: 1 } },
  61: { middle: { roleRate: 1 } },
  21: { bottom: { roleRate: 0.9 }, utility: { roleRate: 0.1 } },
  413: { utility: { roleRate: 1 } },
};

test('fetchMatchHistory：分两页取最近 30 局，后一页失败时用已取到的，重叠的对局去重', async () => {
  const all = Array.from({ length: 45 }, (_, i) => mkGame(1000 - i));
  const mkFetch = (failPage2 = false, total = all.length) => {
    const urls = [];
    const fn = async (url) => {
      urls.push(url);
      const [, beg, end] = url.match(/begIndex=(\d+)&endIndex=(\d+)/).map(Number);
      if (failPage2 && beg > 0) throw new Error('HTTP 500');
      return { games: { games: all.slice(0, total).slice(beg, end + 1) } };
    };
    return { fn, urls };
  };
  const a = mkFetch();
  const h = await fetchMatchHistory('p', a.fn);
  assert.equal(h.games.games.length, 30);
  assert.deepEqual(a.urls.map((u) => u.split('?')[1]), ['begIndex=0&endIndex=19', 'begIndex=20&endIndex=29']);
  const b = mkFetch(true);
  assert.equal((await fetchMatchHistory('p', b.fn)).games.games.length, 20);
  const c = mkFetch(false, 12); // 总共只有 12 局：只请求一页
  assert.equal((await fetchMatchHistory('p', c.fn)).games.games.length, 12);
  assert.equal(c.urls.length, 1);
  await assert.rejects(fetchMatchHistory('p', async () => { throw new Error('HTTP 403'); }), /403/);
  // 接口忽略分页参数、两页返回同样的对局时去重
  const dup = { games: { games: [...all.slice(0, 20), ...all.slice(0, 20)] } };
  assert.equal(parseMatchList(dup, 'p').length, 20);
});

test('gamePlayers：分出敌我，打野看惩戒，其余按英雄推断', () => {
  const { allies, enemies } = gamePlayers(mkGameflow(), 'me', scoutRoles);
  assert.equal(allies[0].pos, 'top');
  assert.equal(allies[0].name, '玩家me#1234');
  assert.deepEqual(enemies.map((e) => [e.championId, e.pos]), [[31, 'top'], [254, 'jungle'], [61, 'middle'], [21, 'bottom'], [413, 'utility']]);
  assert.equal(enemies[1].smite, true);
  // 我在第二队时敌我互换
  const flipped = gamePlayers(mkGameflow(), 'e1', scoutRoles);
  assert.equal(flipped.enemies[0].puuid, 'me');
});

test('scoutGame：用客户端接口分析对面 5 人，单人失败不影响其他人', async () => {
  const urls = [];
  const fetchJson = async (url) => {
    urls.push(url);
    const m = url.match(/products\/lol\/(\w+)\/matches/);
    if (m) {
      if (m[1] === 'e3') throw new Error('HTTP 403');
      if (m[1] === 'e2') return { games: { games: [1, 2, 3, 4].map((id) => mkGame(id, { puuid: 'e2', pid: 7, teamId: 200 })) } };
      return { games: { games: [10, 11, 12].map((id) => mkGame(id, { puuid: m[1], pid: 6, teamId: 200, spells: [4, 14], lane: 'TOP' })) } };
    }
    const t = url.match(/game-timelines\/(\d+)/);
    if (t) {
      const id = Number(t[1]);
      if (id <= 4) {
        // 打野 7 号（红色方）：3 局下半区开（x > y）、4 分钟去下路抓人；1 局上半区开
        const start = id === 4 ? { x: 7100, y: 10800 } : { x: 11000, y: 6900 };
        return mkTimeline({ 2: { 7: start }, 4: { 7: BOT_LANE } }, id === 4 ? [] : [kill(240000, 7, 1, [9], BOT_LANE)]);
      }
      return mkTimeline({}, id === 10 ? [kill(200000, 6, 1)] : []);
    }
    throw new Error(`unexpected ${url}`);
  };
  const updates = [];
  const s = await scoutGame(mkGameflow(), { myPuuid: 'me', roles: scoutRoles, fetchJson, onUpdate: (x) => updates.push(x) });
  assert.equal(s.status, 'done');
  assert.equal(s.gameId, 777);
  assert.equal(s.myPos, 'top');
  assert.equal(updates[0].players.every((p) => p.status === 'loading'), true);
  assert.equal(updates.length, 6);
  const [top, jg, mid] = s.players;
  assert.equal(jg.pos, 'jungle');
  assert.equal(jg.jungle.n, 4);
  // 我在 teamOne（蓝色方），对面是红色方；他的 4 局都在红色方，3 局起手在红色方自己的蓝buff
  assert.equal(s.enemySide, 'red');
  assert.equal(jg.jungleSides.blue, null);
  assert.equal(jg.jungleSides.red.n, 4);
  assert.deepEqual(jg.jungleSides.red.firstCamps.map((c) => [c.camp, c.n]), [['blueBuff', 3], ['redBuff', 1]]);
  near(jg.jungle.startTop, 1 / 4);
  assert.equal(jg.jungle.lanes.bot, 3);
  assert.equal(mid.status, 'error');
  assert.match(mid.error, /403/);
  near(top.lane.killRate, 1 / 3);
  assert.equal(top.usedSamePos, true);
  assert.equal(top.timelines, 3);
  // 不是召唤师峡谷：直接跳过，不发请求
  const n = urls.length;
  const aram = await scoutGame({ ...mkGameflow(), map: { id: 12 } }, { myPuuid: 'me', roles: scoutRoles, fetchJson });
  assert.equal(aram.status, 'skip');
  assert.equal(urls.length, n);

  const idx = { version: '1', byId: { 254: { id: 254, alias: 'Vi', name: '<蔚>', title: 't', img: 'Vi.png' } } };
  const html = renderBody({ tab: 'scout', idx, scout: s });
  assert.match(html, /对面打野/);
  assert.ok(!html.includes('下半区'), '分了红蓝方就不再显示两边混在一起的上下半区');
  assert.match(html, /分红蓝方看/);
  assert.match(html, /红色方[\s\S]*本局他在这边[\s\S]*起手：<b>蓝开<\/b> 75% · <b>红开<\/b> 25%[\s\S]*蓝buff附近 3 局[\s\S]*蓝色方/);
  assert.match(html, /最近没有在蓝色方打野的对局/);
  assert.match(html, /你的对线/);
  assert.match(html, /分析失败/);
  assert.ok(html.includes('&lt;蔚&gt;') && !html.includes('<蔚>'));
  assert.match(renderBody({ tab: 'scout', idx, scout: null }), /加载界面/);
});

// ───── 联网：真实 OP.GG / ddragon 数据 ─────

test('默认英雄池（联网）：31 个英雄全部能映射到 id', { skip: offline }, async () => {
  const idx = await getChampionIndex();
  const pool = mergePool({}, DEFAULT_POOL, idx);
  for (const pos of POSITIONS) assert.equal(pool[pos].length, DEFAULT_POOL[pos].length, `${pos} 有英雄没映射上`);
  assert.equal(idx.byId[31].name, '科加斯');
  assert.equal(idx.byId[64].name, '李青');
});

// Ban 阶段：我是上单、亮了盖伦；队友 盲僧/阿狸/金克丝/锤石 已亮；对面还没选
function banPhaseSession() {
  return {
    localPlayerCellId: 0,
    myTeam: [
      { cellId: 0, championId: 0, championPickIntent: 86, assignedPosition: 'top' },
      { cellId: 1, championId: 0, championPickIntent: 64, assignedPosition: 'jungle' },
      { cellId: 2, championId: 0, championPickIntent: 103, assignedPosition: 'middle' },
      { cellId: 3, championId: 0, championPickIntent: 222, assignedPosition: 'bottom' },
      { cellId: 4, championId: 0, championPickIntent: 412, assignedPosition: 'utility' },
    ],
    theirTeam: [5, 6, 7, 8, 9].map((c) => ({ cellId: c, championId: 0, assignedPosition: '' })),
    actions: [
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => ({ type: 'ban', actorCellId: c, championId: 0, completed: false })),
      ...[0, 5, 6, 1, 2, 7, 8, 3, 4, 9].map((c) => [{ type: 'pick', actorCellId: c, championId: 0, completed: false }]),
    ],
    bans: { myTeamBans: [], theirTeamBans: [] },
  };
}

test('analyze（联网）：Ban 阶段针对亮出的盖伦给 ban 推荐，并提示一楼被针对风险', { skip: offline }, async () => {
  const idx = await getChampionIndex();
  const pool = mergePool({}, DEFAULT_POOL, idx);
  const a = await analyze(banPhaseSession(), { pool });
  assert.equal(a.myPos, 'top');
  assert.equal(a.myChamp, 86);
  assert.equal(a.ban.done, false);
  assert.equal(a.ban.forChamp, 86);
  assert.deepEqual(a.order, { index: 1, total: 10, enemyBefore: 0, enemyAfter: 5 });
  assert.ok(a.ban.list.length >= 3);
  for (const b of a.ban.list) {
    assert.ok(b.hits[0].delta < 0, `${b.id} 应该是克制盖伦的英雄`);
    assert.ok(![86, 64, 103, 222, 412].includes(b.id), '不能推荐 ban 自己或队友亮的英雄');
  }
  // 盖伦+盲僧是 OP.GG 前 10 常见组合，应有配合数据
  assert.ok(a.current.parts.synergy.some((s) => s.ally === 64 && s.wr != null));

  const html = renderBody({ tab: 'rec', analysis: a, idx, pool, tier: a.tier });
  assert.match(html, /Ban 推荐/);
  assert.match(html, /容易被针对/);
  console.log('\nBan 推荐（保护盖伦）:', a.ban.list.map((b) => `${idx.byId[b.id].name} 胜率${(b.hits[0].wr * 100).toFixed(1)}% 占比${(b.hits[0].share * 100).toFixed(1)}%`).join(' | '));
  console.log('盖伦配合:', a.current.parts.synergy.map((s) => `${idx.byId[s.ally].name}:${s.wr == null ? '无数据' : (s.lift * 100).toFixed(2) + '%'}`).join(' '));
});

test('analyze（联网）：对面锁了科加斯，推荐列表综合对线与配合，并排除已 ban 英雄', { skip: offline }, async () => {
  const idx = await getChampionIndex();
  const pool = mergePool({}, DEFAULT_POOL, idx);
  const s = banPhaseSession();
  for (const a of s.actions[0]) a.completed = true;
  s.actions[0][6].championId = 114; // 对面 ban 了剑姬
  s.myTeam.forEach((m) => { if (m.cellId !== 0) m.championId = m.championPickIntent; });
  s.theirTeam[0].championId = 31; // 科加斯
  s.theirTeam[1].championId = 254; // 蔚
  const a = await analyze(s, { pool });
  assert.equal(a.ban.done, true);
  assert.equal(a.laneOpp?.id, 31);
  assert.ok(!a.recs.some((r) => r.id === 114), '被 ban 的剑姬不应出现');
  assert.ok(!a.recs.some((r) => r.id === 64), '队友选走的盲僧不应出现');
  assert.equal(a.recs.length, DEFAULT_POOL.top.length - 2 - 1); // 去掉剑姬、盲僧、科加斯本身
  for (let i = 1; i < a.recs.length; i++) assert.ok(a.recs[i - 1].score >= a.recs[i].score);
  for (const r of a.recs) assert.ok(r.score > 0.3 && r.score < 0.7, `${r.id} ${r.score}`);
  const withSyn = a.recs.filter((r) => r.parts.synergy.some((x) => x.wr != null)).length;
  console.log('\n推荐（上单 vs 科加斯，含配合）:', a.recs.slice(0, 8).map((r) => `${idx.byId[r.id].name} ${(r.score * 100).toFixed(1)}%[线${r.parts.lane ? (r.parts.lane.wr * 100).toFixed(1) : '-'}]`).join('  '));
  console.log(`有配合数据的候选：${withSyn}/${a.recs.length}`);
  const html = renderBody({ tab: 'rec', analysis: a, idx, pool, tier: a.tier });
  assert.match(html, /科加斯/);
});

// ───── 跨分路：模拟本地代理 ─────

function startMockProxy(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = Object.fromEntries(u.searchParams);
    requests.push(q);
    const body = handler(q);
    res.writeHead(body ? 200 : 502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body ?? { error: 'mock upstream error' }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() });
  }));
}

function lockedSession() {
  const s = banPhaseSession();
  for (const a of s.actions[0]) a.completed = true;
  s.myTeam.forEach((m) => { if (m.cellId !== 0) m.championId = m.championPickIntent; });
  Object.assign(s.theirTeam[0], { championId: 31 }); // 科加斯（上）
  Object.assign(s.theirTeam[1], { championId: 254 }); // 蔚（野）
  Object.assign(s.theirTeam[2], { championId: 61 }); // 奥莉安娜（中）
  return s;
}

test('analyze（联网+模拟代理）：对敌方其他路英雄各请求一次，并把跨分路修正计入推荐', { skip: offline }, async () => {
  const mock = await startMockProxy((q) => {
    if (q.champ === 'vi') return { patch: '16.23', rows: [{ key: 'ornn', name: 'Ornn', wr: 0.40, expected: 0.48, games: 3000 }] };
    if (q.champ === 'orianna') return { patch: '16.23', rows: [{ key: 'garen', name: 'Garen', wr: 0.47, expected: 0.48, games: 2000 }] };
    return null;
  });
  try {
    const idx = await getChampionIndex();
    const a = await analyze(lockedSession(), { pool: mergePool({}, DEFAULT_POOL, idx), proxy: mock.url });
    // 只请求非上路的两个敌人，且分路换成 LoLalytics 的叫法
    const reqs = mock.requests.map((r) => `${r.champ}:${r.lane}:${r.vslane}:${r.tier}`).sort();
    assert.deepEqual(reqs, ['orianna:middle:top:emerald_plus', 'vi:jungle:top:emerald_plus']);
    assert.deepEqual({ ...a.crossStatus, error: '' }, { pending: false, wanted: 2, ok: 2, patch: '16.23', proxyDown: false, noData: 0, error: '' });
    const ornn = a.recs.find((r) => r.id === 516);
    const viCross = ornn.parts.cross.find((x) => x.enemy === 254);
    assert.ok(viCross.lift > 0.05, '蔚对奥恩只有 40% ⇒ 奥恩对蔚明显高于平均');
    assert.equal(ornn.parts.cross.find((x) => x.enemy === 61).wr, null);
    const html = renderBody({ tab: 'rec', analysis: a, idx, pool: {}, tier: a.tier });
    assert.match(html, /对其他路/);
    assert.match(html, /LoLalytics 16\.23/);
  } finally {
    mock.close();
  }
});

test('analyze（联网）：代理没开时提示，并照常给出 OP.GG 部分的推荐', { skip: offline }, async () => {
  const idx = await getChampionIndex();
  const a = await analyze(lockedSession(), { pool: mergePool({}, DEFAULT_POOL, idx), proxy: 'http://127.0.0.1:9' });
  assert.equal(a.crossStatus.wanted, 2);
  assert.equal(a.crossStatus.ok, 0);
  assert.equal(a.crossStatus.proxyDown, true);
  assert.ok(a.recs.length > 0);
  assert.ok(a.recs.every((r) => r.parts.lane));
  assert.match(renderBody({ tab: 'rec', analysis: a, idx, pool: {}, tier: a.tier }), /本地代理没连上/);
});

test('analyze（联网+模拟代理）：上游出错时标记为部分缺失而不是代理没开', { skip: offline }, async () => {
  const mock = await startMockProxy(() => null);
  try {
    const idx = await getChampionIndex();
    const a = await analyze(lockedSession(), { pool: mergePool({}, DEFAULT_POOL, idx), proxy: mock.url });
    assert.equal(a.crossStatus.ok, 0);
    assert.equal(a.crossStatus.proxyDown, false);
    assert.match(a.crossStatus.error, /^HTTP 502/);
    assert.ok(!a.crossStatus.error.includes('http://'), '提示里不带网址');
  } finally {
    mock.close();
  }
});

test('analyze（联网+模拟代理）：某个敌人很少走这条路（代理返回 404）时只提示没有数据，不当成出错', { skip: offline }, async () => {
  const server = createServer((req, res) => {
    const vi = req.url.includes('champ=vi');
    res.writeHead(vi ? 200 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(vi ? { patch: '16.23', rows: [{ key: 'ornn', name: 'Ornn', wr: 0.4, expected: 0.48, games: 3000 }] } : { error: 'no data' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const idx = await getChampionIndex();
    const a = await analyze(lockedSession(), { pool: mergePool({}, DEFAULT_POOL, idx), proxy: `http://127.0.0.1:${server.address().port}` });
    assert.equal(a.crossStatus.ok, 1);
    assert.equal(a.crossStatus.noData, 1);
    assert.equal(a.crossStatus.error, '');
    const html = renderBody({ tab: 'rec', analysis: a, idx, pool: {}, tier: a.tier });
    assert.match(html, /1 个很少走这条路，没有数据/);
    assert.ok(!html.includes('部分缺失') && !html.includes('http://127.0.0.1'));
  } finally {
    server.close();
  }
});

test('analyze（联网）：skipCross 先返回待加载状态且不请求代理', { skip: offline }, async () => {
  const mock = await startMockProxy(() => ({ patch: 'x', rows: [] }));
  try {
    const idx = await getChampionIndex();
    const a = await analyze(lockedSession(), { pool: mergePool({}, DEFAULT_POOL, idx), proxy: mock.url, skipCross: true });
    assert.equal(a.crossStatus.pending, true);
    assert.equal(mock.requests.length, 0);
    assert.match(renderBody({ tab: 'rec', analysis: a, idx, pool: {}, tier: a.tier }), /加载中/);
  } finally {
    mock.close();
  }
});

test('analyze（联网）：全部英雄推荐覆盖该位置常见英雄，排除不可选的，并标出英雄池', { skip: offline }, async () => {
  const idx = await getChampionIndex();
  const pool = mergePool({}, DEFAULT_POOL, idx);
  const quick = await analyze(lockedSession(), { pool, proxy: 'http://127.0.0.1:9', skipCross: true });
  assert.equal(quick.synergyPending, true);
  assert.equal(quick.pending, true);
  const a = await analyze(lockedSession(), { pool, proxy: 'http://127.0.0.1:9' });
  assert.equal(a.synergyPending, false);
  assert.equal(a.pending, false);
  assert.ok(a.allCount >= 30, `上单常见英雄 ${a.allCount} 个`);
  assert.equal(a.allRecs.length, 10);
  for (let i = 1; i < a.allRecs.length; i++) assert.ok(a.allRecs[i - 1].score >= a.allRecs[i].score);
  const unavailable = [31, 254, 61, 64, 103, 222, 412];
  for (const r of a.allRecs) {
    assert.ok(!unavailable.includes(r.id), `${r.id} 已被选走`);
    assert.ok(r.parts.lane && r.parts.lane.play > 0, `${r.id} 应有对科加斯的对线数据（由科加斯的对位表反查）`);
  }
  // 两个列表里同一个英雄分数一致
  for (const r of a.recs) {
    const same = a.allRecs.find((x) => x.id === r.id);
    if (same) assert.equal(same.score, r.score);
  }
  // 全部英雄的配合数据比快阶段多（候选自己的配合表已经拉到）
  const synCount = (x) => x.allRecs.reduce((n, r) => n + r.parts.synergy.filter((y) => y.wr != null).length, 0);
  assert.ok(synCount(a) >= synCount(quick));
  const html = renderBody({ tab: 'rec', analysis: a, idx, pool, tier: a.tier });
  assert.match(html, /全部英雄推荐/);
  assert.match(renderBody({ tab: 'rec', analysis: quick, idx, pool, tier: a.tier }), /配合数据加载中/);
  console.log('\n全部英雄推荐（上单 vs 科加斯）:', a.allRecs.map((r) => {
    const t = Object.entries(r.parts.lift).filter(([, v]) => v >= 0.01).map(([k]) => k).join('+');
    return `${idx.byId[r.id].name} ${(r.score * 100).toFixed(1)}%${t ? `[${t}]` : ''}`;
  }).join('  '));
});
