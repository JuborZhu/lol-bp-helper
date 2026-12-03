/**
 * BP 助手 — Pengu Loader 插件 + 独立窗口的计算 / 渲染逻辑
 *
 * 选人阶段读取双方已选英雄与禁用，结合预先填好的英雄池，按 OP.GG 数据给出：
 *   - 英雄推荐：对线对位胜率 + 对敌方其他路胜率 + 与已选队友的组合加成，合成综合胜率；
 *     分别在你的英雄池、以及该位置的全部常见英雄里排序
 *   - Ban 推荐：针对你亮出的英雄（或整个英雄池），找期望威胁最大的对线英雄
 *   - 对抗技巧：ddragon 中文资料里的对抗技巧与技能冷却
 *   - 对手分析（加载界面）：对面打野的路线习惯、对线选手的击杀概率
 * 在客户端里本文件只转发数据（不画界面）；界面在独立窗口，由本地服务加载本文件复用计算与渲染。
 * 只读取客户端已经显示的信息，不做任何自动选择 / 锁定 / 禁用操作。
 *
 * 数据源：OP.GG 全球服统计（lol-api-champion.op.gg）+ Riot Data Dragon（zh_CN）
 */

const PLUGIN = 'bp-helper';
const VERSION = '2.4.1';
const OPGG = 'https://lol-api-champion.op.gg/api/global/champions';
const DDRAGON = 'https://ddragon.leagueoflegends.com';
const CACHE_PREFIX = `${PLUGIN}:cache:`;
const CACHE_TTL = 6 * 3600 * 1000;
// 胜率向预期值收缩的先验强度（相当于多少局"符合预期"的虚拟对局）
const PRIOR_GAMES = 200;
const LOW_SAMPLE = 100;
// 全部英雄推荐：候选为该位置出场占比 ≥ MIN_SHARE 的英雄，显示前 ALL_TOP 个
const MIN_SHARE = 0.005;
const ALL_TOP = 10;
// 某一项比平均高出这么多（胜率差）才打上"克对线 / 克其他路 / 配合好"标签
const FIT_MIN = 0.01;

export const POSITIONS = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const POS_LABEL = { top: '上单', jungle: '打野', middle: '中单', bottom: '下路', utility: '辅助' };
const POS_TO_OPGG = { top: 'top', jungle: 'jungle', middle: 'mid', bottom: 'adc', utility: 'support' };
const OPGG_TO_POS = { TOP: 'top', JUNGLE: 'jungle', MID: 'middle', ADC: 'bottom', SUPPORT: 'utility' };
const TIERS = { emerald_plus: '翡翠+', diamond_plus: '钻石+', master_plus: '大师+', platinum_plus: '铂金+', all: '全部分段' };
const DEFAULT_TIER = 'emerald_plus';
const SPELL_KEYS = ['Q', 'W', 'E', 'R'];
// 本地 LoLalytics 代理（proxy/lolalytics_proxy.py），提供跨分路对抗数据
export const PROXY = 'http://127.0.0.1:47321';
const LOLA_LANE = { top: 'top', jungle: 'jungle', middle: 'middle', bottom: 'bottom', utility: 'support' };
/** ddragon 英文 id → LoLalytics 英雄 key（只有悟空不是简单的小写）。 */
export const lolaKey = (alias) => (alias === 'MonkeyKing' ? 'wukong' : alias.toLowerCase());

/** 首次加载时并入英雄池的默认英雄（Data Dragon 英文 id）。 */
export const DEFAULT_POOL = {
  top: ['Chogath', 'Pantheon', 'Garen', 'Malphite', 'Teemo', 'Fiora', 'Kennen', 'Riven', 'Mordekaiser', 'LeeSin', 'Ornn', 'Renekton', 'Irelia', 'Swain', 'Yasuo'],
  jungle: ['LeeSin', 'Ekko', 'Yone'],
  middle: ['Zed', 'Yasuo', 'Ekko', 'Syndra', 'Garen', 'Pantheon', 'Galio', 'Anivia'],
  bottom: ['MissFortune', 'Ezreal', 'Swain'],
  utility: ['Pantheon', 'Blitzcrank', 'Thresh', 'Nautilus', 'Lulu', 'Milio', 'Yuumi', 'Alistar', 'Leona', 'Swain'],
};

/** 常用外号 → 英文 id，输入英雄池时可直接用。 */
const NICKNAMES = {
  大虫子: 'Chogath', 虫子: 'Chogath', 石头人: 'Malphite', 石头: 'Malphite', 剑姬: 'Fiora', 铁男: 'Mordekaiser',
  鳄鱼: 'Renekton', 刀妹: 'Irelia', 乌鸦: 'Swain', 冰鸟: 'Anivia', 机器人: 'Blitzcrank', 泰坦: 'Nautilus',
  猫咪: 'Yuumi', 猫: 'Yuumi', 牛头: 'Alistar', 日女: 'Leona', 女枪: 'MissFortune', ez: 'Ezreal', 露露: 'Lulu',
  剑魔: 'Aatrox', 剑圣: 'MasterYi', 蛇女: 'Cassiopeia', 卡牌: 'TwistedFate', 狗头: 'Nasus', 诺手: 'Darius',
  瞎子: 'LeeSin', 妖姬: 'Leblanc', 男枪: 'Graves', 皇子: 'JarvanIV', 青钢影: 'Camille', 武器: 'Jax',
};

// ───────────────────────── 存储与缓存 ─────────────────────────

const store = {
  get(key, fallback) {
    try {
      const v = globalThis.DataStore?.get(`${PLUGIN}:${key}`);
      return v ?? fallback;
    } catch {
      return fallback;
    }
  },
};

function readCache(key) {
  try {
    const s = globalThis.localStorage?.getItem(CACHE_PREFIX + key);
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

function writeCache(key, entry) {
  try {
    globalThis.localStorage?.setItem(CACHE_PREFIX + key, JSON.stringify(entry));
  } catch {
    // 配额满了：清掉本插件的缓存，下次重新拉
    try {
      for (const k of Object.keys(globalThis.localStorage ?? {})) {
        if (k.startsWith(CACHE_PREFIX)) globalThis.localStorage.removeItem(k);
      }
    } catch { /* ignore */ }
  }
}

function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

const limit = limiter(4);
const memCache = new Map();

/** 拉取 JSON 并缓存 transform 后的结果（内存 + localStorage）。 */
async function getJson(url, transform = (x) => x, ttl = CACHE_TTL) {
  const now = Date.now();
  const mem = memCache.get(url);
  if (mem && now - mem.t < ttl) return mem.p;
  const saved = readCache(url);
  if (saved && now - saved.t < ttl) {
    const p = Promise.resolve(saved.v);
    memCache.set(url, { t: saved.t, p });
    return p;
  }
  const p = limit(async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
    return transform(await res.json());
  });
  memCache.set(url, { t: now, p });
  p.then((v) => writeCache(url, { t: now, v }), () => memCache.delete(url));
  return p;
}

// ───────────────────────── 数据层 ─────────────────────────

export async function getChampionIndex() {
  const versions = await getJson(`${DDRAGON}/api/versions.json`);
  const version = versions[0];
  return getJson(`${DDRAGON}/cdn/${version}/data/zh_CN/champion.json`, (j) => {
    const byId = {};
    for (const c of Object.values(j.data)) {
      // zh_CN 里 name 是称号（如"虚空恐惧"），title 才是英雄名（如"科加斯"）
      byId[Number(c.key)] = { id: Number(c.key), alias: c.id, name: c.title, title: c.name, img: c.image.full };
    }
    return { version, byId };
  });
}

/** 所有英雄各分路的场次 / 胜率 / 分路占比，用于推断分路和队友强度。 */
export function getRoleTable(tier) {
  return getJson(`${OPGG}/ranked?tier=${tier}`, (j) => {
    const roles = {};
    for (const c of j.data) {
      const entry = {};
      for (const p of c.positions ?? []) {
        const pos = OPGG_TO_POS[p.name];
        if (pos) entry[pos] = { play: p.stats.play, winRate: p.stats.win_rate, roleRate: p.stats.role_rate };
      }
      roles[c.id] = entry;
    }
    return { version: j.meta?.version ?? '', roles };
  });
}

/** 某英雄在某分路的平均数据与对线对位表（counters: 对手 id → [场次, 本英雄胜场]）。 */
export async function getMatchups(champId, pos, tier) {
  try {
    return await getJson(`${OPGG}/ranked/${champId}/${POS_TO_OPGG[pos]}?tier=${tier}`, (j) => {
      const p = (j.data.summary.positions ?? []).find((x) => OPGG_TO_POS[x.name] === pos);
      const counters = {};
      for (const c of j.data.counters ?? []) {
        if (c.champion_id > 0 && c.play > 0) counters[c.champion_id] = [c.play, c.win];
      }
      return { base: p ? { play: p.stats.play, winRate: p.stats.win_rate } : null, counters };
    });
  } catch {
    return null;
  }
}

/**
 * 某英雄在某分路与各位置队友的组合数据：{ 位置 → { 队友 id → [场次, 胜场] } }。
 * OP.GG 每个位置只返回场次最多的 10 个队友英雄；"all" 为不分位置的汇总。
 */
export async function getSynergies(champId, pos, tier) {
  try {
    return await getJson(`${OPGG}/ranked/${champId}/${POS_TO_OPGG[pos]}/synergies?tier=${tier}`, (j) => {
      const byPos = {};
      for (const s of j.data ?? []) {
        const p = s.synergy_position === 'ALL' ? 'all' : OPGG_TO_POS[s.synergy_position];
        if (!p || !(s.play > 0)) continue;
        (byPos[p] ??= {})[s.synergy_champion_id] = [s.play, s.win];
      }
      return byPos;
    });
  } catch {
    return null;
  }
}

/**
 * 跨分路对抗（经本地代理取 LoLalytics）：敌方英雄在他那一路、对上我这一路所有英雄的数据。
 * rows: { LoLalytics key → [场次, 敌方英雄胜率, 敌方预期胜率(=1−我方英雄平均胜率)] }
 * 代理没运行或出错时抛异常，由调用方降级处理。
 */
export function getCrossLane(enemyAlias, enemyPos, myPos, tier, proxy = PROXY) {
  const q = `champ=${lolaKey(enemyAlias)}&lane=${LOLA_LANE[enemyPos]}&vslane=${LOLA_LANE[myPos]}&tier=${tier}`;
  return getJson(`${proxy}/counters?${q}`, (j) => {
    const rows = {};
    for (const r of j.rows ?? []) rows[r.key] = [r.games, r.wr, r.expected];
    return { patch: j.patch ?? '', rows };
  });
}

export async function getChampionDetail(alias, version) {
  try {
    return await getJson(`${DDRAGON}/cdn/${version}/data/zh_CN/champion/${alias}.json`, (j) => {
      const c = j.data[alias];
      const strip = (s) => String(s ?? '').replace(/<[^>]+>/g, '').trim();
      return {
        enemytips: (c.enemytips ?? []).map((t) => t.replace(/^-\s*/, '')),
        allytips: (c.allytips ?? []).map((t) => t.replace(/^-\s*/, '')),
        passive: { name: c.passive?.name ?? '', desc: strip(c.passive?.description) },
        spells: (c.spells ?? []).map((s, i) => ({
          key: SPELL_KEYS[i] ?? '',
          name: s.name,
          cd: s.cooldownBurn,
          range: s.rangeBurn,
          desc: strip(s.description),
        })),
      };
    });
  } catch {
    return null;
  }
}

/** 召唤师峡谷装备：id → { name, gold(总价), into(能合成的下一级), img }。 */
export function getItems(version) {
  return getJson(`${DDRAGON}/cdn/${version}/data/zh_CN/item.json`, (j) => {
    const out = {};
    for (const [id, it] of Object.entries(j.data ?? {})) {
      if (it.maps && it.maps['11'] === false) continue;
      out[id] = { name: it.name, gold: it.gold?.total ?? 0, into: it.into ?? [], img: it.image?.full ?? `${id}.png` };
    }
    return out;
  });
}

/** 基石符文：id → { name, icon }。 */
export function getKeystones(version) {
  return getJson(`${DDRAGON}/cdn/${version}/data/zh_CN/runesReforged.json`, (j) => {
    const out = {};
    for (const tree of j ?? []) {
      for (const r of tree.slots?.[0]?.runes ?? []) out[r.id] = { name: r.name, icon: r.icon };
    }
    return out;
  });
}

// ───────────────────────── 纯计算 ─────────────────────────

const logit = (p) => Math.log(p / (1 - p));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

/** 把观测胜率向先验收缩：(胜场 + m·先验) / (场次 + m)。 */
export function shrink(win, play, prior, m = PRIOR_GAMES) {
  return (win + m * prior) / (play + m);
}

/**
 * 我方英雄 myId 对敌方 oppId 的对线胜率（我方视角），向我方该位置平均胜率收缩。
 * 优先用我方英雄的对位表，缺失时用对手的对位表反算。
 */
export function matchupWinRate(mine, theirs, myId, oppId) {
  let play = 0;
  let win = 0;
  let src = null;
  const a = mine?.counters?.[oppId];
  const b = theirs?.counters?.[myId];
  if (a) {
    [play, win] = a;
    src = 'mine';
  } else if (b) {
    play = b[0];
    win = b[0] - b[1];
    src = 'theirs';
  }
  const prior = mine?.base?.winRate ?? (theirs?.base ? 1 - theirs.base.winRate : 0.5);
  return { play, raw: play ? win / play : null, wr: shrink(win, play, prior), prior, src };
}

/**
 * 候选英雄综合评分（log-odds 相加）：
 *   该位置平均胜率
 *   + 对线修正(对位胜率 − 平均)                       ← OP.GG
 *   + Σ 跨分路修正(对敌方其他路英雄的胜率 − 我方平均)   ← LoLalytics（经本地代理）
 *   + Σ 组合修正(组合胜率 − 两人独立时的预期组合胜率)   ← OP.GG
 * 缺数据的项不计入。返回的 score 是合成后的估计胜率，parts 是各项明细；
 * parts.lift 是对线 / 对其他路 / 配合三项各自比平均高出的胜率（合计，缺数据为 null）。
 */
export function scoreCandidate({ id, key, matchups, oppMatchups, laneOpp, cross = [], synergies, allies, roles }) {
  const base = matchups?.base ?? null;
  const baseWr = base ? shrink(base.winRate * base.play, base.play, 0.5) : 0.5;
  let x = logit(baseWr);
  const parts = { baseWr, basePlay: base?.play ?? 0, lane: null, cross: [], synergy: [], lift: { lane: null, cross: null, synergy: null } };
  const addLift = (k, d) => { parts.lift[k] = (parts.lift[k] ?? 0) + d; };

  for (const c of cross) {
    const row = key ? c.rows?.[key] : null;
    if (!row) {
      parts.cross.push({ enemy: c.enemy, games: 0, wr: null, lift: 0 });
      continue;
    }
    // 页面是敌方视角：我方胜率 = 1 − 敌方胜率；我方平均 = 1 − 敌方预期
    const [games, enemyWr, enemyExpected] = row;
    const myAvg = 1 - enemyExpected;
    const wr = shrink((1 - enemyWr) * games, games, myAvg);
    parts.cross.push({ enemy: c.enemy, games, wr, lift: wr - myAvg });
    addLift('cross', wr - myAvg);
    x += logit(wr) - logit(myAvg);
  }

  if (laneOpp) {
    const mu = matchupWinRate(matchups, oppMatchups, id, laneOpp);
    parts.lane = mu;
    if (mu.play) addLift('lane', mu.wr - mu.prior);
    x += logit(mu.wr) - logit(mu.prior);
  }

  for (const a of allies) {
    const rec = synergies?.[a.pos]?.[a.id] ?? synergies?.all?.[a.id] ?? null;
    if (!rec) {
      parts.synergy.push({ ally: a.id, play: 0, wr: null, lift: 0 });
      continue;
    }
    const [play, win] = rec;
    const allyBase = roles?.[a.id]?.[a.pos]?.winRate ?? 0.5;
    const expected = sigmoid(logit(baseWr) + logit(allyBase));
    const wr = shrink(win, play, expected);
    parts.synergy.push({ ally: a.id, play, wr, lift: wr - expected });
    addLift('synergy', wr - expected);
    x += logit(wr) - logit(expected);
  }
  return { id, score: sigmoid(x), parts };
}

/** 某位置的常见英雄：OP.GG 分路表里有该位置数据，且场次占该位置总场次 ≥ minShare。 */
export function positionCandidates(roles, pos, minShare = MIN_SHARE) {
  const list = Object.entries(roles).filter(([, r]) => r[pos]?.play > 0).map(([id, r]) => [Number(id), r[pos].play]);
  const total = list.reduce((s, [, play]) => s + play, 0);
  return list.filter(([, play]) => play >= total * minShare).map(([id]) => id);
}

/**
 * 候选英雄的配合表补上"队友那一侧"的数据：OP.GG 只给每个位置最常见的 10 个队友，
 * 候选自己的表里没有某队友时，到该队友的表（allySyn[队友 id][我的位置][候选 id]）里找。
 */
export function mergeSynergies(own, id, myPos, allies, allySyn) {
  const out = { ...(own ?? {}) };
  for (const a of allies) {
    if (out[a.pos]?.[a.id]) continue;
    const rec = allySyn?.[a.id]?.[myPos]?.[id];
    if (rec) out[a.pos] = { ...out[a.pos], [a.id]: rec };
  }
  return out;
}

/**
 * Ban 推荐：对要保护的英雄（我亮的英雄，或整个英雄池），计算每个对线英雄的期望威胁
 *   威胁 = 遇到他的概率（对位场次占比）× 被他压制的胜率差（平均胜率 − 对位胜率）
 * 多个保护目标时取平均。返回按威胁降序的前 topN 个。
 */
export function banSuggestions(targets, excluded, topN = 5) {
  const valid = targets.filter((t) => t.matchups?.base && t.matchups.counters);
  if (valid.length === 0) return [];
  const agg = new Map();
  for (const t of valid) {
    const base = t.matchups.base.winRate;
    const entries = Object.entries(t.matchups.counters);
    const total = entries.reduce((s, [, [play]]) => s + play, 0);
    for (const [oid, [play, win]] of entries) {
      const opp = Number(oid);
      const wr = shrink(win, play, base);
      const share = play / total;
      const e = agg.get(opp) ?? { id: opp, threat: 0, hits: [] };
      e.threat += (share * (base - wr)) / valid.length;
      e.hits.push({ target: t.id, wr, share, play, delta: wr - base });
      agg.set(opp, e);
    }
  }
  return [...agg.values()]
    .filter((e) => !excluded.has(e.id) && e.threat > 0)
    .sort((a, b) => b.threat - a.threat)
    .slice(0, topN);
}

/** 我方选人顺序：我是第几手，前后各有几个敌方选人。 */
export function pickOrder(session) {
  const myCells = new Set((session.myTeam ?? []).map((m) => m.cellId));
  const picks = (session.actions ?? []).flat(2).filter((a) => a?.type === 'pick');
  const i = picks.findIndex((a) => a.actorCellId === session.localPlayerCellId);
  if (i < 0) return null;
  const enemy = (a) => !myCells.has(a.actorCellId);
  return {
    index: i + 1,
    total: picks.length,
    enemyBefore: picks.slice(0, i).filter(enemy).length,
    enemyAfter: picks.slice(i + 1).filter(enemy).length,
  };
}

function* selections(items, k, used = new Set(), acc = []) {
  if (acc.length === k) {
    yield acc.slice();
    return;
  }
  for (const it of items) {
    if (used.has(it)) continue;
    used.add(it);
    acc.push(it);
    yield* selections(items, k, used, acc);
    acc.pop();
    used.delete(it);
  }
}

/**
 * 给一队英雄分配分路：已知分路的固定，其余按 OP.GG 分路占比做最大似然匹配。
 * entries: [{ key, champ, fixed }]，返回 Map(key → { pos, roleRate, inferred })。
 */
export function inferRoles(entries, roles) {
  const result = new Map();
  const used = new Set();
  for (const e of entries) {
    if (e.fixed && !used.has(e.fixed)) {
      used.add(e.fixed);
      result.set(e.key, { pos: e.fixed, roleRate: roles[e.champ]?.[e.fixed]?.roleRate ?? null, inferred: false });
    }
  }
  const free = entries.filter((e) => !result.has(e.key) && e.champ > 0);
  const open = POSITIONS.filter((p) => !used.has(p));
  const k = Math.min(free.length, open.length);
  let best = null;
  let bestScore = -Infinity;
  for (const perm of selections(open, k)) {
    let score = 0;
    for (let i = 0; i < k; i++) score += Math.log((roles[free[i].champ]?.[perm[i]]?.roleRate ?? 0) + 1e-3);
    if (score > bestScore) {
      bestScore = score;
      best = perm;
    }
  }
  for (let i = 0; i < k; i++) {
    const e = free[i];
    result.set(e.key, { pos: best[i], roleRate: roles[e.champ]?.[best[i]]?.roleRate ?? 0, inferred: true });
  }
  return result;
}

/** 各路对位胜率按"相互独立"做朴素合成（logit 相加），未校准，偏乐观。 */
export function teamEstimate(lanes) {
  const known = lanes.filter((l) => l.mu);
  if (known.length === 0) return null;
  const s = known.reduce((acc, l) => acc + logit(l.mu.wr), 0);
  return { p: sigmoid(s), n: known.length };
}

/** 按外号 / 中文名 / 称号 / 英文 id 查英雄，唯一子串匹配也算。 */
export function findChampion(idx, text) {
  const q = String(text ?? '').trim().toLowerCase();
  if (!q) return null;
  const all = Object.values(idx.byId);
  const nick = NICKNAMES[q];
  if (nick) {
    const c = all.find((x) => x.alias === nick);
    if (c) return c;
  }
  const exact = all.find((c) => [c.name, c.title, c.alias].some((s) => s.toLowerCase() === q));
  if (exact) return exact;
  const partial = all.filter((c) => [c.name, c.title, c.alias].some((s) => s.toLowerCase().includes(q)));
  return partial.length === 1 ? partial[0] : null;
}

/** 把默认英雄池（英文 id）并入现有英雄池（数字 id），保留已有内容与顺序。 */
export function mergePool(pool, defaults, idx) {
  const aliasToId = {};
  for (const c of Object.values(idx.byId)) aliasToId[c.alias] = c.id;
  const out = { ...pool };
  for (const [pos, aliases] of Object.entries(defaults)) {
    const list = [...(out[pos] ?? [])];
    for (const a of aliases) {
      const id = aliasToId[a];
      if (id && !list.includes(id)) list.push(id);
    }
    out[pos] = list;
  }
  return out;
}

const validPos = (p) => (POSITIONS.includes(p) ? p : '');

/**
 * 选人会话 → 分析结果。只依赖会话里客户端本就展示的字段。
 * skipCross：快速模式，跳过慢数据（LoLalytics 跨分路、全部英雄各自的配合表），结果里 pending 为 true。
 * enemyPos：手动指定的敌方分路 { 英雄 id → 位置 }，其余敌人照常推断（自动推断有时会把分路弄错）。
 */
export async function analyze(session, { pool = {}, tier = DEFAULT_TIER, posOverride = '', enemyPos = {}, proxy = PROXY, skipCross = false } = {}) {
  const [idx, roleData] = await Promise.all([getChampionIndex(), getRoleTable(tier)]);
  const roles = roleData.roles;
  const myTeam = session.myTeam ?? [];
  const theirTeam = session.theirTeam ?? [];
  const me = myTeam.find((m) => m.cellId === session.localPlayerCellId) ?? null;
  // 已选 / 正在悬停的英雄优先，其次是预选阶段亮出的英雄
  const myChamp = me ? (me.championId || me.championPickIntent || 0) : 0;

  const allActions = (session.actions ?? []).flat(2).filter(Boolean);
  const bans = new Set();
  for (const a of allActions) {
    if (a.type === 'ban' && a.completed && a.championId > 0) bans.add(a.championId);
  }
  for (const b of [...(session.bans?.myTeamBans ?? []), ...(session.bans?.theirTeamBans ?? [])]) {
    if (b > 0) bans.add(b);
  }
  const banActions = allActions.filter((a) => a.type === 'ban');
  const bansDone = banActions.length === 0 || banActions.every((a) => a.completed);

  const allyPicks = myTeam.filter((m) => m.cellId !== me?.cellId && m.championId > 0).map((m) => m.championId);
  const allyIntents = myTeam.filter((m) => m.cellId !== me?.cellId && m.championPickIntent > 0).map((m) => m.championPickIntent);
  const enemyPicks = theirTeam.filter((m) => m.championId > 0);
  const unavailable = new Set([...bans, ...allyPicks, ...enemyPicks.map((m) => m.championId)]);

  // 队友的英雄：已选的优先，没选时用亮出的英雄（用于分路推断和配合计算）
  const teamChamp = (m) => (m.cellId === me?.cellId ? myChamp : m.championId || m.championPickIntent || 0);

  // 我方分路
  const override = validPos(posOverride);
  const allyEntries = myTeam
    .map((m) => {
      const isMe = m.cellId === me?.cellId;
      return {
        key: m.cellId,
        champ: teamChamp(m),
        fixed: isMe && override ? override : validPos(m.assignedPosition),
      };
    })
    .filter((e) => e.champ > 0 || e.fixed);
  const allyRoles = inferRoles(allyEntries, roles);
  let myPos = allyRoles.get(me?.cellId)?.pos ?? '';
  let myPosSource = override ? 'override' : validPos(me?.assignedPosition) ? 'assigned' : myPos ? 'inferred' : '';
  if (!myPos) {
    const taken = new Set([...allyRoles.values()].map((r) => r.pos));
    const open = POSITIONS.filter((p) => !taken.has(p));
    myPos = open.find((p) => (pool[p] ?? []).length > 0) ?? open[0] ?? 'top';
    myPosSource = 'pool';
  }

  // 敌方分路（排位里通常没有 assignedPosition，靠推断；手动指定的优先）
  const manual = (m) => validPos(enemyPos?.[m.championId] ?? '');
  const enemyRoles = inferRoles(
    // 手动指定的排在前面，和系统分配冲突时以手动为准
    [...enemyPicks].sort((a, b) => Boolean(manual(b)) - Boolean(manual(a)))
      .map((m) => ({ key: m.cellId, champ: m.championId, fixed: manual(m) || validPos(m.assignedPosition) })),
    roles,
  );
  const enemyByPos = {};
  for (const m of enemyPicks) {
    const r = enemyRoles.get(m.cellId);
    if (r) enemyByPos[r.pos] = { id: m.championId, roleRate: r.roleRate, inferred: r.inferred, manual: manual(m) === r.pos };
  }
  const allyByPos = {};
  const allies = [];
  for (const m of myTeam) {
    const r = allyRoles.get(m.cellId);
    const isMe = m.cellId === me?.cellId;
    const champ = teamChamp(m);
    if (!r || !(champ > 0)) continue;
    allyByPos[r.pos] = champ;
    if (!isMe && r.pos !== myPos) allies.push({ id: champ, pos: r.pos, inferred: r.inferred });
  }
  const laneOpp = enemyByPos[myPos] ?? null;

  // 拉数据
  const poolIds = [...new Set((pool[myPos] ?? []).map(Number).filter((n) => n > 0))];
  const candidates = [...new Set([...poolIds, ...(myChamp ? [myChamp] : [])])];
  // 全部英雄：不单独拉对位表——对线用对手的对位表反查，平均胜率用分路表
  const allIds = positionCandidates(roles, myPos).filter((id) => idx.byId[id] && !unavailable.has(id));
  const want = new Map();
  for (const id of candidates) want.set(`${id}:${myPos}`, [id, myPos]);
  if (laneOpp) want.set(`${laneOpp.id}:${myPos}`, [laneOpp.id, myPos]);
  for (const pos of POSITIONS) {
    if (allyByPos[pos] && enemyByPos[pos]) {
      want.set(`${allyByPos[pos]}:${pos}`, [allyByPos[pos], pos]);
      want.set(`${enemyByPos[pos].id}:${pos}`, [enemyByPos[pos].id, pos]);
    }
  }
  // 跨分路：敌方不在我这一路的已选英雄，每人一次代理请求
  const crossTargets = Object.entries(enemyByPos)
    .filter(([pos, e]) => pos !== myPos && idx.byId[e.id])
    .map(([pos, e]) => ({ enemy: e.id, pos }));

  const fetched = {};
  const synergyOf = {};
  const allySyn = {};
  // 全部英雄各拉一次配合表（几十个请求），和跨分路一起放到慢阶段；快阶段只用队友那一侧的数据
  const synIds = allies.length ? [...new Set([...candidates, ...(skipCross ? [] : allIds)])] : [];
  const [, , , crossResults] = await Promise.all([
    Promise.all([...want].map(async ([k, [id, pos]]) => { fetched[k] = await getMatchups(id, pos, tier); })),
    Promise.all(synIds.map(async (id) => { synergyOf[id] = await getSynergies(id, myPos, tier); })),
    Promise.all(allies.map(async (a) => { allySyn[a.id] = await getSynergies(a.id, a.pos, tier); })),
    skipCross ? [] : Promise.allSettled(crossTargets.map((t) => getCrossLane(idx.byId[t.enemy].alias, t.pos, myPos, tier, proxy))),
  ]);
  const synergyPending = skipCross && allies.length > 0 && allIds.some((id) => !candidates.includes(id));
  const cross = [];
  const crossErrors = [];
  crossResults.forEach((r, i) => {
    if (r.status === 'fulfilled') cross.push({ ...crossTargets[i], rows: r.value.rows, patch: r.value.patch });
    else crossErrors.push(r.reason?.message ?? String(r.reason));
  });
  const crossStatus = {
    pending: skipCross && crossTargets.length > 0,
    wanted: crossTargets.length,
    ok: cross.length,
    patch: cross[0]?.patch ?? '',
    // fetch 直接失败（TypeError）说明代理没开；404 是这个敌人很少走这条路、没有数据；其他 HTTP 错误是上游出错
    proxyDown: crossErrors.some((e) => !e.startsWith('HTTP')),
    noData: crossErrors.filter((e) => e.startsWith('HTTP 404')).length,
    error: (crossErrors.find((e) => !e.startsWith('HTTP 404')) ?? '').replace(/:\s*https?:\/\/\S+/, ''),
  };

  const mu = (id, pos) => fetched[`${id}:${pos}`] ?? null;
  const oppMatchups = laneOpp ? mu(laneOpp.id, myPos) : null;
  const roleMatchups = (id) => {
    const r = roles[id]?.[myPos];
    return r ? { base: { play: r.play, winRate: r.winRate }, counters: {} } : null;
  };

  // 同一英雄在英雄池和全部英雄两个列表里共用一份评分
  const scored = new Map();
  const score = (id) => {
    if (!scored.has(id)) {
      scored.set(id, scoreCandidate({
        id,
        key: idx.byId[id] ? lolaKey(idx.byId[id].alias) : '',
        matchups: mu(id, myPos) ?? roleMatchups(id),
        oppMatchups,
        laneOpp: laneOpp?.id,
        cross,
        synergies: mergeSynergies(synergyOf[id], id, myPos, allies, allySyn),
        allies,
        roles,
      }));
    }
    return scored.get(id);
  };
  const byScore = (a, b) => b.score - a.score;
  const recs = poolIds.filter((id) => !unavailable.has(id)).map(score).sort(byScore);
  const allRecs = allIds.map(score).sort(byScore).slice(0, ALL_TOP);
  const current = myChamp ? score(myChamp) : null;

  // Ban 推荐：保护我亮出的英雄；没亮就保护整个英雄池里还能选的英雄
  const protectIds = myChamp ? [myChamp] : poolIds.filter((id) => !unavailable.has(id));
  const excluded = new Set([...unavailable, ...allyIntents, ...(myChamp ? [myChamp] : [])]);
  const ban = {
    done: bansDone,
    forChamp: myChamp || 0,
    list: banSuggestions(protectIds.map((id) => ({ id, matchups: mu(id, myPos) })), excluded),
  };

  const lanes = POSITIONS.map((pos) => {
    const ally = allyByPos[pos] ?? 0;
    const enemy = enemyByPos[pos] ?? null;
    const lane = { pos, ally, enemy, mu: null };
    if (ally && enemy) lane.mu = matchupWinRate(mu(ally, pos), mu(enemy.id, pos), ally, enemy.id);
    return lane;
  });

  // 对抗技巧
  const detail = (id) => (idx.byId[id] ? getChampionDetail(idx.byId[id].alias, idx.version) : Promise.resolve(null));
  const enemyIds = enemyPicks.map((m) => m.championId);
  const [mine, ...enemyDetails] = await Promise.all([myChamp ? detail(myChamp) : null, ...enemyIds.map(detail)]);
  const enemyTips = {};
  enemyIds.forEach((id, i) => { enemyTips[id] = enemyDetails[i]; });

  return {
    opggVersion: roleData.version,
    tier,
    myPos,
    myPosSource,
    myChamp,
    laneOpp,
    enemyByPos,
    enemyIds: enemyPicks.map((m) => m.championId),
    allies,
    order: pickOrder(session),
    crossStatus,
    synergyPending,
    // 还有慢数据没拉（skipCross 的快阶段），调用方应再完整分析一次
    pending: crossStatus.pending || synergyPending,
    bans: [...bans],
    ban,
    poolSize: poolIds.length,
    poolIds,
    recs,
    allRecs,
    allCount: allIds.length,
    current,
    lanes,
    team: teamEstimate(lanes),
    tips: { mine, enemies: enemyTips },
  };
}

// ───────────────────────── 对手分析（加载界面） ─────────────────────────
// 进入游戏（加载界面）后对方名字公开，用客户端战绩接口取对方最近的对局与时间线：
//   打野：开野方向、前期入侵、前 8 分钟抓人的路线、先拿的资源
//   对线：前 14 分钟拿到击杀 / 单杀 / 阵亡的对局占比
// 只用赛前就能看到的历史战绩，不读取对局中的任何实时信息。

const IN_GAME_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect']);
const SCOUT_MATCHES = 30; // 每人看最近多少局战绩（其中本位置的对局全部拉时间线分析）
const MATCH_PAGE = 20; // 战绩分页取，每页 20 局
const MIN_SAME_POS = 3; // 本位置对局少于这么多时，改用全部对局
const GANK_PHASE_MS = 8 * 60000;
const LANE_PHASE_MS = 14 * 60000;
const SMITE = 11;
// 召唤师峡谷坐标（0~14800）：蓝色方基地在左下，中路沿 x = y，河道沿 x + y = 14800
const MAP_DIAG = 14800;
const LANE_ZONES = ['top', 'mid', 'bot'];
const ZONE_LABEL = { top: '上路', mid: '中路', bot: '下路' };
const POS_ZONE = { top: 'top', middle: 'mid', bottom: 'bot', utility: 'bot' };
const OBJ_LABEL = { DRAGON: '小龙', HORDE: '虚空巢虫', RIFTHERALD: '峡谷先锋', BARON_NASHOR: '大龙', ATAKHAN: '阿塔坎' };

/** 地图坐标 → 区域：top / mid / bot（兵线）、river、jungle、base。 */
export function mapZone({ x, y }) {
  if ((x < 3600 && y < 3600) || (x > 11200 && y > 11200)) return 'base';
  if ((x < 2200 && y > 4200) || (y > 12600 && x < 10600)) return 'top';
  if ((y < 2200 && x > 4200) || (x > 12600 && y < 10600)) return 'bot';
  if (Math.abs(x - y) < 1100) return 'mid';
  if (Math.abs(x + y - MAP_DIAG) < 1300) return 'river';
  return 'jungle';
}

const inEnemyHalf = (p, teamId) => (teamId === 200 ? p.x + p.y < MAP_DIAG : p.x + p.y > MAP_DIAG);
const assisted = (e, pid) => (e.assistingParticipantIds ?? []).includes(pid);
const killsOf = (tl, before) => (tl?.frames ?? [])
  .flatMap((f) => f.events ?? [])
  .filter((e) => e.type === 'CHAMPION_KILL' && (e.timestamp ?? 0) < before);

function posAt(tl, pid, minute) {
  const f = (tl?.frames ?? []).find((x) => Math.round((x.timestamp ?? 0) / 60000) === minute);
  const pf = f?.participantFrames;
  const p = (Array.isArray(pf) ? pf.find((x) => x.participantId === pid) : pf?.[pid])?.position;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
}

// 野怪营地坐标（召唤师峡谷，单位与时间线位置一致）。红色方的营地和蓝色方的中心对称。
const CAMPS = {
  100: { blueBuff: [3872, 7900], gromp: [2288, 8448], wolves: [3800, 6500], raptors: [7000, 5400], redBuff: [7862, 4111], krugs: [8400, 2700] },
  200: { blueBuff: [10931, 6990], gromp: [12703, 6443], wolves: [11008, 8387], raptors: [7852, 9471], redBuff: [7101, 10900], krugs: [6317, 12146] },
};
const SCUTTLES = [[4400, 9600], [10500, 5170]];
export const CAMP_LABEL = { blueBuff: '蓝buff', gromp: '魔沼蛙', wolves: '暗影狼', raptors: '锋喙鸟', redBuff: '红buff', krugs: '石甲虫', scuttle: '河蟹' };
const CAMP_RANGE = 1500;
// 红开 / 蓝开：红buff、锋喙鸟、石甲虫在红buff 这一侧；蓝buff、魔沼蛙、暗影狼在蓝buff 这一侧
// （1 分钟时打野常站在红buff 和锋喙鸟之间，具体营地容易差一格，按哪一侧统计更可靠）
const CAMP_SIDE = { redBuff: 'red', raptors: 'red', krugs: 'red', blueBuff: 'blue', gromp: 'blue', wolves: 'blue' };
export const START_LABEL = { red: '红开', blue: '蓝开', invade: '入侵对面野区', river: '河道 / 河蟹' };
/** 起手营地键 → 红开 / 蓝开 / 入侵 / 河道。 */
export const startOf = (key) => (!key ? null : key.startsWith('enemy:') ? 'invade' : key === 'scuttle' ? 'river' : CAMP_SIDE[key] ?? null);

/**
 * 位置 → 最近的野怪营地（1500 码以内）：{ camp, own }，own = 是不是自家野区的；
 * 都不近但在河道里算河蟹；否则 null。
 */
export function campAt(p, teamId) {
  if (!p) return null;
  const enemy = teamId === 200 ? 100 : 200;
  let best = null;
  for (const [team, own] of [[teamId, true], [enemy, false]]) {
    for (const [camp, [x, y]] of Object.entries(CAMPS[team] ?? {})) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < CAMP_RANGE && (!best || d < best.d)) best = { camp, own, d };
    }
  }
  if (best) return { camp: best.camp, own: best.own };
  if (SCUTTLES.some(([x, y]) => Math.hypot(p.x - x, p.y - y) < CAMP_RANGE)) return { camp: 'scuttle', own: true };
  return null;
}

const campKey = (c) => (c ? (c.own ? c.camp : `enemy:${c.camp}`) : null);
/** 营地键 → 中文："enemy:redBuff" = 入侵对面红buff。 */
export const campName = (key) => (key?.startsWith('enemy:') ? `入侵对面${CAMP_LABEL[key.slice(6)]}` : CAMP_LABEL[key] ?? key ?? '');

/** 一局打野的前期路线（时间线每分钟一个位置点）。 */
export function junglePathGame(tl, pid, teamId) {
  const first = posAt(tl, pid, 2) ?? posAt(tl, pid, 3);
  const invade = [1, 2].some((m) => {
    const p = posAt(tl, pid, m);
    return p && mapZone(p) === 'jungle' && inEnemyHalf(p, teamId);
  });
  const roam = { top: 0, mid: 0, bot: 0 };
  for (let m = 3; m <= 7; m++) {
    const p = posAt(tl, pid, m);
    const z = p ? mapZone(p) : '';
    if (LANE_ZONES.includes(z)) roam[z]++;
  }
  const early = killsOf(tl, GANK_PHASE_MS);
  const ganks = early
    .filter((e) => e.victimId !== pid && (e.killerId === pid || assisted(e, pid)))
    .map((e) => ({ t: e.timestamp, zone: e.position ? mapZone(e.position) : '' }));
  const obj = (tl?.frames ?? []).flatMap((f) => f.events ?? []).find((e) => e.type === 'ELITE_MONSTER_KILL'
    && (e.killerTeamId ?? (e.killerId > 0 ? (e.killerId <= 5 ? 100 : 200) : 0)) === teamId);
  // 野怪 1:30 刷新，1 分钟时打野一般就站在起手的营地旁边；1 分钟没位置就看 2 分钟
  const firstCamp = campKey(campAt(posAt(tl, pid, 1), teamId) ?? campAt(posAt(tl, pid, 2), teamId));
  // 大致路线：1~5 分钟每分钟在哪个营地（连续相同的只记一次）
  const camps = [];
  for (let m = 1; m <= 5; m++) {
    const k = campKey(campAt(posAt(tl, pid, m), teamId));
    if (k && camps[camps.length - 1] !== k) camps.push(k);
  }
  const xy = (p) => (p ? [Math.round(p.x), Math.round(p.y)] : null);
  return {
    team: teamId,
    start: first ? (first.y > first.x ? 'top' : 'bot') : null, // 上半区 = 靠上路一侧
    invade,
    roam,
    ganks,
    earlyDeaths: early.filter((e) => e.victimId === pid).length,
    firstObj: obj ? { type: obj.monsterType, t: obj.timestamp } : null,
    firstCamp,
    camps,
    path: Array.from({ length: 9 }, (_, m) => xy(posAt(tl, pid, m))), // 0~8 分钟
  };
}

/** 两条路线（每分钟一个点）的平均距离；共同的点少于 4 个返回 Infinity。 */
function pathDistance(a, b) {
  let sum = 0;
  let n = 0;
  for (let m = 1; m < Math.min(a.length, b.length); m++) {
    if (a[m] && b[m]) {
      sum += Math.hypot(a[m][0] - b[m][0], a[m][1] - b[m][1]);
      n++;
    }
  }
  return n >= 4 ? sum / n : Infinity;
}

/**
 * 某一方（蓝 / 红）的打野习惯：在 summarizeJungle 的基础上加
 *   firstCamps：起手营地分布 [{ camp, n, share }]
 *   route：最常见的前 3 个营地顺序 { camps, n, share }
 *   typical：最有代表性的一局路线（和其他各局路线平均距离最小的那局），paths：每局的路线（画图用）
 */
export function summarizeJungleSide(games) {
  const base = summarizeJungle(games);
  if (!base) return null;
  const count = (keys) => {
    const m = new Map();
    for (const k of keys) if (k) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const withCamp = games.filter((g) => g.firstCamp);
  const firstCamps = count(withCamp.map((g) => g.firstCamp)).map(([camp, n]) => ({ camp, n, share: n / withCamp.length }));
  const starts = count(withCamp.map((g) => startOf(g.firstCamp))).map(([start, n]) => ({ start, n, share: n / withCamp.length }));
  const routes = count(games.filter((g) => g.camps?.length >= 2).map((g) => g.camps.slice(0, 3).join('>')));
  const routeN = games.filter((g) => g.camps?.length >= 2).length;
  const route = routes.length ? { camps: routes[0][0].split('>'), n: routes[0][1], share: routes[0][1] / routeN } : null;
  const paths = games.map((g) => g.path).filter((p) => p && p.filter(Boolean).length >= 5);
  let typical = null;
  let best = Infinity;
  for (const p of paths) {
    const d = paths.reduce((s, q) => (q === p ? s : s + Math.min(pathDistance(p, q), 20000)), 0);
    if (d < best) {
      best = d;
      typical = p;
    }
  }
  return { ...base, firstCamps, starts, route, typical, paths };
}

/** 按这名打野在蓝色方（100）/ 红色方（200）分开统计。 */
export function summarizeJungleBySide(games) {
  const side = (team) => summarizeJungleSide(games.filter((g) => g.team === team));
  return { blue: side(100), red: side(200) };
}

/** 多局打野路线汇总；target 为前期去各路的倾向（参与击杀记 2 分，3~7 分钟出现在该路记 1 分）。 */
export function summarizeJungle(games) {
  const n = games.length;
  if (!n) return null;
  const lanes = { top: 0, mid: 0, bot: 0 };
  const roam = { top: 0, mid: 0, bot: 0 };
  const firstGanks = [];
  const objs = {};
  for (const g of games) {
    for (const z of LANE_ZONES) roam[z] += g.roam[z];
    const laneGanks = g.ganks.filter((x) => LANE_ZONES.includes(x.zone));
    for (const x of laneGanks) lanes[x.zone]++;
    if (laneGanks.length) firstGanks.push(laneGanks[0]);
    if (g.firstObj && g.firstObj.t < 20 * 60000) objs[g.firstObj.type] = (objs[g.firstObj.type] ?? 0) + 1;
  }
  const sided = games.filter((g) => g.start);
  const weight = Object.fromEntries(LANE_ZONES.map((z) => [z, lanes[z] * 2 + roam[z]]));
  const total = LANE_ZONES.reduce((s, z) => s + weight[z], 0);
  return {
    n,
    sidedN: sided.length,
    startTop: sided.length ? sided.filter((g) => g.start === 'top').length / sided.length : null,
    invade: games.filter((g) => g.invade).length / n,
    earlyDeath: games.filter((g) => g.earlyDeaths > 0).length / n,
    gankGames: firstGanks.length / n,
    firstGankAvg: firstGanks.length ? firstGanks.reduce((s, x) => s + x.t, 0) / firstGanks.length : null,
    lanes,
    roam,
    target: total ? Object.fromEntries(LANE_ZONES.map((z) => [z, weight[z] / total])) : null,
    objs,
  };
}

/** 一局对线期（前 14 分钟）的击杀情况。 */
export function laneGame(tl, pid) {
  const kills = killsOf(tl, LANE_PHASE_MS);
  const mine = kills.filter((e) => e.killerId === pid);
  const died = kills.filter((e) => e.victimId === pid);
  const fb = kills[0];
  let firstBlood = null;
  if (fb && (fb.killerId === pid || assisted(fb, pid))) firstBlood = 'got';
  else if (fb && fb.victimId === pid) firstBlood = 'gave';
  return {
    kills: mine.length,
    solo: mine.filter((e) => !(e.assistingParticipantIds ?? []).length).length,
    deaths: died.length,
    soloDeaths: died.filter((e) => !(e.assistingParticipantIds ?? []).length).length,
    firstBlood,
  };
}

/** 多局对线汇总：各种情况出现的对局占比。 */
export function summarizeLane(games) {
  const n = games.length;
  if (!n) return null;
  const rate = (f) => games.filter(f).length / n;
  const avg = (k) => games.reduce((s, g) => s + g[k], 0) / n;
  return {
    n,
    killRate: rate((g) => g.kills > 0),
    soloRate: rate((g) => g.solo > 0),
    deathRate: rate((g) => g.deaths > 0),
    soloDeathRate: rate((g) => g.soloDeaths > 0),
    fbGot: rate((g) => g.firstBlood === 'got'),
    fbGave: rate((g) => g.firstBlood === 'gave'),
    avgKills: avg('kills'),
    avgDeaths: avg('deaths'),
  };
}

// 辅助装（世界地图集及其升级）、辅助常带的召唤师技能（虚弱、点燃）
const SUPPORT_ITEMS = new Set([3865, 3866, 3867, 3869, 3870, 3871, 3876, 3877]);
const SUPPORT_SPELLS = new Set([3, 14]);

function gamePos(p) {
  if (p.spell1Id === SMITE || p.spell2Id === SMITE) return 'jungle';
  const { lane, role } = p.timeline ?? {};
  if (lane === 'JUNGLE') return 'jungle';
  if (lane === 'TOP') return 'top';
  if (lane === 'MIDDLE' || lane === 'MID') return 'middle';
  if (lane === 'BOTTOM' || lane === 'BOT') {
    // 国际服是 DUO_SUPPORT / DUO_CARRY；国服的战绩里没有这个区分（下路两人都按下路记），
    // 所以再看辅助装和召唤师技能
    if (/SUPPORT/i.test(role ?? '')) return 'utility';
    if (/CARRY/i.test(role ?? '')) return 'bottom';
    const items = [0, 1, 2, 3, 4, 5, 6].map((i) => p.stats?.[`item${i}`]);
    if (items.some((id) => SUPPORT_ITEMS.has(id))) return 'utility';
    if (SUPPORT_SPELLS.has(p.spell1Id) || SUPPORT_SPELLS.has(p.spell2Id)) return 'utility';
    return 'bottom';
  }
  return '';
}

/** 客户端战绩列表 → 该玩家的召唤师峡谷对局（新的在前，去掉重开局）。 */
export function parseMatchList(json, puuid) {
  const out = [];
  const seen = new Set();
  for (const g of json?.games?.games ?? []) {
    if (g.mapId !== 11 || (g.gameMode && g.gameMode !== 'CLASSIC') || (g.gameDuration ?? 9999) < 480) continue;
    if (seen.has(g.gameId)) continue; // 分页重叠时去重
    seen.add(g.gameId);
    const ids = g.participantIdentities ?? [];
    const ident = ids.find((x) => x.player?.puuid === puuid) ?? (ids.length === 1 ? ids[0] : null);
    const p = (g.participants ?? []).find((x) => x.participantId === ident?.participantId);
    if (!p) continue;
    out.push({
      gameId: g.gameId, pid: p.participantId, teamId: p.teamId, championId: p.championId,
      pos: gamePos(p), win: !!p.stats?.win, t: g.gameCreation ?? 0, queue: g.queueId,
    });
  }
  return out.sort((a, b) => b.t - a.t);
}

/** 分页取某人最近 count 局战绩（合并成一份列表）；第一页失败才算失败，后面的页失败就用已取到的。 */
export async function fetchMatchHistory(puuid, fetchJson, count = SCOUT_MATCHES) {
  const games = [];
  for (let beg = 0; beg < count; beg += MATCH_PAGE) {
    const end = Math.min(beg + MATCH_PAGE, count) - 1;
    let page;
    try {
      const raw = await fetchJson(`/lol-match-history/v1/products/lol/${puuid}/matches?begIndex=${beg}&endIndex=${end}`);
      page = raw?.games?.games ?? [];
    } catch (e) {
      if (beg === 0) throw e;
      break;
    }
    games.push(...page);
    if (page.length < end - beg + 1) break; // 没有更多了
  }
  return { games: { games } };
}

const riotName = (p) => (p.gameName ? `${p.gameName}#${p.tagLine ?? ''}` : p.summonerName || p.summonerInternalName || '');

/** 游戏会话 → 双方玩家与分路（系统分配的位置优先，带惩戒的是打野，其余按英雄推断）。 */
export function gamePlayers(gf, myPuuid, roles) {
  const gd = gf?.gameData ?? {};
  const one = gd.teamOne ?? [];
  const two = gd.teamTwo ?? [];
  const sel = new Map((gd.playerChampionSelections ?? []).map((s) => [s.puuid || s.summonerInternalName, s]));
  const build = (team) => {
    const list = team.map((p) => {
      const s = sel.get(p.puuid) ?? sel.get(p.summonerInternalName) ?? {};
      return {
        puuid: p.puuid ?? '',
        summonerId: p.summonerId ?? 0,
        name: riotName(p),
        championId: p.championId || s.championId || 0,
        smite: s.spell1Id === SMITE || s.spell2Id === SMITE,
        fixed: validPos(String(p.selectedPosition ?? '').toLowerCase()),
      };
    });
    const r = inferRoles(list.map((p, i) => ({ key: i, champ: p.championId, fixed: p.fixed || (p.smite ? 'jungle' : '') })), roles);
    list.forEach((p, i) => { p.pos = r.get(i)?.pos ?? ''; });
    return list;
  };
  const mineOne = one.some((p) => p.puuid === myPuuid);
  return { allies: build(mineOne ? one : two), enemies: build(mineOne ? two : one) };
}

async function scoutPlayer(p, fetchJson) {
  let { puuid, name } = p;
  if (!puuid && p.summonerId) puuid = (await fetchJson(`/lol-summoner/v1/summoners/${p.summonerId}`))?.puuid;
  if (!puuid) throw new Error('拿不到对方的账号信息');
  if (!name) {
    const s = await fetchJson(`/lol-summoner/v2/summoners/puuid/${puuid}`).catch(() => null);
    name = s ? riotName(s) : '';
  }
  const list = parseMatchList(await fetchMatchHistory(puuid, fetchJson), puuid);
  const res = { name, status: 'done', games: list.length };
  if (!list.length) return { ...res, note: '最近没有召唤师峡谷战绩（或战绩不公开）' };
  const samePos = list.filter((g) => g.pos === p.pos);
  const pool = samePos.length >= MIN_SAME_POS ? samePos : list;
  const tls = await Promise.all(pool.map((g) => fetchJson(`/lol-match-history/v1/game-timelines/${g.gameId}`).catch(() => null)));
  const ok = pool.map((g, i) => [g, tls[i]]).filter(([, tl]) => tl?.frames?.length);
  Object.assign(res, {
    samePos: samePos.length,
    usedSamePos: pool === samePos,
    sameChamp: list.filter((g) => g.championId === p.championId).length,
    winRate: list.filter((g) => g.win).length / list.length,
    timelines: ok.length,
    lane: summarizeLane(ok.map(([g, tl]) => laneGame(tl, g.pid))),
  });
  if (p.pos === 'jungle') {
    const jg = ok.filter(([g]) => g.pos === 'jungle').map(([g, tl]) => junglePathGame(tl, g.pid, g.teamId));
    res.jungle = summarizeJungle(jg);
    res.jungleSides = summarizeJungleBySide(jg);
  }
  if (!ok.length) res.note = '拿不到对局时间线，只有胜率等基础数据';
  return res;
}

/**
 * 加载界面：分析对面 5 人最近的战绩。fetchJson 为客户端接口请求函数（测试时可替换），
 * 每分析完一人调用一次 onUpdate(当前结果)。
 */
export async function scoutGame(gf, { myPuuid, roles = {}, fetchJson, onUpdate = () => {} }) {
  const gd = gf?.gameData ?? {};
  const scout = { gameId: gd.gameId ?? 0, status: 'loading', error: '', myPos: '', enemySide: '', players: [] };
  const mapId = gf?.map?.id ?? gd.queue?.mapId;
  if (mapId && mapId !== 11) return { ...scout, status: 'skip', error: '只分析召唤师峡谷的对局' };
  const { allies, enemies } = gamePlayers(gf, myPuuid, roles);
  scout.myPos = allies.find((p) => p.puuid === myPuuid)?.pos ?? '';
  // teamOne 是蓝色方（100）、teamTwo 是红色方（200）
  const mineOne = (gd.teamOne ?? []).some((p) => p.puuid === myPuuid);
  scout.enemySide = mineOne ? 'red' : (gd.teamTwo ?? []).some((p) => p.puuid === myPuuid) ? 'blue' : '';
  enemies.sort((a, b) => POSITIONS.indexOf(a.pos) - POSITIONS.indexOf(b.pos));
  scout.players = enemies.map((p) => ({ name: p.name, championId: p.championId, pos: p.pos, status: 'loading' }));
  const snap = () => JSON.parse(JSON.stringify(scout));
  onUpdate(snap());
  await Promise.all(enemies.map(async (p, i) => {
    try {
      Object.assign(scout.players[i], await scoutPlayer(p, fetchJson));
    } catch (e) {
      Object.assign(scout.players[i], { status: 'error', error: e?.message ?? String(e) });
    }
    onUpdate(snap());
  }));
  scout.status = 'done';
  return snap();
}

// ───────────────────────── 大乱斗（嚎哭深渊）：队友 / 对手实力 ─────────────────────────
// 选人时看队友、进游戏后看对面：各自最近的嚎哭深渊对局（普通大乱斗 + 海克斯大乱斗）的胜率、KDA、
// 每分钟伤害、这个英雄玩过几局。界面在独立窗口（proxy/aram.js），这里只出数据。

export const HA_MAP = 12;
// 海克斯大乱斗的队列（客户端里 gameMode 是 KIWI）；普通大乱斗是 450
export const MAYHEM_QUEUES = new Set([2400]);
const ARAM_MATCHES = 40; // 每人看最近多少条战绩
const ARAM_MIN_SECONDS = 300; // 短于 5 分钟的（重开 / 秒投）不算
const ARAM_PRIOR = 10; // 胜率向 50% 收缩的虚拟局数
const ARAM_FEW = 5; // 少于这么多局只显示数据、不评强弱
const ARAM_CACHE_MS = 20 * 60000;

export const isMayhemGame = (g) => MAYHEM_QUEUES.has(g?.queueId) || g?.gameMode === 'KIWI';

/** 客户端战绩列表 → 该玩家的嚎哭深渊对局（新的在前，去掉重开局）。 */
export function parseAramList(json, puuid) {
  const out = [];
  const seen = new Set();
  for (const g of json?.games?.games ?? []) {
    if (g.mapId !== HA_MAP || (g.gameDuration ?? 9999) < ARAM_MIN_SECONDS || seen.has(g.gameId)) continue;
    seen.add(g.gameId);
    const ids = g.participantIdentities ?? [];
    const ident = ids.find((x) => x.player?.puuid === puuid) ?? (ids.length === 1 ? ids[0] : null);
    const p = (g.participants ?? []).find((x) => x.participantId === ident?.participantId);
    if (!p) continue;
    const s = p.stats ?? {};
    out.push({
      gameId: g.gameId, champ: p.championId, win: !!s.win, t: g.gameCreation ?? 0, mayhem: isMayhemGame(g),
      k: s.kills ?? 0, d: s.deaths ?? 0, a: s.assists ?? 0, dmg: s.totalDamageDealtToChampions ?? 0,
      mins: (g.gameDuration ?? 0) / 60,
      augs: [1, 2, 3, 4, 5, 6].map((i) => s[`playerAugment${i}`]).filter((x) => x > 0),
    });
  }
  return out.sort((a, b) => b.t - a.t);
}

/**
 * 嚎哭深渊对局 → 实力摘要。champ：这局用的英雄（看他玩这个英雄的熟练度）。
 * level：strong / normal / weak（收缩后的胜率为主、KDA 为辅），局数太少为 few。
 */
export function aramStrength(games, champ = 0) {
  const n = games.length;
  if (!n) return { games: 0, level: 'few' };
  const sum = (f) => games.reduce((t, g) => t + f(g), 0);
  const wins = sum((g) => (g.win ? 1 : 0));
  const wrAdj = (wins + ARAM_PRIOR * 0.5) / (n + ARAM_PRIOR);
  const kda = (sum((g) => g.k) + sum((g) => g.a)) / Math.max(1, sum((g) => g.d));
  const mins = sum((g) => g.mins);
  const dpm = mins > 0 ? sum((g) => g.dmg) / mins : 0;
  const same = champ ? games.filter((g) => g.champ === champ) : [];
  const score = (wrAdj - 0.5) * 100 + Math.max(-2, Math.min(2, kda - 3)) * 2;
  const level = n < ARAM_FEW ? 'few' : score >= 4 ? 'strong' : score <= -4 ? 'weak' : 'normal';
  const champs = {};
  for (const g of games) {
    const c = (champs[g.champ] ??= [0, 0]);
    c[0]++;
    if (g.win) c[1]++;
  }
  return {
    games: n, mayhem: games.filter((g) => g.mayhem).length, wins, wr: wins / n, wrAdj, kda, dpm,
    champGames: same.length, champWins: same.filter((g) => g.win).length,
    recent: games.slice(0, 10).map((g) => g.win), score, level, champs,
  };
}

/** 游戏会话 → 嚎哭深渊双方玩家（puuid / 名字 / 英雄），自己标 me。 */
export function aramPlayers(gf, myPuuid) {
  const gd = gf?.gameData ?? {};
  const sel = new Map((gd.playerChampionSelections ?? []).map((s) => [s.puuid || s.summonerInternalName, s]));
  const build = (team) => team.map((p) => ({
    puuid: p.puuid ?? '', summonerId: p.summonerId ?? 0, name: riotName(p),
    championId: p.championId || (sel.get(p.puuid) ?? sel.get(p.summonerInternalName))?.championId || 0,
    me: !!myPuuid && p.puuid === myPuuid,
  }));
  const one = build(gd.teamOne ?? []);
  const two = build(gd.teamTwo ?? []);
  const mineOne = one.some((p) => p.me) || !two.some((p) => p.me);
  return { allies: mineOne ? one : two, enemies: mineOne ? two : one };
}

/** 选人会话 → 我方玩家（嚎哭深渊选人只看得到自己这边）。 */
export function aramSelectPlayers(session) {
  return (session?.myTeam ?? []).map((m) => ({
    puuid: m.puuid ?? '', summonerId: m.summonerId ?? 0,
    name: m.gameName ? `${m.gameName}#${m.tagLine ?? ''}` : '',
    championId: m.championId || 0, me: m.cellId === session.localPlayerCellId,
  }));
}

/**
 * 嚎哭深渊对局的战绩缓存：puuid → { t, status, name, games, error }。
 * fetchJson 为客户端接口请求函数（测试时可替换）；同一个人 20 分钟内不重复拉。
 */
export function aramScout(fetchJson, now = () => Date.now()) {
  const cache = new Map();
  const load = async (p, key) => {
    const entry = { t: now(), status: 'loading', name: p.name };
    cache.set(key, entry);
    try {
      let { puuid } = p;
      if (!puuid && p.summonerId) puuid = (await fetchJson(`/lol-summoner/v1/summoners/${p.summonerId}`))?.puuid;
      if (!puuid) throw new Error('拿不到账号信息（可能开了隐藏名字）');
      if (!entry.name) {
        const s = await fetchJson(`/lol-summoner/v2/summoners/puuid/${puuid}`).catch(() => null);
        entry.name = s ? riotName(s) : '';
      }
      entry.games = parseAramList(await fetchMatchHistory(puuid, fetchJson, ARAM_MATCHES), puuid);
      entry.status = 'done';
    } catch (e) {
      Object.assign(entry, { status: 'error', error: e?.message ?? String(e) });
    }
  };
  return {
    /** 当前玩家列表的实力（还没拉过的在后台开始拉，先返回 loading）。 */
    view(players) {
      return players.map((p) => {
        const key = p.puuid || (p.summonerId ? `s${p.summonerId}` : '');
        let e = key ? cache.get(key) : null;
        if (key && (!e || (e.status !== 'loading' && now() - e.t > ARAM_CACHE_MS))) {
          load(p, key);
          e = cache.get(key);
        }
        const base = { name: p.name || e?.name || '', championId: p.championId, me: !!p.me };
        if (!e) return { ...base, status: 'error', error: '拿不到账号信息（可能开了隐藏名字）' };
        if (e.status !== 'done') return { ...base, status: e.status, error: e.error ?? '' };
        return { ...base, status: 'done', ...aramStrength(e.games, p.championId) };
      });
    },
    cache,
  };
}

// ───────────────────────── 自我分析：战绩摘要（客户端插件生成） ─────────────────────────
// 插件用客户端接口取自己最近的对局（10 人明细 + 时间线），每局压成一份几 KB 的摘要存到本地服务；
// 本服高分玩家（王者 / 宗师 / 大师）的同英雄对局用同一个函数压缩，作为"曲线"和"打野路线"的对比对象。

export const HISTORY_GAMES = 60;
// 摘要格式版本：加了新字段时加 1，同步时旧版本的对局会重新分析
export const SUMMARY_VERSION = 2;
const HISTORY_FETCH = 100; // 最近多少条战绩里挑出 60 局召唤师峡谷
const HISTORY_KEEP = 100;
// 只要正常的召唤师峡谷对局：匹配、单双排、灵活排位、快速匹配（不含人机、极速、自定义）
const SR_QUEUES = new Set([400, 420, 430, 440, 490]);
const RANKED_QUEUES = new Set([420, 440]);
export const QUEUE_LABEL = { 400: '匹配', 420: '单双排', 430: '匹配', 440: '灵活', 490: '快速匹配' };
const CURVE_MINUTES = 25;
const BENCH_GAMES = 12; // 本服高分对比：凑够多少局同英雄同位置的对局
const BENCH_SCAN = 150; // 一次最多翻多少个高分玩家的战绩
const BENCH_LADDER = 300;
const APEX_TIERS = ['CHALLENGER', 'GRANDMASTER', 'MASTER'];
const DAY_MS = 24 * 3600 * 1000;

/** 本地服务存储的键（只允许字母数字和 -_）。 */
export const storeKey = (prefix, ...parts) => `${prefix}_${parts.join('_')}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100);

function frameAt(tl, minute) {
  return (tl?.frames ?? []).find((x) => Math.round((x.timestamp ?? 0) / 60000) === minute) ?? null;
}

function pframe(f, pid) {
  const pf = f?.participantFrames;
  return (Array.isArray(pf) ? pf.find((x) => x.participantId === pid) : pf?.[pid]) ?? null;
}

/** 某人每分钟的总经济 / 补刀 / 经验（0 分钟起，到 CURVE_MINUTES 或游戏结束）。 */
export function curveOf(tl, pid) {
  const out = { g: [], cs: [], xp: [] };
  for (let m = 0; m <= CURVE_MINUTES; m++) {
    const p = pframe(frameAt(tl, m), pid);
    if (!p) break;
    out.g.push(p.totalGold ?? 0);
    out.cs.push((p.minionsKilled ?? 0) + (p.jungleMinionsKilled ?? 0));
    out.xp.push(p.xp ?? 0);
  }
  return out.g.length ? out : null;
}

function statsOf(p) {
  const s = p?.stats ?? {};
  return {
    k: s.kills ?? 0, d: s.deaths ?? 0, a: s.assists ?? 0, gold: s.goldEarned ?? 0,
    cs: (s.totalMinionsKilled ?? 0) + (s.neutralMinionsKilled ?? 0),
    dmg: s.totalDamageDealtToChampions ?? 0, taken: s.totalDamageTaken ?? 0,
    vision: s.visionScore ?? 0, wards: s.wardsPlaced ?? 0, cw: s.visionWardsBoughtInGame ?? 0,
    enemyJg: s.neutralMinionsKilledEnemyJungle ?? null,
    items: [0, 1, 2, 3, 4, 5].map((i) => s[`item${i}`]).filter((x) => x > 0),
    keystone: s.perk0 ?? 0,
  };
}

/** 一队 5 人的分路：客户端记录的分路只有一个人时才信（带惩戒的是打野），重复的和缺的都按英雄推断。 */
function teamPositions(list, roles) {
  const recorded = list.map(gamePos);
  const count = (pos) => recorded.filter((x) => x === pos).length;
  const entries = list.map((p, i) => ({
    key: p.participantId,
    champ: p.championId,
    fixed: recorded[i] && count(recorded[i]) === 1 ? recorded[i] : '',
  }));
  const r = inferRoles(entries, roles);
  return list.map((p) => ({ p, pid: p.participantId, champ: p.championId, pos: r.get(p.participantId)?.pos ?? '' }));
}

/**
 * 一局（客户端 /lol-match-history/v1/games/{id} + 时间线）→ 摘要：
 * 双方阵容与分路、我和对线对手的整局数据、每分钟经济 / 补刀 / 经验、死亡时间与位置、对线期击杀、打野路线。
 * puuid 不在这局里、或不是 10 人对局时返回 null。
 */
export function summarizeGame(game, tl, puuid, roles = {}) {
  const ident = (game?.participantIdentities ?? []).find((x) => x.player?.puuid === puuid);
  const parts = game?.participants ?? [];
  if (!ident || parts.length !== 10) return null;
  const mine = parts.find((p) => p.participantId === ident.participantId);
  if (!mine) return null;
  const team = mine.teamId;
  const allies = teamPositions(parts.filter((p) => p.teamId === team), roles);
  const enemies = teamPositions(parts.filter((p) => p.teamId !== team), roles);
  const me = allies.find((x) => x.pid === mine.participantId);
  const opp = me.pos ? enemies.find((x) => x.pos === me.pos) ?? null : null;
  const teamStats = (game.teams ?? []).find((t) => t.teamId === team) ?? {};
  let secs = game.gameDuration ?? 0;
  if (secs > 20000) secs = Math.round(secs / 1000); // 个别接口给的是毫秒
  const pid = mine.participantId;
  const champOf = (id) => parts.find((p) => p.participantId === id)?.championId ?? 0;
  const xy = (p) => (p && Number.isFinite(p.x) && Number.isFinite(p.y) ? [Math.round(p.x), Math.round(p.y)] : null);
  const kills = tl ? killsOf(tl, Infinity) : [];
  const deaths = kills.filter((e) => e.victimId === pid).map((e) => ({
    t: e.timestamp ?? 0,
    zone: e.position ? mapZone(e.position) : '',
    solo: !(e.assistingParticipantIds ?? []).length,
    xy: xy(e.position),
    by: champOf(e.killerId), // 0 = 防御塔 / 野怪
    with: (e.assistingParticipantIds ?? []).map(champOf),
  }));
  // 前 10 分钟：每分钟的位置、参与的击杀 / 阵亡、我方拿的资源（路线图用）
  const EARLY = 10 * 60000;
  const early = tl ? kills.filter((e) => (e.timestamp ?? 0) < EARLY && (e.killerId === pid || e.victimId === pid || assisted(e, pid)))
    .map((e) => ({ t: e.timestamp, type: e.victimId === pid ? 'death' : e.killerId === pid ? 'kill' : 'assist', xy: xy(e.position) })) : [];
  const objs = tl ? (tl.frames ?? []).flatMap((f) => f.events ?? [])
    .filter((e) => e.type === 'ELITE_MONSTER_KILL' && (e.timestamp ?? 0) < EARLY
      && (e.killerTeamId ?? (e.killerId > 0 ? (e.killerId <= 5 ? 100 : 200) : 0)) === team)
    .map((e) => ({ t: e.timestamp, type: e.monsterType, xy: xy(e.position) })) : [];
  const path = tl ? Array.from({ length: 11 }, (_, m) => xy(posAt(tl, pid, m))) : null;
  return {
    v: SUMMARY_VERSION,
    id: game.gameId,
    t: game.gameCreation ?? 0,
    secs,
    queue: game.queueId ?? 0,
    win: !!mine.stats?.win,
    champ: mine.championId,
    pos: me.pos,
    team,
    allies: allies.filter((x) => x !== me).map((x) => ({ champ: x.champ, pos: x.pos })),
    enemies: enemies.map((x) => ({ champ: x.champ, pos: x.pos })),
    me: {
      ...statsOf(mine),
      teamKills: allies.reduce((s, x) => s + (x.p.stats?.kills ?? 0), 0),
      dragons: teamStats.dragonKills ?? 0, heralds: teamStats.riftHeraldKills ?? 0,
      grubs: teamStats.hordeKills ?? 0, barons: teamStats.baronKills ?? 0,
    },
    opp: opp ? { champ: opp.champ, pos: opp.pos, ...statsOf(opp.p) } : null,
    curve: tl ? { me: curveOf(tl, pid), opp: opp ? curveOf(tl, opp.pid) : null } : null,
    deaths,
    route: tl ? { path, early, objs } : null,
    lane: tl ? laneGame(tl, pid) : null,
    jungle: tl && me.pos === 'jungle' ? junglePathGame(tl, pid, team) : null,
  };
}

/** 从客户端高分榜（王者 / 宗师 / 大师）的返回里找出玩家 puuid，按胜点从高到低。结构不确定，所以整棵树里找。 */
export function ladderPuuids(json) {
  const found = [];
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (typeof v.puuid === 'string' && v.puuid.length > 8) found.push({ puuid: v.puuid, lp: v.leaguePoints ?? 0 });
      Object.values(v).forEach(walk);
    }
  };
  walk(json);
  found.sort((a, b) => b.lp - a.lp);
  return [...new Set(found.map((x) => x.puuid))];
}

// ───────────────────────── 自我分析：统计（独立窗口里计算） ─────────────────────────

const per = (sum, n) => (n ? sum / n : null);
const minutesOf = (g) => Math.max(g.secs, 60) / 60;

/** 按位置 / 英雄 / 队列筛选摘要。 */
export function filterGames(games, { pos = '', champ = 0, ranked = false } = {}) {
  return (games ?? []).filter((g) => (!pos || g.pos === pos) && (!champ || g.champ === champ)
    && (!ranked || RANKED_QUEUES.has(g.queue)));
}

/** 一组对局的场均 / 分均数据（摘要格式的 me 行）。 */
export function aggregate(games) {
  const n = games.length;
  if (!n) return null;
  const sum = (f) => games.reduce((s, g) => s + f(g), 0);
  const mins = sum(minutesOf);
  const kills = sum((g) => g.me.k);
  const deaths = sum((g) => g.me.d);
  const assists = sum((g) => g.me.a);
  const teamKills = sum((g) => g.me.teamKills ?? 0);
  return {
    n,
    wins: sum((g) => (g.win ? 1 : 0)),
    wr: sum((g) => (g.win ? 1 : 0)) / n,
    k: kills / n, d: deaths / n, a: assists / n,
    kda: (kills + assists) / Math.max(deaths, 1),
    kp: teamKills ? (kills + assists) / teamKills : null,
    csm: sum((g) => g.me.cs) / mins,
    gpm: sum((g) => g.me.gold) / mins,
    dpm: sum((g) => g.me.dmg) / mins,
    dtpm: sum((g) => g.me.taken) / mins,
    cw: sum((g) => g.me.cw) / n,
    wpm: sum((g) => g.me.wards) / mins,
    vspm: sum((g) => g.me.vision ?? 0) / mins,
    mins: mins / n,
  };
}

const OPGG_POS = { TOP: 'top', JUNGLE: 'jungle', MID: 'middle', ADC: 'bottom', SUPPORT: 'utility' };

/**
 * 韩服绝活的同样指标（OP.GG）：优先用排行榜前几名最近的本英雄、本位置单局明细；
 * 本位置不够 5 局就用全部位置；一局都没有时退回排行榜的赛季汇总（没有参团率）。
 */
export function krAggregate(kr, pos = '') {
  if (!kr) return null;
  const all = (kr.games ?? []).map((g) => ({ ...g, pos: OPGG_POS[g.pos] ?? '' }));
  const samePos = pos ? all.filter((g) => g.pos === pos) : all;
  const games = samePos.length >= 5 ? samePos : all;
  if (games.length) {
    const sum = (f) => games.reduce((s, g) => s + f(g), 0);
    const mins = sum(minutesOf);
    const k = sum((g) => g.k);
    const d = sum((g) => g.d);
    const a = sum((g) => g.a);
    const tk = sum((g) => g.teamKills ?? 0);
    return {
      src: 'games', samePos: games === samePos, n: games.length, players: new Set(games.map((g) => g.player)).size,
      wins: sum((g) => (g.win ? 1 : 0)), wr: sum((g) => (g.win ? 1 : 0)) / games.length,
      k: k / games.length, d: d / games.length, a: a / games.length, kda: (k + a) / Math.max(d, 1),
      kp: tk ? (k + a) / tk : null,
      csm: sum((g) => g.cs) / mins, gpm: sum((g) => g.gold) / mins, dpm: sum((g) => g.dmg) / mins,
      dtpm: sum((g) => g.taken) / mins, cw: sum((g) => g.cw) / games.length, wpm: sum((g) => g.wards) / mins,
      vspm: null, mins: mins / games.length,
      dragons: sum((g) => g.dragons) / games.length, heralds: sum((g) => g.heralds) / games.length,
      grubs: sum((g) => g.grubs) / games.length,
    };
  }
  const ps = (kr.players ?? []).slice(0, 10).filter((p) => p.play > 0);
  if (!ps.length) return null;
  const sum = (k) => ps.reduce((s, p) => s + (p[k] ?? 0), 0);
  const play = sum('play');
  const mins = sum('secs') / 60;
  return {
    src: 'season', samePos: false, n: play, players: ps.length,
    wins: sum('win'), wr: sum('win') / play,
    k: sum('kill') / play, d: sum('death') / play, a: sum('assist') / play,
    kda: (sum('kill') + sum('assist')) / Math.max(sum('death'), 1), kp: null,
    csm: sum('cs') / mins, gpm: sum('gold') / mins, dpm: sum('dmg') / mins, dtpm: sum('taken') / mins,
    cw: sum('cw') / play, wpm: null, vspm: null, mins: mins / play,
  };
}

/** 比较行：higher = 越高越好；gap 是"值得提一句"的差距（同单位）。 */
const METRICS = [
  { key: 'wr', label: '胜率', fmt: 'pct', higher: true, gap: 0.05 },
  { key: 'k', label: '场均击杀', fmt: 1, higher: true, gap: 1.5 },
  { key: 'd', label: '场均死亡', fmt: 1, higher: false, gap: 1 },
  { key: 'a', label: '场均助攻', fmt: 1, higher: true, gap: 2 },
  { key: 'kda', label: 'KDA', fmt: 2, higher: true, gap: 0.8 },
  { key: 'kp', label: '参团率', fmt: 'pct', higher: true, gap: 0.08 },
  { key: 'csm', label: '分均补刀', fmt: 1, higher: true, gap: 0.8, rel: true },
  { key: 'gpm', label: '分均经济', fmt: 0, higher: true, gap: 40, rel: true },
  { key: 'dpm', label: '分均伤害', fmt: 0, higher: true, gap: 100, rel: true },
  { key: 'dtpm', label: '分均承伤', fmt: 0, higher: null },
  { key: 'cw', label: '场均真眼', fmt: 1, higher: true, gap: 0.8 },
  { key: 'wpm', label: '分均插眼', fmt: 2, higher: true, gap: 0.12 },
  { key: 'mins', label: '平均时长(分)', fmt: 1, higher: null },
];

/** 我 vs 参照：每项的差值与好坏（差距超过 gap 才算明显）。 */
export function compareMetrics(mine, ref) {
  if (!mine || !ref) return [];
  return METRICS.filter((m) => mine[m.key] != null && ref[m.key] != null).map((m) => {
    const diff = mine[m.key] - ref[m.key];
    let verdict = '';
    if (m.higher != null && Math.abs(diff) >= m.gap) verdict = (diff > 0) === m.higher ? 'good' : 'bad';
    return { ...m, mine: mine[m.key], ref: ref[m.key], diff, verdict };
  });
}

/** 和对线对手在第 minute 分钟的经济 / 补刀 / 经验差（有时间线、有对手、游戏打到这一分钟的对局）。 */
export function laneDiff(games, minute) {
  const ok = games.filter((g) => g.curve?.me?.g?.length > minute && g.curve?.opp?.g?.length > minute);
  if (!ok.length) return null;
  const avg = (k) => ok.reduce((s, g) => s + g.curve.me[k][minute] - g.curve.opp[k][minute], 0) / ok.length;
  return {
    n: ok.length, minute, gold: avg('g'), cs: avg('cs'), xp: avg('xp'),
    ahead: ok.filter((g) => g.curve.me.g[minute] > g.curve.opp.g[minute]).length / ok.length,
  };
}

/** 每分钟的平均值曲线：who = 'me' | 'opp' | 'diff'（我 − 对手）。至少 minN 局打到该分钟才画。 */
export function avgCurve(games, key, who = 'me', minN = 3) {
  const out = [];
  for (let m = 0; m <= CURVE_MINUTES; m++) {
    const vals = [];
    for (const g of games) {
      const a = g.curve?.me?.[key]?.[m];
      const b = g.curve?.opp?.[key]?.[m];
      if (who === 'me' && a != null) vals.push(a);
      else if (who === 'opp' && b != null) vals.push(b);
      else if (who === 'diff' && a != null && b != null) vals.push(a - b);
    }
    if (vals.length < minN) break;
    out.push({ x: m, y: vals.reduce((s, v) => s + v, 0) / vals.length, n: vals.length });
  }
  return out;
}

const DEATH_BUCKETS = [[0, 10], [10, 20], [20, 30], [30, Infinity]];

/** 死亡分布：各时间段场均死亡、死在哪片区域、单杀占比、对线期（前 14 分钟）场均死亡。 */
export function deathProfile(games) {
  const withTl = games.filter((g) => g.curve);
  const n = withTl.length;
  if (!n) return null;
  const all = withTl.flatMap((g) => g.deaths);
  const zones = {};
  for (const d of all) if (d.zone) zones[d.zone] = (zones[d.zone] ?? 0) + 1;
  return {
    n,
    total: all.length / n,
    buckets: DEATH_BUCKETS.map(([a, b]) => ({
      from: a, to: b,
      perGame: all.filter((d) => d.t >= a * 60000 && d.t < b * 60000).length / n,
      // 打到这个时间段的对局里，平均每局死几次（后期段只算打到那时的对局）
      games: withTl.filter((g) => g.secs > a * 60).length,
    })),
    zones,
    solo: all.length ? all.filter((d) => d.solo).length / all.length : null,
    early: all.filter((d) => d.t < LANE_PHASE_MS).length / n,
  };
}

export const DEATH_KIND = {
  gank: '被打野抓', 'solo-opp': '被对线对手单杀', solo: '被单杀', duo: '被两人击杀', fight: '团战 / 多人',
  other: '防御塔 / 野怪', multi: '多人击杀',
};
const PHASE_LABEL = { lane: '对线期', mid: '中期', late: '后期' };

/**
 * 给一次死亡分类：被打野抓 / 被对线对手单杀 / 被单杀 / 被两人击杀 / 团战（3 人以上）/ 防御塔野怪。
 * 还算出阶段（前 14 分钟对线期、25 分钟前中期、之后后期）和死亡那一分钟和对线对手的经济差。
 * 旧格式（没有击杀者）的只能分出单杀 / 多人。
 */
export function classifyDeath(g, d) {
  const phase = d.t < LANE_PHASE_MS ? 'lane' : d.t < 25 * 60000 ? 'mid' : 'late';
  const gd = laneAt(g, 'g', Math.floor(d.t / 60000));
  if (d.by === undefined) return { ...d, phase, gd, kind: d.solo ? 'solo' : 'multi', killers: [] };
  const killers = [d.by, ...(d.with ?? [])].filter((x) => x > 0);
  const enemyJg = g.enemies?.find((e) => e.pos === 'jungle')?.champ;
  let kind;
  if (!killers.length) kind = 'other';
  else if (killers.length >= 3) kind = 'fight';
  else if (g.pos !== 'jungle' && enemyJg && killers.includes(enemyJg)) kind = 'gank';
  else if (killers.length === 1) kind = g.opp && killers[0] === g.opp.champ ? 'solo-opp' : 'solo';
  else kind = 'duo';
  return { ...d, phase, gd, kind, killers };
}

/**
 * 死亡复盘：最近 n 局（有时间线的）每次死亡分好类，统计各类次数、最常见的"阶段 + 类型 + 地点"。
 * 返回 { games: [{ g, deaths }], n, total, byKind, top }。
 */
export function deathReview(games, n = 10) {
  const list = games.filter((g) => g.curve).slice(0, n).map((g) => ({ g, deaths: g.deaths.map((d) => classifyDeath(g, d)) }));
  const all = list.flatMap((x) => x.deaths);
  const byKind = {};
  const combo = new Map();
  for (const d of all) {
    byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;
    const k = `${d.phase}|${d.kind}|${d.zone}`;
    combo.set(k, (combo.get(k) ?? 0) + 1);
  }
  const best = [...combo.entries()].sort((a, b) => b[1] - a[1])[0];
  const top = best && best[1] >= 3 ? (([phase, kind, zone]) => ({ phase, kind, zone, count: best[1] }))(best[0].split('|')) : null;
  return { games: list, n: list.length, total: all.length, byKind, top };
}

/** 按英雄（或位置）分组的战绩表，局数多的在前。 */
export function groupStats(games, by = 'champ') {
  const groups = new Map();
  for (const g of games) {
    const k = g[by];
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(g);
  }
  return [...groups.entries()].map(([k, list]) => ({ key: k, ...aggregate(list), gd15: laneDiff(list, 15)?.gold ?? null }))
    .sort((a, b) => b.n - a.n || b.wr - a.wr);
}

/** 连胜连败：输了之后（2 小时内接着打的）下一局胜率、连输两局后的胜率、赢了之后的胜率。 */
export function streakStats(games) {
  const list = [...games].sort((a, b) => a.t - b.t);
  const after = { win: [0, 0], loss: [0, 0], loss2: [0, 0] };
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1];
    if (list[i].t - (prev.t + prev.secs * 1000) > 2 * 3600 * 1000) continue;
    const w = list[i].win ? 1 : 0;
    const bucket = prev.win ? after.win : after.loss;
    bucket[0] += w;
    bucket[1]++;
    if (i >= 2 && !prev.win && !list[i - 2].win && list[i].t - list[i - 2].t < 4 * 3600 * 1000) {
      after.loss2[0] += w;
      after.loss2[1]++;
    }
  }
  const rate = ([w, n]) => ({ n, wr: n ? w / n : null });
  return { afterWin: rate(after.win), afterLoss: rate(after.loss), afterLoss2: rate(after.loss2) };
}

/** 赢的局 vs 输的局：前 14 分钟死亡、15 分钟经济差、10 分钟补刀，找出"输的时候差在哪"。 */
export function winLossSplit(games) {
  const side = (list) => {
    if (!list.length) return null;
    const tl = list.filter((g) => g.curve);
    const cs10 = tl.filter((g) => g.curve.me?.cs?.length > 10).map((g) => g.curve.me.cs[10]);
    return {
      n: list.length,
      early: tl.length ? tl.reduce((s, g) => s + g.deaths.filter((d) => d.t < LANE_PHASE_MS).length, 0) / tl.length : null,
      gd15: laneDiff(list, 15)?.gold ?? null,
      cs10: per(cs10.reduce((s, v) => s + v, 0), cs10.length),
      d: list.reduce((s, g) => s + g.me.d, 0) / list.length,
    };
  };
  return { win: side(games.filter((g) => g.win)), loss: side(games.filter((g) => !g.win)) };
}

/** 对位记录：某位置上遇到的对线英雄 → 局数、我的胜场。 */
export function matchupRecord(games, pos) {
  const rec = new Map();
  for (const g of games) {
    if (g.pos !== pos || !g.opp) continue;
    const r = rec.get(g.opp.champ) ?? { id: g.opp.champ, n: 0, wins: 0, gd10: 0, gdN: 0 };
    r.n++;
    if (g.win) r.wins++;
    const a = g.curve?.me?.g?.[10];
    const b = g.curve?.opp?.g?.[10];
    if (a != null && b != null) {
      r.gd10 += a - b;
      r.gdN++;
    }
    rec.set(g.opp.champ, r);
  }
  return [...rec.values()].map((r) => ({ ...r, wr: r.wins / r.n, gd10: r.gdN ? r.gd10 / r.gdN : null }))
    .sort((a, b) => b.n - a.n || a.wr - b.wr);
}

/** 装备 / 基石符文出现频率（前 topN 个）。只数成装：ddragon 里没有下一级、总价 ≥ minGold 的装备。 */
export function itemFreq(games, items, { pick = (g) => g.me?.items ?? g.items ?? [], minGold = 1000, topN = 6 } = {}) {
  const count = new Map();
  for (const g of games) {
    for (const id of new Set(pick(g))) {
      const it = items?.[id];
      if (!it || it.into?.length || (it.gold ?? 0) < minGold) continue;
      count.set(id, (count.get(id) ?? 0) + 1);
    }
  }
  return [...count.entries()].map(([id, c]) => ({ id: Number(id), share: c / Math.max(games.length, 1) }))
    .sort((a, b) => b.share - a.share).slice(0, topN);
}

export function keystoneFreq(games, pick = (g) => g.me?.keystone ?? g.keystone ?? 0) {
  const count = new Map();
  for (const g of games) {
    const k = pick(g);
    if (k) count.set(k, (count.get(k) ?? 0) + 1);
  }
  return [...count.entries()].map(([id, c]) => ({ id: Number(id), share: c / games.length })).sort((a, b) => b.share - a.share);
}

/**
 * "推荐练的英雄"：把我最近每一局的对局环境（对面这一路是谁、我方其他位置是谁）当成以后会遇到的局面，
 * 算某位置每个候选英雄在这些局面里的平均综合胜率（对线 + 配合，OP.GG），再结合我自己用它的战绩。
 *   推荐分 = (我用它的胜场 + m × 环境期望胜率) / (我用它的局数 + m)
 * 返回 { list, envN, opponents }，list 按推荐分降序。onProgress(已完成, 总数) 用于显示进度。
 */
export async function practiceRecs(games, pos, { tier = DEFAULT_TIER, pool = {}, onProgress = () => {} } = {}) {
  const roleData = await getRoleTable(tier);
  const roles = roleData.roles;
  const envs = games.map((g) => {
    const opp = g.enemies.find((e) => e.pos === pos)?.champ ?? 0;
    const team = [...g.allies, ...(g.pos !== pos ? [{ champ: g.champ, pos: g.pos }] : [])];
    const allies = team.filter((a) => a.pos && a.pos !== pos && a.champ > 0).map((a) => ({ id: a.champ, pos: a.pos }));
    return { opp, allies };
  }).filter((e) => e.opp || e.allies.length);
  if (!envs.length) return { list: [], envN: 0, opponents: [] };

  const played = filterGames(games, { pos });
  const mineBy = new Map();
  for (const g of played) {
    const r = mineBy.get(g.champ) ?? { n: 0, w: 0 };
    r.n++;
    r.w += g.win ? 1 : 0;
    mineBy.set(g.champ, r);
  }
  const poolIds = (pool[pos] ?? []).map(Number).filter((n) => n > 0);
  const candidates = [...new Set([...positionCandidates(roles, pos), ...poolIds, ...mineBy.keys()])].filter((id) => roles[id]);
  const total = candidates.length * 2;
  let done = 0;
  const tick = () => onProgress(++done, total);

  // 第一轮：只看对线（每个候选 1 个请求），挑出前 20 + 英雄池 + 玩过的，再拉配合表细算
  const matchups = {};
  await Promise.all(candidates.map(async (id) => { matchups[id] = await getMatchups(id, pos, tier); tick(); }));
  const scoreEnv = (id, syn) => {
    let s = 0;
    for (const e of envs) {
      s += scoreCandidate({
        id, matchups: matchups[id] ?? { base: roles[id]?.[pos] ? { play: roles[id][pos].play, winRate: roles[id][pos].winRate } : null, counters: {} },
        laneOpp: e.opp || undefined, synergies: syn, allies: syn ? e.allies : [], roles,
      }).score;
    }
    return s / envs.length;
  };
  const first = candidates.map((id) => ({ id, lane: scoreEnv(id, null) })).sort((a, b) => b.lane - a.lane);
  const keep = new Set([...first.slice(0, 20).map((x) => x.id), ...poolIds, ...mineBy.keys()]);
  const finals = first.filter((x) => keep.has(x.id));
  done = candidates.length + (candidates.length - finals.length);
  const synergies = {};
  await Promise.all(finals.map(async ({ id }) => { synergies[id] = await getSynergies(id, pos, tier); tick(); }));

  const oppCount = new Map();
  for (const e of envs) if (e.opp) oppCount.set(e.opp, (oppCount.get(e.opp) ?? 0) + 1);
  const opponents = [...oppCount.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ id, n }));
  const list = finals.map(({ id }) => {
    const expected = scoreEnv(id, synergies[id] ?? {});
    const base = matchups[id]?.base;
    const baseWr = base ? shrink(base.winRate * base.play, base.play, 0.5) : (roles[id]?.[pos]?.winRate ?? 0.5);
    const mine = mineBy.get(id) ?? { n: 0, w: 0 };
    // 常遇到的前 3 个对线英雄，这个英雄打他们的对位胜率
    const vs = opponents.slice(0, 3).map((o) => ({ id: o.id, wr: matchupWinRate(matchups[id], null, id, o.id).wr }));
    return {
      id, expected, baseWr, envLift: expected - baseWr, mine,
      score: shrink(mine.w, mine.n, expected, PERSONAL_PRIOR),
      inPool: poolIds.includes(id), vs,
    };
  }).sort((a, b) => b.score - a.score);
  return { list, envN: envs.length, opponents };
}
const PERSONAL_PRIOR = 10;

const ZONE_NAME = { top: '上路', mid: '中路', bot: '下路', river: '河道', jungle: '野区', base: '基地' };

// ───── 目标追踪 ─────

const laneAt = (g, k, m) => {
  const a = g.curve?.me?.[k]?.[m];
  const b = g.curve?.opp?.[k]?.[m];
  return a != null && b != null ? a - b : null;
};

/** 可以设目标的指标：get(一局摘要) → 数值（这局没数据返回 null）；higher = 越高越好。 */
export const GOAL_METRICS = {
  cs10: { label: '10 分钟补刀', higher: true, fmt: 0, get: (g) => g.curve?.me?.cs?.[10] ?? null },
  early: { label: '前 14 分钟死亡', higher: false, fmt: 0, get: (g) => (g.curve ? g.deaths.filter((d) => d.t < LANE_PHASE_MS).length : null) },
  gd10: { label: '10 分钟经济差', higher: true, fmt: 0, get: (g) => laneAt(g, 'g', 10) },
  gd15: { label: '15 分钟经济差', higher: true, fmt: 0, get: (g) => laneAt(g, 'g', 15) },
  csm: { label: '分均补刀', higher: true, fmt: 1, get: (g) => g.me.cs / minutesOf(g) },
  deaths: { label: '死亡', higher: false, fmt: 0, get: (g) => g.me.d },
  kp: { label: '参团率', higher: true, fmt: 'pct', get: (g) => (g.me.teamKills ? (g.me.k + g.me.a) / g.me.teamKills : null) },
  cw: { label: '真眼', higher: true, fmt: 0, get: (g) => g.me.cw },
  vspm: { label: '分均视野分', higher: true, fmt: 2, get: (g) => (g.me.vision ?? 0) / minutesOf(g) },
  dpm: { label: '分均伤害', higher: true, fmt: 0, get: (g) => g.me.dmg / minutesOf(g) },
};

export function goalMet(goal, v) {
  const m = GOAL_METRICS[goal.metric];
  if (!m || v == null) return null;
  return m.higher ? v >= goal.target : v <= goal.target;
}

export const goalText = (goal) => {
  const m = GOAL_METRICS[goal.metric];
  const t = m?.fmt === 'pct' ? pct0(goal.target) : goal.target;
  return `${m?.label ?? goal.metric} ${m?.higher ? '≥' : '≤'} ${t}${goal.pos ? `（${POS_LABEL[goal.pos]}）` : ''}`;
};

/**
 * 某个目标在最近 maxN 局（该位置、有数据的）里的情况，按时间从旧到新：
 * points [{x, y, met, id, t, champ}]、avg（近 5 局滚动平均）、recent / prev（最近 10 局、再之前 10 局的达标局数）。
 */
export function goalProgress(games, goal, maxN = 30) {
  const m = GOAL_METRICS[goal.metric];
  if (!m) return null;
  const list = games.filter((g) => !goal.pos || g.pos === goal.pos)
    .map((g) => ({ g, v: m.get(g) })).filter((x) => x.v != null)
    .sort((a, b) => a.g.t - b.g.t).slice(-maxN);
  const points = list.map(({ g, v }, i) => ({ x: i + 1, y: v, met: goalMet(goal, v), id: g.id, t: g.t, champ: g.champ }));
  const avg = points.map((p, i) => {
    const w = points.slice(Math.max(0, i - 4), i + 1);
    return { x: p.x, y: w.reduce((s, q) => s + q.y, 0) / w.length, n: w.length };
  });
  const hits = (arr) => ({ n: arr.length, met: arr.filter((p) => p.met).length });
  return { goal, points, avg, recent: hits(points.slice(-10)), prev: hits(points.slice(-20, -10)) };
}

/** 推荐目标：挑当前平均最弱的几项，目标定在"比现在好一点"。已有的指标不重复推荐。 */
export function suggestGoals(games, existing = [], pos = '') {
  const list = games.filter((g) => !pos || g.pos === pos);
  if (list.length < 5) return [];
  const avg = (k, from = list) => {
    const vals = from.map((g) => GOAL_METRICS[k].get(g)).filter((v) => v != null);
    return vals.length >= 5 ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
  };
  const out = [];
  const add = (metric, target, why, p = pos) => {
    if (!existing.some((x) => x.metric === metric && (x.pos ?? '') === p)) out.push({ metric, target, pos: p, why });
  };
  const early = avg('early');
  if (early != null && early > 1) add('early', 1, `现在平均 ${early.toFixed(1)} 次`);
  // 补刀目标只对单人线 / 射手有意义：没指定位置时按打得最多的那条线定，目标也只算那条线
  const lanePos = pos || groupStats(list.filter((g) => ['top', 'middle', 'bottom'].includes(g.pos)), 'pos')[0]?.key || '';
  const cs10 = ['top', 'middle', 'bottom'].includes(lanePos) ? avg('cs10', list.filter((g) => g.pos === lanePos)) : null;
  if (cs10 != null && cs10 < 75) {
    add('cs10', Math.min(80, Math.round((cs10 + 6) / 5) * 5), `${POS_LABEL[lanePos]}现在平均 ${Math.round(cs10)}`, lanePos);
  }
  const gd10 = avg('gd10');
  if (gd10 != null && gd10 < 0) add('gd10', 0, `现在平均 ${Math.round(gd10)}`);
  const cw = avg('cw');
  if (cw != null && cw < 2) add('cw', 2, `现在平均 ${cw.toFixed(1)} 个`);
  const deaths = avg('deaths');
  if (deaths != null && deaths > 5) add('deaths', Math.max(3, Math.floor(deaths - 1)), `现在平均 ${deaths.toFixed(1)} 次`);
  return out.slice(0, 3);
}

const REPORT_KEYS = ['k', 'd', 'a', 'kp', 'csm', 'gpm', 'dpm', 'cw', 'wpm'];

/**
 * 单局报告：这一局 vs 我平时（同英雄同位置至少 3 局，否则同位置）、vs 韩服绝活（kr 为 krAggregate 结果）。
 * 返回 { g, base: { n, by }, rows, krRows, lane: [[分钟, 本局, 平时]], early, avgEarly, highlights }。
 */
export function gameReport(g, games, kr = null) {
  const others = games.filter((x) => x.id !== g.id);
  const sameChamp = others.filter((x) => x.champ === g.champ && x.pos === g.pos);
  const base = sameChamp.length >= 3 ? sameChamp : others.filter((x) => x.pos === g.pos);
  const one = aggregate([g]);
  const avg = aggregate(base);
  const pick = (rows) => rows.filter((r) => REPORT_KEYS.includes(r.key));
  const rows = pick(compareMetrics(one, avg));
  const krRows = pick(compareMetrics(one, kr));
  const lane = [5, 10, 15].map((m) => [m, laneDiff([g], m), laneDiff(base, m)]);
  const early = g.curve ? g.deaths.filter((d) => d.t < LANE_PHASE_MS).length : null;
  const avgEarly = deathProfile(base)?.early ?? null;

  const hl = [];
  const add = (level, text, weight) => hl.push({ level, text, weight });
  const row = (k) => rows.find((r) => r.key === k);
  const cs = row('csm');
  if (cs && Math.abs(cs.diff) >= 0.8) {
    add(cs.diff < 0 ? 'bad' : 'good', `分均补刀 ${cs.mine.toFixed(1)}，比你平时${cs.diff < 0 ? '少' : '多'} ${Math.abs(cs.diff).toFixed(1)}`, Math.abs(cs.diff));
  }
  const d = row('d');
  if (d && Math.abs(d.diff) >= 2) {
    add(d.diff > 0 ? 'bad' : 'good', `死了 ${d.mine} 次，${d.diff > 0 ? '比平时多' : '比平时少'} ${Math.abs(d.diff).toFixed(1)} 次`, Math.abs(d.diff) / 2);
  }
  if (early != null && early >= 2 && (avgEarly == null || early >= avgEarly + 1)) {
    add('bad', `前 14 分钟死了 ${early} 次${avgEarly != null ? `（平时 ${avgEarly.toFixed(1)}）` : ''}`, early / 2);
  }
  const [, l10, b10] = lane[1];
  if (l10) {
    const ref = b10?.gold ?? 0;
    if (l10.gold - ref <= -500) add('bad', `10 分钟比对线对手少 ${Math.round(-l10.gold)} 经济${b10 ? `（平时 ${signed(b10.gold)}）` : ''}`, (ref - l10.gold) / 500);
    else if (l10.gold - ref >= 500) add('good', `10 分钟领先对线对手 ${signed(l10.gold)} 经济${b10 ? `（平时 ${signed(b10.gold)}）` : ''}`, (l10.gold - ref) / 500);
  }
  const kp = row('kp');
  if (kp && Math.abs(kp.diff) >= 0.15) {
    add(kp.diff < 0 ? 'warn' : 'good', `参团率 ${pct0(kp.mine)}（平时 ${pct0(kp.ref)}）`, Math.abs(kp.diff) * 4);
  }
  const dmg = row('dpm');
  if (dmg && dmg.ref && Math.abs(dmg.diff / dmg.ref) >= 0.3) {
    add(dmg.diff < 0 ? 'warn' : 'good', `分均伤害 ${Math.round(dmg.mine)}（平时 ${Math.round(dmg.ref)}）`, Math.abs(dmg.diff / dmg.ref));
  }
  const krCs = krRows.find((r) => r.key === 'csm');
  if (krCs && krCs.ref && krCs.diff / krCs.ref <= -0.15) {
    add('warn', `补刀比韩服绝活少 ${Math.round((-krCs.diff / krCs.ref) * 100)}%（他们 ${krCs.ref.toFixed(1)}/分）`, 0.5);
  }
  const rank = { bad: 0, warn: 1, good: 2 };
  hl.sort((a, b) => rank[a.level] - rank[b.level] || b.weight - a.weight);
  return { g, base: { n: base.length, by: base === sameChamp ? 'champ' : 'pos' }, rows, krRows, lane, early, avgEarly, highlights: hl };
}

/**
 * 需要提升的点：把各项对比里差距明显的挑出来，按严重程度排序。
 * input: { mine, kr, lane10, lane15, deaths, split, streak, champs, recs, jungle, benchJungle }
 * 返回 [{ level: 'bad' | 'warn' | 'good', title, text }]
 */
export function selfInsights({ mine, kr, lane10, lane15, deaths, split, streak, champs = [], jungle, benchJungle, champName = '', review }) {
  const out = [];
  const add = (level, title, text, weight) => out.push({ level, title, text, weight });
  if (mine && kr && mine.n >= 3) {
    const rel = (k) => (kr[k] ? (mine[k] - kr[k]) / kr[k] : 0);
    if (rel('csm') <= -0.12) {
      add('bad', '补刀', `${champName}分均补刀 ${mine.csm.toFixed(1)}，韩服绝活 ${kr.csm.toFixed(1)}（少 ${Math.round(-rel('csm') * 100)}%）。`
        + '对线期每波兵先算好补刀，回城和游走前先把兵线处理掉。', -rel('csm') * 3);
    }
    if (mine.d - kr.d >= 1) {
      add('bad', '死亡', `场均死亡 ${mine.d.toFixed(1)} 次，韩服绝活 ${kr.d.toFixed(1)} 次。死得少比杀得多更容易赢。`, (mine.d - kr.d) / 2);
    }
    if (kr.kp != null && mine.kp != null && kr.kp - mine.kp >= 0.08) {
      add('warn', '参团', `参团率 ${pct0(mine.kp)}，韩服绝活 ${pct0(kr.kp)}。小龙 / 先锋 / 团战前提前靠过去。`, (kr.kp - mine.kp) * 5);
    }
    if (rel('dpm') <= -0.2) {
      add('warn', '输出', `分均伤害 ${Math.round(mine.dpm)}，韩服绝活 ${Math.round(kr.dpm)}（少 ${Math.round(-rel('dpm') * 100)}%）。`, -rel('dpm') * 2);
    }
    if (kr.cw - mine.cw >= 0.8) {
      add('warn', '视野', `场均买真眼 ${mine.cw.toFixed(1)} 个，韩服绝活 ${kr.cw.toFixed(1)} 个。每次回城带一个真眼。`, (kr.cw - mine.cw) / 2);
    }
    if (rel('csm') >= 0.05 && mine.d <= kr.d) add('good', '发育', `补刀和死亡都不输韩服绝活（分均补刀 ${mine.csm.toFixed(1)}），继续保持。`, 0);
  }
  if (lane10 && lane10.n >= 3 && (lane10.gold <= -250 || lane10.cs <= -8)) {
    add('bad', '对线期', `10 分钟时平均比对线对手少 ${Math.round(-lane10.gold)} 经济、${(-lane10.cs).toFixed(0)} 刀（${lane10.n} 局），`
      + `只有 ${pct0(lane10.ahead)} 的对局 10 分钟领先。先学稳住对线：别换血亏、注意对面打野。`, 1.5);
  } else if (lane15 && lane15.n >= 3 && lane15.gold >= 400) {
    add('good', '对线期', `15 分钟平均领先对线对手 ${Math.round(lane15.gold)} 经济，对线是你的强项，领先后多去帮队友扩大优势。`, 0);
  }
  if (deaths && deaths.n >= 3) {
    if (deaths.early >= 1.5) {
      add('bad', '前期阵亡', `前 14 分钟场均死 ${deaths.early.toFixed(1)} 次${deaths.solo != null ? `，其中被单杀占 ${pct0(deaths.solo)}` : ''}。对线压太深或没看对面打野位置。`, deaths.early - 0.5);
    }
    const zones = Object.entries(deaths.zones).sort((a, b) => b[1] - a[1]);
    const totalDeaths = zones.reduce((s, [, c]) => s + c, 0);
    if (zones.length && totalDeaths >= 10 && zones[0][1] / totalDeaths >= 0.35 && ['river', 'jungle'].includes(zones[0][0])) {
      add('warn', '死亡位置', `${pct0(zones[0][1] / totalDeaths)} 的死亡发生在${ZONE_NAME[zones[0][0]]}。没视野时别一个人进${ZONE_NAME[zones[0][0]]}。`, 0.8);
    }
    const late = deaths.buckets.find((b) => b.from === 20);
    if (late && late.games >= 3 && late.perGame >= 2.5) {
      add('warn', '中后期失误', `20~30 分钟场均死 ${late.perGame.toFixed(1)} 次，中后期单带 / 抓单时注意小地图。`, 0.7);
    }
  }
  if (split?.win && split?.loss && split.loss.n >= 3 && split.win.n >= 3 && split.loss.early != null && split.win.early != null
    && split.loss.early - split.win.early >= 0.8) {
    add('warn', '输局的共同点', `输的局前 14 分钟平均死 ${split.loss.early.toFixed(1)} 次，赢的局 ${split.win.early.toFixed(1)} 次：前期少送就能多赢不少。`, 0.9);
  }
  if (streak?.afterLoss2?.n >= 4 && streak.afterLoss2.wr <= 0.35) {
    add('warn', '连败', `连输两局后接着打，胜率只有 ${pct0(streak.afterLoss2.wr)}（${streak.afterLoss2.n} 局）。连败两把就休息一下。`, 0.8);
  }
  for (const c of champs) {
    if (c.n >= 5 && c.wr <= 0.4) add('warn', '英雄池', `${c.name ?? ''} ${c.n} 局只赢 ${pct0(c.wr)}，暂时少用，或者专门练一练它的对线。`, 0.5);
  }
  if (jungle && jungle.n >= 3) {
    if (jungle.firstGankAvg != null && benchJungle?.firstGankAvg != null && jungle.firstGankAvg - benchJungle.firstGankAvg >= 60000) {
      add('warn', '打野节奏', `第一次抓到人平均在 ${clock(jungle.firstGankAvg)}，本服高分 ${clock(benchJungle.firstGankAvg)}。刷完第一轮野区就找机会。`, 0.8);
    }
    if (jungle.earlyDeath >= 0.4) add('warn', '打野前期', `${pct0(jungle.earlyDeath)} 的对局前 8 分钟就死过，注意对面打野的位置和反蹲。`, 0.7);
  }
  if (review?.top && review.top.count >= 4) {
    const t = review.top;
    add('warn', '最常见的死法', `最近 ${review.n} 局里有 ${t.count} 次是${PHASE_LABEL[t.phase]}在${ZONE_NAME[t.zone] ?? '同一个地方'}${DEATH_KIND[t.kind]}，`
      + '到「死亡复盘」里点回放看看这几次。', t.count / 4);
  }
  const rank = { bad: 0, warn: 1, good: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level] || b.weight - a.weight);
}

// ───────────────────────── 渲染（纯函数，返回 HTML 字符串） ─────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pct = (p) => (p == null ? '—' : `${(p * 100).toFixed(1)}%`);
const signedPct = (d) => `${d >= 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(1)}%`;
const cname = (idx, id) => idx.byId[id]?.name ?? (id ? `#${id}` : '—');
const wrClass = (p) => (p == null ? '' : p >= 0.52 ? 'good' : p <= 0.48 ? 'bad' : '');
const deltaClass = (d) => (d >= 0.005 ? 'good' : d <= -0.005 ? 'bad' : '');

function icon(idx, id, size = 24) {
  const c = idx.byId[id];
  if (!c) return '';
  return `<img class="bph-ic" width="${size}" height="${size}" src="${DDRAGON}/cdn/${esc(idx.version)}/img/champion/${esc(c.img)}" title="${esc(c.title)}" alt="">`;
}

function sampleNote(play) {
  if (!play) return '<span class="bph-dim">无对位数据</span>';
  return play < LOW_SAMPLE ? `<span class="bph-warn">${play} 局·样本少</span>` : `<span class="bph-dim">${play} 局</span>`;
}

/** 推荐条目第二行：对线 + 组合明细。 */
function scoreDetail(idx, s) {
  const bits = [];
  if (s.parts.lane) {
    const l = s.parts.lane;
    bits.push(`对线 <span class="bph-wr ${wrClass(l.wr)}">${pct(l.wr)}</span> ${sampleNote(l.play)}`);
  } else {
    bits.push(`该位置平均 ${pct(s.parts.baseWr)}${s.parts.basePlay < LOW_SAMPLE ? ' <span class="bph-warn">样本少</span>' : ''}`);
  }
  const crs = s.parts.cross.filter((x) => x.wr != null);
  if (crs.length) {
    bits.push(`对其他路 ${crs.map((x) => `${icon(idx, x.enemy, 16)}<span class="${wrClass(x.wr)}" title="比你平时 ${signedPct(x.lift)}，${x.games} 局">${pct(x.wr)}</span>`).join(' ')}`);
  }
  const syn = s.parts.synergy.filter((x) => x.wr != null);
  if (syn.length) {
    bits.push(`配合 ${syn.map((x) => `${icon(idx, x.ally, 16)}<span class="${deltaClass(x.lift)}">${signedPct(x.lift)}</span>`).join(' ')}`);
  } else if (s.parts.synergy.length) {
    bits.push('<span class="bph-dim">配合：无组合数据</span>');
  }
  return `<div class="bph-sub2">${bits.join(' · ')}</div>`;
}

const FIT_TAGS = [['lane', '克对线'], ['cross', '克其他路'], ['synergy', '配合好']];

/** 对线 / 对其他路 / 配合 中明显高于平均的项打标签。 */
function fitTags(s) {
  return FIT_TAGS.filter(([k]) => (s.parts.lift?.[k] ?? 0) >= FIT_MIN)
    .map(([k, label]) => `<span class="bph-tag" title="比平均 ${signedPct(s.parts.lift[k])}">${label}</span>`)
    .join('');
}

function renderRecList(idx, list, poolSet) {
  let html = '<ol class="bph-list">';
  for (const r of list) {
    const inPool = poolSet?.has(r.id) ? '<span class="bph-tag bph-tag-pool" title="在你的英雄池里">池</span>' : '';
    html += `<li>${icon(idx, r.id)} <span class="bph-name">${esc(cname(idx, r.id))}</span>
      <span class="bph-wr ${wrClass(r.score)}">${pct(r.score)}</span>${fitTags(r)}${inPool}${scoreDetail(idx, r)}</li>`;
  }
  return `${html}</ol>`;
}

const POS_SOURCE = { override: '手动', assigned: '系统分配', inferred: '按所选英雄推断', pool: '按英雄池猜测' };

function renderBan(a, idx) {
  if (a.ban.done) return '';
  const who = a.ban.forChamp ? `针对你亮的 ${icon(idx, a.ban.forChamp, 18)}<b>${esc(cname(idx, a.ban.forChamp))}</b>` : '针对你的英雄池（还没亮英雄）';
  let html = `<div class="bph-h">Ban 推荐 <span class="bph-dim">${who}</span></div>`;
  if (a.order) {
    const o = a.order;
    let hint = `你是第 ${o.index}/${o.total} 手，之后对面还有 ${o.enemyAfter} 人选`;
    if (o.enemyAfter >= 3) hint += ' — <span class="bph-warn">容易被针对，建议 ban 掉最克你的英雄</span>';
    else if (o.enemyAfter === 0) hint += ' — 你最后出手，可以放心看对面再 counter';
    html += `<div class="bph-row">${hint}</div>`;
  }
  if (a.ban.list.length === 0) {
    html += '<div class="bph-empty">没有可用的对位数据。</div>';
    return html;
  }
  html += '<ol class="bph-list">';
  for (const b of a.ban.list) {
    let detail;
    if (b.hits.length === 1) {
      const h = b.hits[0];
      detail = `你对他 <span class="bph-wr ${wrClass(h.wr)}">${pct(h.wr)}</span>（${signedPct(h.delta)}），遇到概率 ${pct(h.share)}`;
    } else {
      const worse = b.hits.filter((h) => h.delta < -0.01).length;
      detail = `克制你英雄池里 ${worse} 个英雄`;
    }
    html += `<li>${icon(idx, b.id)} <span class="bph-name">${esc(cname(idx, b.id))}</span>
      <span class="bph-dim">威胁 ${(b.threat * 1000).toFixed(1)}‰</span><div class="bph-sub2">${detail}</div></li>`;
  }
  html += '</ol>';
  return html;
}

function renderRec(a, idx, posOverride) {
  if (!a) {
    return '<div class="bph-empty">进入选人后会自动分析。<br>可以先到「英雄池」页检查各位置的英雄。</div>';
  }
  const opts = [`<option value="">自动</option>`]
    .concat(POSITIONS.map((p) => `<option value="${p}" ${posOverride === p ? 'selected' : ''}>${POS_LABEL[p]}</option>`))
    .join('');
  let html = `<div class="bph-row">我的位置：<b>${POS_LABEL[a.myPos]}</b>
    <span class="bph-dim">（${POS_SOURCE[a.myPosSource] ?? ''}）</span>
    <select data-act="pos" title="手动指定位置">${opts}</select></div>`;

  if (a.laneOpp) {
    let tag = '';
    if (a.laneOpp.manual) tag = '<span class="bph-dim">（手动指定）</span>';
    else if (a.laneOpp.inferred) tag = `<span class="bph-dim">（推断，该英雄走此路占比 ${pct(a.laneOpp.roleRate)}；不对的话在下面「各路对位」里改）</span>`;
    html += `<div class="bph-row">对线：${icon(idx, a.laneOpp.id)} <b>${esc(cname(idx, a.laneOpp.id))}</b> ${tag}</div>`;
  } else {
    html += '<div class="bph-row bph-dim">对线对手还没选，暂按平均胜率 + 队友配合排序</div>';
  }

  html += renderBan(a, idx);

  if (a.current) {
    const c = a.current;
    html += `<div class="bph-card">${icon(idx, c.id, 32)}<div><b>${esc(cname(idx, c.id))}</b>
      综合 <span class="bph-wr ${wrClass(c.score)}">${pct(c.score)}</span>${fitTags(c)}${scoreDetail(idx, c)}</div></div>`;
  }

  html += '<div class="bph-h">英雄池推荐 <span class="bph-dim">（综合 = 平均 + 对线 + 对其他路 + 配合）</span></div>'
    + '<div class="bph-sub2">综合是各项相乘的粗估，对面越强整体越低；主要看英雄之间谁高谁低。</div>';
  if (a.poolSize === 0) {
    html += `<div class="bph-empty">「${POS_LABEL[a.myPos]}」英雄池是空的：到「英雄池」页添加你常玩的英雄，或者先看下面的全部英雄推荐。</div>`;
  } else if (a.recs.length === 0) {
    html += '<div class="bph-empty">英雄池里的英雄都被禁用或已被选走了。</div>';
  } else {
    html += renderRecList(idx, a.recs);
  }

  html += `<div class="bph-h">全部英雄推荐 <span class="bph-dim">（${POS_LABEL[a.myPos]}常见的 ${a.allCount} 个英雄里前 ${a.allRecs.length} 名）</span></div>`;
  if (a.synergyPending) html += '<div class="bph-dim">配合数据加载中…（暂时只用了队友那一侧的组合数据）</div>';
  html += a.allRecs.length ? renderRecList(idx, a.allRecs, new Set(a.poolIds)) : '<div class="bph-empty">没有可用的统计数据。</div>';

  const anyManual = Object.values(a.enemyByPos).some((e) => e.manual);
  html += `<div class="bph-h">各路对位 <span class="bph-dim">敌方分路是推断的，不对就在右边选谁在这一路</span>
    ${anyManual ? '<button data-act="enemy-pos-reset" title="恢复自动推断">重置</button>' : ''}</div><table class="bph-table">`;
  for (const l of a.lanes) {
    const ally = l.ally ? `${icon(idx, l.ally, 20)}${esc(cname(idx, l.ally))}` : '<span class="bph-dim">—</span>';
    const wr = l.mu ? `<span class="bph-wr ${wrClass(l.mu.wr)}">${pct(l.mu.wr)}</span>` : '';
    html += `<tr><td class="bph-dim">${POS_LABEL[l.pos]}</td><td>${ally}</td><td>${wr}</td><td>${enemyLaneCell(a, idx, l)}</td></tr>`;
  }
  html += '</table>';
  if (a.team) {
    html += `<div class="bph-row">阵容粗估胜率 <span class="bph-wr ${wrClass(a.team.p)}">${pct(a.team.p)}</span>
      <span class="bph-dim">（${a.team.n} 路对位相乘的朴素估计，偏乐观，仅供参考）</span></div>`;
  }
  html += crossNote(a.crossStatus);
  html += `<div class="bph-foot">OP.GG ${esc(a.opggVersion)} · ${TIERS[a.tier] ?? a.tier} · 全球服数据；胜率均按 ${PRIOR_GAMES} 局先验收缩。
    对线：OP.GG；对其他路：LoLalytics（≥100 局的对局才有）；配合：OP.GG 每个位置最常见的 10 个队友英雄（双方各查一次）。
    全部英雄：该位置出场占比 ≥ ${MIN_SHARE * 100}% 的英雄；标签表示该项比平均高 ${FIT_MIN * 100}% 以上。</div>`;
  return html;
}

/** 各路对位里敌方那一格：头像 + 下拉框（选谁在这一路），推断的标「推」、手动的标「手」。 */
function enemyLaneCell(a, idx, l) {
  const ids = a.enemyIds ?? [];
  if (!ids.length) return '<span class="bph-dim">—</span>';
  const cur = l.enemy?.id ?? 0;
  const opts = [`<option value="" ${cur ? '' : 'selected'}>—</option>`]
    .concat(ids.map((id) => `<option value="${id}" ${id === cur ? 'selected' : ''}>${esc(cname(idx, id))}</option>`))
    .join('');
  const mark = !l.enemy ? '' : l.enemy.manual ? '<sup class="bph-me">手</sup>' : l.enemy.inferred ? '<sup>推</sup>' : '';
  return `${cur ? icon(idx, cur, 20) : ''}<select data-act="enemy-pos" data-pos="${l.pos}" title="对面谁在${POS_LABEL[l.pos]}">${opts}</select>${mark}`;
}

/**
 * 手动指定某个敌方英雄在 pos 路（id 为 0 表示清掉这一路的手动指定）。
 * 同一路只留一个手动指定；该英雄原来指定的别的路让出来，重新推断。
 */
export function setEnemyPos(enemyPos, pos, id) {
  const out = {};
  for (const [k, p] of Object.entries(enemyPos ?? {})) {
    if (p !== pos && Number(k) !== id) out[k] = p;
  }
  if (id > 0) out[id] = pos;
  return out;
}

function crossNote(st) {
  if (!st || st.wanted === 0) return '';
  if (st.pending) return '<div class="bph-dim">对其他路数据加载中…（LoLalytics，首次每个敌人约 5 秒）</div>';
  if (st.ok === st.wanted) return `<div class="bph-dim">对其他路数据：LoLalytics ${esc(st.patch)}（${st.ok} 个敌方英雄）</div>`;
  if (!st.proxyDown && st.ok + (st.noData ?? 0) === st.wanted) {
    return `<div class="bph-dim">对其他路数据：LoLalytics ${esc(st.patch)}（${st.ok} 个敌方英雄；${st.noData} 个很少走这条路，没有数据）</div>`;
  }
  if (st.proxyDown) {
    return '<div class="bph-warn">对其他路数据缺失：本地代理没连上。它应随英雄联盟自动启动；'
      + '刚打开客户端时可能要等几秒；还不行就双击桌面上的「BP 助手」（或 启动代理.bat）</div>';
  }
  return `<div class="bph-warn">对其他路数据部分缺失（${st.ok}/${st.wanted}）：${esc(st.error)}</div>`;
}

function renderEnemyTips(idx, id, d, open) {
  if (!d) return `<div class="bph-dim">${esc(cname(idx, id))}：资料加载失败</div>`;
  const tips = d.enemytips.length ? `<ul>${d.enemytips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : '<div class="bph-dim">官方资料没有收录对抗技巧</div>';
  const spells = d.spells.map((s) => `<tr><td><b>${s.key}</b></td><td>${esc(s.name)}</td><td>CD ${esc(s.cd)}</td><td>射程 ${esc(s.range)}</td></tr>`).join('');
  return `<details ${open ? 'open' : ''}><summary>${icon(idx, id)} <b>${esc(cname(idx, id))}</b> 怎么打</summary>
    ${tips}<div class="bph-dim">被动：${esc(d.passive.name)}</div><table class="bph-table">${spells}</table></details>`;
}

function renderTips(a, idx) {
  if (!a) return '<div class="bph-empty">进入选人后显示对抗技巧。</div>';
  let html = '';
  const opp = a.laneOpp?.id;
  if (opp) {
    const lane = a.current?.parts.lane;
    if (lane) {
      html += `<div class="bph-row">OP.GG 对位：${esc(cname(idx, a.current.id))} vs ${esc(cname(idx, opp))}
        <span class="bph-wr ${wrClass(lane.wr)}">${pct(lane.wr)}</span> ${sampleNote(lane.play)}</div>`;
    }
    html += renderEnemyTips(idx, opp, a.tips.enemies[opp], true);
  }
  if (a.myChamp && a.tips.mine?.allytips?.length) {
    html += `<details open><summary>${icon(idx, a.myChamp)} <b>${esc(cname(idx, a.myChamp))}</b> 使用技巧</summary>
      <ul>${a.tips.mine.allytips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details>`;
  }
  const others = Object.keys(a.tips.enemies).map(Number).filter((id) => id !== opp);
  if (others.length) {
    html += '<div class="bph-h">其他敌方英雄</div>';
    for (const id of others) html += renderEnemyTips(idx, id, a.tips.enemies[id], false);
  }
  if (!html) html = '<div class="bph-empty">敌方还没有锁定英雄。</div>';
  html += '<div class="bph-foot">技巧来自 Riot 官方英雄资料（Data Dragon 中文），为通用打法，不针对具体对位。</div>';
  return html;
}

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;
const pct0 = (p) => (p == null ? '—' : `${Math.round(p * 100)}%`);

function scoutHeader(idx, p, label) {
  const name = p.name ? `<span class="bph-dim">${esc(p.name)}</span>` : '';
  return `${label} ${icon(idx, p.championId, 20)}<b>${esc(cname(idx, p.championId))}</b> ${name}`;
}

function scoutSample(p) {
  if (!p.games) return '';
  const pos = p.usedSamePos ? `本位置 ${p.samePos} 局` : `本位置只有 ${p.samePos} 局，按全部对局`;
  return `最近 ${p.games} 局胜率 ${pct0(p.winRate)}（${pos}，玩这个英雄 ${p.sameChamp} 局）`;
}

function scoutStatus(p) {
  if (p.status === 'loading') return '<div class="bph-dim">分析中…</div>';
  if (p.status === 'error') return `<div class="bph-warn">分析失败：${esc(p.error)}</div>`;
  return p.note ? `<div class="bph-warn">${esc(p.note)}</div>` : '';
}

const SIDE_LABEL = { blue: '蓝色方', red: '红色方' };

/** 对面打野在某一方的习惯：起手营地、常见路线、常去哪路，加一张"他最典型的一局"路线图（其他各局淡线垫底）。 */
function renderJungleSide(idx, side, s, here) {
  const team = side === 'blue' ? 100 : 200;
  const cls = side === 'blue' ? 'bph-s1' : 'bph-s2';
  const head = `<div class="bph-side-head"><i class="bph-key ${cls}"></i><b>${SIDE_LABEL[side]}</b>${s ? ` <span class="bph-dim">${s.n} 局</span>` : ''}
    ${here ? '<span class="bph-tag">本局他在这边</span>' : ''}</div>`;
  if (!s) return `<div class="bph-map">${head}<div class="bph-dim">最近没有在${SIDE_LABEL[side]}打野的对局</div></div>`;
  const rows = [];
  rows.push(`起手：${s.starts.map((x) => `<b>${START_LABEL[x.start]}</b> ${pct0(x.share)}`).join(' · ') || '—'}`);
  if (s.firstCamps.length) {
    rows.push(`<span class="bph-dim">1 分钟时在：${s.firstCamps.slice(0, 3).map((c) => `${esc(campName(c.camp))}附近 ${c.n} 局`).join(' · ')}</span>`);
  }
  if (s.route?.n >= 2) rows.push(`常见路线：${s.route.camps.map((c) => esc(campName(c))).join(' → ')} <span class="bph-dim">（${s.route.n} 局）</span>`);
  if (s.target) {
    const top = LANE_ZONES.slice().sort((a, b) => s.target[b] - s.target[a])[0];
    rows.push(`前期最常去：<b>${ZONE_LABEL[top]}</b> ${pct0(s.target[top])}`);
  }
  rows.push(s.firstGankAvg != null ? `第一次抓到人：<b>${clock(s.firstGankAvg)}</b>（${pct0(s.gankGames)} 的对局）` : '前 8 分钟很少抓到人');
  const objs = Object.entries(s.objs).sort((a, b) => b[1] - a[1]);
  if (objs.length) rows.push(`先拿：${objs.slice(0, 2).map(([k, v]) => `${OBJ_LABEL[k] ?? k} ${v} 局`).join(' · ')}`);
  const map = s.typical
    ? routeMap([{ team, route: { path: s.typical, early: [], objs: [] } }], {
      version: idx.version, mirror: false, detail: true, cls,
      faint: s.paths.filter((x) => x !== s.typical).map((path) => ({ team, route: { path } })),
    })
    : '';
  return `<div class="bph-map">${head}${rows.map((r) => `<div class="bph-sub2 bph-side-row">${r}</div>`).join('')}${map}</div>`;
}

function renderJungleSides(idx, p, enemySide) {
  const sides = p.jungleSides;
  if (!sides || (!sides.blue && !sides.red)) return '';
  const order = enemySide === 'red' ? ['red', 'blue'] : ['blue', 'red'];
  return `<div class="bph-h2">分红蓝方看</div><div class="bph-maps">${order.map((side) => renderJungleSide(idx, side, sides[side], side === enemySide)).join('')}</div>
    <div class="bph-sub2">路线图：粗线是他在这一方最典型的一局（和其他各局最接近的那局，数字是分钟），淡线是其他各局；
    按真实地图方向画，没有翻转。起手 = 1 分钟时站在哪个野怪旁边（野怪 1:30 刷新）。</div>`;
}

function renderJungler(idx, p, myZone, enemySide = '') {
  let html = `<div class="bph-h">${scoutHeader(idx, p, '对面打野')}</div>${scoutStatus(p)}`;
  const j = p.jungle;
  if (p.status !== 'done') return html;
  if (!j) return `${html}<div class="bph-dim">最近没有可分析的打野对局。</div>`;
  const rows = [];
  const bySide = p.jungleSides && (p.jungleSides.blue || p.jungleSides.red);
  if (j.startTop != null && !bySide) {
    const top = j.startTop >= 0.5;
    rows.push(`开野：<b>${top ? '上半区' : '下半区'}</b> ${pct0(top ? j.startTop : 1 - j.startTop)}
      <span class="bph-dim">（上半区 = 靠上路一侧，${j.sidedN} 局）</span>`);
  }
  if (j.target) {
    const order = LANE_ZONES.slice().sort((a, b) => j.target[b] - j.target[a]);
    const bits = order.map((z) => {
      const me = z === myZone ? ' bph-me' : '';
      return `<span class="${me}">${ZONE_LABEL[z]} ${pct0(j.target[z])}</span>`;
    });
    rows.push(`前期常去：${bits.join(' · ')}`);
    rows.push(`<span class="bph-dim">前 8 分钟参与击杀：上 ${j.lanes.top} · 中 ${j.lanes.mid} · 下 ${j.lanes.bot} 次；
      3~7 分钟出现在：上 ${j.roam.top} · 中 ${j.roam.mid} · 下 ${j.roam.bot} 次</span>`);
  }
  if (j.firstGankAvg != null) {
    rows.push(`前 8 分钟抓到人的对局 ${pct0(j.gankGames)}，第一次平均在 <b>${clock(j.firstGankAvg)}</b>`);
  } else {
    rows.push('前 8 分钟很少抓到人（偏刷野）');
  }
  rows.push(`1~2 分钟入侵你方野区：${pct0(j.invade)} · 前 8 分钟被击杀：${pct0(j.earlyDeath)}`);
  const objs = Object.entries(j.objs).sort((a, b) => b[1] - a[1]);
  if (objs.length) rows.push(`第一个资源：${objs.map(([k, v]) => `${OBJ_LABEL[k] ?? k} ${v} 局`).join(' · ')}`);
  if (myZone && j.target?.[myZone] >= 0.4) {
    rows.push(`<span class="bph-warn">你这一路（${ZONE_LABEL[myZone]}）是他前期最常去的，注意视野，开局别压太深。</span>`);
  }
  html += rows.map((r) => `<div class="bph-row">${r}</div>`).join('');
  html += renderJungleSides(idx, p, enemySide);
  return `${html}<div class="bph-sub2">${scoutSample(p)}，分析了 ${j.n} 局打野时间线</div>`;
}

function renderLaner(idx, p, mine) {
  const label = POS_LABEL[p.pos] ?? '未知位置';
  let html = `<div class="${mine ? 'bph-card bph-col' : 'bph-row'}"><div>${scoutHeader(idx, p, label)}${mine ? ' <span class="bph-tag">你的对线</span>' : ''}</div>`;
  html += scoutStatus(p);
  const l = p.lane;
  if (p.status === 'done' && l) {
    html += `<div>前 14 分钟拿到击杀 <span class="bph-wr ${l.killRate >= 0.6 ? 'bad' : ''}">${pct0(l.killRate)}</span>
      （单杀 ${pct0(l.soloRate)}）· 被击杀 <span class="bph-wr ${l.deathRate >= 0.6 ? 'good' : ''}">${pct0(l.deathRate)}</span>
      （被单杀 ${pct0(l.soloDeathRate)}）</div>
      <div class="bph-sub2">一血：拿到 ${pct0(l.fbGot)} · 送出 ${pct0(l.fbGave)} · 场均前 14 分钟 ${l.avgKills.toFixed(1)} 杀 ${l.avgDeaths.toFixed(1)} 死 · ${l.n} 局时间线</div>`;
  }
  if (p.status === 'done') html += `<div class="bph-sub2">${scoutSample(p)}</div>`;
  return `${html}</div>`;
}

function renderScout(scout, idx) {
  if (!scout) {
    return '<div class="bph-empty">进入游戏（加载界面）后，会自动分析对面打野的路线习惯和对线选手的击杀概率。'
      + '<br>游戏是全屏的话，按 Alt+Tab 切到 BP 助手窗口查看。</div>';
  }
  if (scout.status === 'skip' || scout.status === 'error') return `<div class="bph-empty">${esc(scout.error)}</div>`;
  let html = `<div class="bph-row">对面最近的战绩${scout.status === 'loading' ? ' <span class="bph-dim">分析中…（约 20~60 秒）</span>' : ''}</div>`;
  const myZone = POS_ZONE[scout.myPos] ?? '';
  const jg = scout.players.filter((p) => p.pos === 'jungle');
  for (const p of jg) html += renderJungler(idx, p, myZone, scout.enemySide);
  html += '<div class="bph-h">对线</div>';
  for (const p of scout.players.filter((x) => x.pos !== 'jungle')) {
    html += renderLaner(idx, p, myZone && POS_ZONE[p.pos] === myZone);
  }
  html += `<div class="bph-foot">数据：客户端战绩（每人最近 ${SCOUT_MATCHES} 局）+ 对局时间线（每分钟一个位置点、每次击杀的位置）。
    百分比 = 出现该情况的对局占比，局数少时仅供参考。只用赛前可见的历史战绩。</div>`;
  return html;
}

// ───── 自我分析页 ─────

/** 简洁的数轴刻度（count 个左右的整齐数，间隔不小于 minStep）。 */
export function niceTicks(min, max, count = 4, minStep = 0) {
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(minStep, [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw));
  const ticks = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 1e-6; v += step) ticks.push(Number(v.toFixed(6)));
  if (ticks[ticks.length - 1] < max) ticks.push(Number((ticks[ticks.length - 1] + step).toFixed(6)));
  return ticks;
}

/** 11px 字体下的大致宽度：中文约 11px，其余约 6.5px。 */
const textWidth = (s) => [...String(s)].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? 11 : 6.5), 0);

const compact = (v, signed = false) => {
  const sign = signed && v > 0 ? '+' : v < 0 ? '−' : '';
  const a = Math.abs(v);
  const s = a >= 1000 ? `${(a / 1000).toFixed(a >= 10000 ? 0 : 1).replace(/\.0$/, '')}K` : `${Math.round(a)}`;
  return sign + s;
};

const minuteTick = (x) => (x % 5 === 0 ? `${x}${x ? '′' : ''}` : null);

/**
 * 折线图（SVG 字符串）：series = [{ label, cls, points: [{x, y, n}] }]，默认 x 是分钟。
 * 细线、细网格、终点标注；悬停某个 x 显示竖线和各条线的数值（纯 CSS，不需要脚本）。
 *   signed：数值带正负号（差值图），并画出 0 线；fmt：自定义数值格式
 *   xTick(x) → 刻度文字或 null；xTip(x) → 悬停提示的标题
 *   ref：{ y, label } 参考线（如目标值）；dots：[{ x, y, met }] 每个 x 一个点（达标 ✔ / 没达标 ✖）
 *   integer：数值是整数（死亡次数等），刻度间隔至少 1
 */
export function lineChart({ series, signed = false, unit = '', fmt: fmtValue, xTick = minuteTick, xTip = (x) => `${x} 分钟`, ref = null, dots = [], integer = false }) {
  const all = series.flatMap((s) => s.points).concat(dots);
  if (!all.length) return '<div class="bph-dim">数据不够画图</div>';
  const W = 520;
  const H = 150;
  const L = 40;
  const R = 56;
  const T = 8;
  const B = 20;
  const xs = all.map((p) => p.x);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const ys = all.map((p) => p.y).concat(signed ? [0] : [], ref ? [ref.y] : []);
  const ticks = niceTicks(Math.min(...ys), Math.max(...ys), 4, integer ? 1 : 0);
  const y0 = ticks[0];
  const y1 = ticks[ticks.length - 1];
  const sx = (x) => L + ((x - xMin) / Math.max(xMax - xMin, 1)) * (W - L - R);
  const sy = (y) => T + (1 - (y - y0) / (y1 - y0 || 1)) * (H - T - B);
  const fmt = fmtValue ?? ((v) => compact(v, signed) + unit);
  let svg = `<svg class="bph-chart" viewBox="0 0 ${W} ${H}" role="img">`;
  for (const t of ticks) {
    svg += `<line class="${signed && t === 0 ? 'bph-zero' : 'bph-grid'}" x1="${L}" x2="${W - R}" y1="${sy(t)}" y2="${sy(t)}"/>`
      + `<text class="bph-axis" x="${L - 4}" y="${sy(t) + 3}" text-anchor="end">${esc(fmt(t))}</text>`;
  }
  for (let x = xMin; x <= xMax; x++) {
    const label = xTick(x);
    if (label != null) svg += `<text class="bph-axis" x="${sx(x)}" y="${H - 6}" text-anchor="middle">${esc(label)}</text>`;
  }
  if (ref) {
    svg += `<line class="bph-ref" x1="${L}" x2="${W - R}" y1="${sy(ref.y)}" y2="${sy(ref.y)}"/>`
      + `<text class="bph-end" x="${W - R + 4}" y="${sy(ref.y) + 4}">${esc(ref.label)}</text>`;
  }
  for (const p of dots) {
    svg += `<circle class="bph-pt ${p.met ? 'bph-met' : 'bph-miss'}" cx="${sx(p.x)}" cy="${sy(p.y)}" r="3.5"/>`;
  }
  series.forEach((s, i) => {
    if (!s.points.length) return;
    const d = s.points.map((p, j) => `${j ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join('');
    const last = s.points[s.points.length - 1];
    svg += `<path class="bph-line ${s.cls ?? `bph-s${i + 1}`}" d="${d}"/>`
      + `<circle class="bph-dot ${s.cls ?? `bph-s${i + 1}`}" cx="${sx(last.x)}" cy="${sy(last.y)}" r="4"/>`;
    if (!ref || Math.abs(sy(last.y) - sy(ref.y)) > 10) {
      svg += `<text class="bph-end" x="${sx(last.x) + 7}" y="${sy(last.y) + 4}">${esc(fmt(last.y))}</text>`;
    }
  });
  // 悬停层：每个 x 一个透明的竖条，悬停时显示竖线和提示框
  const step = (W - L - R) / Math.max(xMax - xMin, 1);
  for (let x = xMin; x <= xMax; x++) {
    const rows = series.map((s) => ({ s, p: s.points.find((p) => p.x === x) })).filter((r) => r.p);
    const dot = dots.find((p) => p.x === x);
    if (!rows.length && !dot) continue;
    const text = [xTip(x)];
    if (dot) text.push(`本局 ${fmt(dot.y)} ${dot.met ? '✔ 达标' : '✖ 没达标'}`);
    for (const r of rows) text.push(`${series.length > 1 || dot ? `${r.s.label} ` : ''}${fmt(r.p.y)}${r.p.n != null && !dot ? `（${r.p.n} 局）` : ''}`);
    const boxW = Math.max(...text.map(textWidth)) + 12;
    const bx = Math.min(Math.max(sx(x) - boxW / 2, 0), W - boxW);
    svg += `<g class="bph-hx"><rect class="bph-hit" x="${sx(x) - step / 2}" y="${T}" width="${step}" height="${H - T - B}"/>`
      + `<line class="bph-cross" x1="${sx(x)}" x2="${sx(x)}" y1="${T}" y2="${H - B}"/>`
      + `<rect class="bph-tip" x="${bx}" y="${T}" width="${boxW}" height="${text.length * 13 + 6}" rx="3"/>`
      + text.map((t, j) => `<text class="bph-tiptext" x="${bx + 6}" y="${T + 14 + j * 13}">${esc(t)}</text>`).join('')
      + '</g>';
  }
  svg += '</svg>';
  const legend = series.length > 1
    ? `<div class="bph-legend">${series.map((s, i) => `<span><i class="${s.cls ?? `bph-s${i + 1}`}"></i>${esc(s.label)}</span>`).join('')}</div>`
    : '';
  return legend + svg;
}

const num = (v, d = 1) => (v == null ? '—' : Number(v).toFixed(d));
const fmtMetric = (m, v) => (v == null ? '—' : m.fmt === 'pct' ? pct0(v) : num(v, m.fmt));
const signed = (v, d = 0) => (v == null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}`);
const posOptions = (cur, all = '全部位置') => [`<option value="">${all}</option>`]
  .concat(POSITIONS.map((p) => `<option value="${p}" ${cur === p ? 'selected' : ''}>${POS_LABEL[p]}</option>`)).join('');

function itemIcons(idx, items, list) {
  if (!list.length) return '<span class="bph-dim">—</span>';
  return list.map((x) => {
    const it = items?.[x.id];
    const img = it ? `<img class="bph-ic" width="20" height="20" src="${DDRAGON}/cdn/${esc(idx.version)}/img/item/${esc(it.img)}" alt="">` : '';
    return `<span class="bph-chip" title="${esc(it?.name ?? x.id)}">${img}${esc(it?.name ?? `#${x.id}`)} ${pct0(x.share)}</span>`;
  }).join('');
}

function keystoneChips(keystones, list) {
  if (!list.length) return '<span class="bph-dim">—</span>';
  return list.slice(0, 3).map((x) => {
    const k = keystones?.[x.id];
    const img = k ? `<img class="bph-ic" width="18" height="18" src="${DDRAGON}/cdn/img/${esc(k.icon)}" alt="">` : '';
    return `<span class="bph-chip">${img}${esc(k?.name ?? `#${x.id}`)} ${pct0(x.share)}</span>`;
  }).join('');
}

function jobLine(job, what) {
  if (!job) return '';
  if (job.status === 'queued') return `<span class="bph-dim">${what}：等客户端接手…（英雄联盟客户端要开着）</span>`;
  if (job.status === 'running') {
    const prog = job.total ? ` ${job.done}/${job.total}` : '';
    return `<span class="bph-dim">${what}：${esc(job.step ?? '进行中')}${prog}${job.found != null ? `，已找到 ${job.found} 局` : ''}…</span>`;
  }
  if (job.status === 'error') return `<span class="bph-warn">${what}失败：${esc(job.error)}</span>`;
  return '';
}

function renderInsights(list) {
  if (!list.length) return '<div class="bph-dim">样本里没有特别明显的短板（局数多一些会更准）。</div>';
  const icon = { bad: '✖', warn: '▲', good: '✔' };
  return `<ul class="bph-insights">${list.map((x) => `<li class="bph-${x.level}"><b>${icon[x.level]} ${esc(x.title)}</b> ${esc(x.text)}</li>`).join('')}</ul>`;
}

function renderCompareTable(rows, refLabel) {
  if (!rows.length) return '';
  let html = `<table class="bph-table"><tr class="bph-dim"><td></td><td>你</td><td>${esc(refLabel)}</td><td>差距</td></tr>`;
  for (const r of rows) {
    const diff = r.fmt === 'pct' ? `${signed(r.diff * 100, 1)}%` : signed(r.diff, typeof r.fmt === 'number' ? r.fmt : 1);
    const cls = r.verdict === 'good' ? 'good' : r.verdict === 'bad' ? 'bad' : '';
    const mark = r.verdict === 'good' ? ' ✔' : r.verdict === 'bad' ? ' ✖' : '';
    html += `<tr><td class="bph-dim">${r.label}</td><td>${fmtMetric(r, r.mine)}</td><td>${fmtMetric(r, r.ref)}</td>`
      + `<td class="${cls}">${diff}${mark}</td></tr>`;
  }
  return `${html}</table>`;
}

function laneTable(rows) {
  const ok = rows.filter(([, d]) => d);
  if (!ok.length) return '<div class="bph-dim">没有带时间线的对局（或对线对手认不出来）。</div>';
  let html = '<table class="bph-table"><tr class="bph-dim"><td></td><td>经济差</td><td>补刀差</td><td>经验差</td><td>领先局</td><td>局数</td></tr>';
  for (const [label, d] of ok) {
    html += `<tr><td class="bph-dim">${label}</td><td class="${deltaClass(d.gold / 5000)}">${signed(d.gold)}</td>`
      + `<td class="${deltaClass(d.cs / 100)}">${signed(d.cs, 1)}</td><td>${signed(d.xp)}</td><td>${pct0(d.ahead)}</td><td>${d.n}</td></tr>`;
  }
  return `${html}</table>`;
}

// ───── 打野路线图 ─────

const MAP_UNITS = 14900;
const MAP_PX = 240;
const ROUTE_MINUTES = 8;
const OBJ_SHORT = { DRAGON: '龙', HORDE: '虫', RIFTHERALD: '先锋', BARON_NASHOR: '大龙', ATAKHAN: '阿塔坎' };
const MARK_LABEL = { kill: '击杀', assist: '助攻', death: '阵亡' };

/**
 * 小地图上的前 8 分钟路线（SVG 字符串）。games 里每局一条线；detail 为 true（单局）时标出分钟数、击杀 / 阵亡、拿到的资源。
 * mirror：红色方的对局沿反对角线翻转，统一成蓝色方视角：红色方基地翻到左下，上路还是上路、小龙坑还在下河道
 * （不能旋转 180°，那样上路会变成下路）。
 */
export function routeMap(games, { version = '', mirror = true, detail = false, cls = 'bph-s1', faint = [] } = {}) {
  const flip = (g, p) => (mirror && g.team === 200 ? [MAP_UNITS - p[1], MAP_UNITS - p[0]] : p);
  const px = (p) => [(p[0] / MAP_UNITS) * MAP_PX, MAP_PX - (p[1] / MAP_UNITS) * MAP_PX].map((v) => Number(v.toFixed(1)));
  let svg = `<svg class="bph-minimap" viewBox="0 0 ${MAP_PX} ${MAP_PX}" role="img">`;
  if (version) svg += `<image href="${DDRAGON}/cdn/${esc(version)}/img/map/map11.png" x="0" y="0" width="${MAP_PX}" height="${MAP_PX}" opacity="0.55"/>`;
  // 垫在下面的淡线（其他各局），不标点
  for (const g of faint) {
    const pts = (g.route?.path ?? []).map((p, m) => (p && m >= 1 && m <= ROUTE_MINUTES ? px(flip(g, p)) : null)).filter(Boolean);
    if (pts.length > 1) svg += `<path class="bph-line ${cls} bph-route-ghost" d="${pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join('')}"/>`;
  }
  for (const g of games) {
    const pts = (g.route?.path ?? []).map((p, m) => (p && m >= 1 && m <= ROUTE_MINUTES ? { m, at: px(flip(g, p)) } : null)).filter(Boolean);
    if (!pts.length) continue;
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p.at[0]},${p.at[1]}`).join('');
    svg += `<path class="bph-line ${cls} ${detail ? '' : 'bph-route-faint'}" d="${d}"/>`;
    if (!detail) {
      const end = pts[pts.length - 1].at;
      svg += `<circle class="bph-dot ${cls}" cx="${end[0]}" cy="${end[1]}" r="3"><title>${esc(gameTime(g.t))} ${g.win ? '胜' : '负'}：${pts[pts.length - 1].m} 分钟时在这里</title></circle>`;
      continue;
    }
    const objSeen = new Set();
    for (const o of g.route.objs ?? []) {
      // 虚空巢虫一波有好几只，每只一个事件：同一种资源只标一次
      if (!o.xy || objSeen.has(o.type)) continue;
      objSeen.add(o.type);
      const [x, y] = px(flip(g, o.xy));
      svg += `<rect class="bph-objmark" x="${x - 4}" y="${y - 4}" width="8" height="8" transform="rotate(45 ${x} ${y})"><title>${clock(o.t)} 我方拿下${OBJ_LABEL[o.type] ?? o.type}</title></rect>`
        + `<text class="bph-mint" x="${x}" y="${y - 7}">${OBJ_SHORT[o.type] ?? ''}</text>`;
    }
    for (const p of pts) {
      svg += `<circle class="bph-min ${cls}" cx="${p.at[0]}" cy="${p.at[1]}" r="6"><title>${p.m} 分钟</title></circle>`
        + `<text class="bph-mint" x="${p.at[0]}" y="${p.at[1] + 3}">${p.m}</text>`;
    }
    for (const e of g.route.early ?? []) {
      if (!e.xy) continue;
      const [x, y] = px(flip(g, e.xy));
      const title = `<title>${clock(e.t)} ${MARK_LABEL[e.type]}</title>`;
      if (e.type === 'death') svg += `<text class="bph-deathmark" x="${x}" y="${y + 4}">✖${title}</text>`;
      else svg += `<circle class="bph-killmark ${e.type === 'assist' ? 'bph-assist' : ''}" cx="${x}" cy="${y}" r="${e.type === 'assist' ? 3 : 5}">${title}</circle>`;
    }
  }
  return `${svg}</svg>`;
}

/**
 * 摘要里的打野路线。旧版摘要（v2.2 及以前同步的）没有 team / firstCamp / camps / path，
 * 用摘要里每分钟的位置和红蓝方补上，算法和 junglePathGame 一样。
 */
export function jungleOf(g) {
  const j = g?.jungle;
  if (!j) return null;
  const team = j.team ?? g.team;
  if (j.firstCamp !== undefined && j.path) return j.team ? j : { ...j, team };
  const path = j.path ?? (g.route?.path ?? []).slice(0, 9);
  const at = (m) => (path[m] ? { x: path[m][0], y: path[m][1] } : null);
  const camps = [];
  for (let m = 1; m <= 5; m++) {
    const k = campKey(campAt(at(m), team));
    if (k && camps[camps.length - 1] !== k) camps.push(k);
  }
  return { ...j, team, path, firstCamp: campKey(campAt(at(1), team) ?? campAt(at(2), team)), camps };
}

/** 一批对局 → { pairs: [{ g, j }], sides: { blue, red } }（按这名打野在哪一方分开统计）。 */
function jungleBySide(games) {
  const pairs = games.map((g) => ({ g, j: jungleOf(g) })).filter((x) => x.j);
  return { pairs, sides: summarizeJungleBySide(pairs.map((x) => x.j)) };
}

const routeOptions = (games, cur, first) => [`<option value="">${first}</option>`]
  .concat(games.map((g) => `<option value="${g.id}" ${g.id === cur ? 'selected' : ''}>${gameTime(g.t)} ${g.win ? '胜' : '负'} ${g.me ? `${g.me.k}/${g.me.d}/${g.me.a}` : ''}</option>`))
  .join('');

/**
 * 某一方的路线图：默认画最典型的一局（标分钟、击杀 / 阵亡、资源）+ 其他各局淡线；选了某一局就只画那一局。
 * 按真实地图方向画（不翻转）。
 */
function sideMap(idx, { pack, side, cur, act, cls, title, empty }) {
  const team = side === 'blue' ? 100 : 200;
  const onSide = pack ? pack.pairs.filter((x) => x.j.team === team) : [];
  const list = onSide.filter((x) => x.g.route?.path?.some(Boolean));
  if (!list.length) {
    const why = onSide.length ? '这几局没有位置数据（新版本同步后的对局才有，点「同步战绩」）' : empty;
    return `<div class="bph-map"><div class="bph-sub2">${title}</div><div class="bph-dim">${why}</div></div>`;
  }
  const one = list.find((x) => x.g.id === cur);
  const typical = pack.sides[side]?.typical;
  const main = one ?? list.find((x) => x.j.path === typical) ?? list[0];
  const faint = one ? [] : list.filter((x) => x !== main).map((x) => x.g);
  const select = `<select data-act="${act}" data-side="${side}">${routeOptions(list.map((x) => x.g), one?.g.id, `最典型的一局 + 其他 ${list.length - 1} 局`)}</select>`;
  return `<div class="bph-map"><div class="bph-sub2">${title} ${select}</div>
    ${routeMap([main.g], { version: idx.version, mirror: false, detail: true, cls, faint })}</div>`;
}

function jungleSideTable(mine, bench) {
  const row = (label, f) => `<tr><td class="bph-dim">${label}</td><td>${mine ? f(mine) : '—'}</td>${bench !== undefined ? `<td>${bench ? f(bench) : '—'}</td>` : ''}</tr>`;
  const starts = (j) => j.starts.map((x) => `${START_LABEL[x.start]} ${pct0(x.share)}`).join(' · ') || '—';
  const route = (j) => (j.route?.n >= 2 ? `${j.route.camps.map(campName).join(' → ')}（${j.route.n} 局）` : '—');
  const target = (j) => (j.target ? LANE_ZONES.map((z) => `${ZONE_LABEL[z]} ${pct0(j.target[z])}`).join(' · ') : '—');
  const objs = (j) => Object.entries(j.objs).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${OBJ_LABEL[k] ?? k} ${pct0(v / j.n)}`).join(' · ') || '—';
  return `<table class="bph-table"><tr class="bph-dim"><td></td><td>你（${mine?.n ?? 0} 局）</td>${bench !== undefined ? `<td>本服高分（${bench?.n ?? 0} 局）</td>` : ''}</tr>
    ${row('起手', starts)}
    ${row('常见路线', route)}
    ${row('1~2 分钟入侵', (j) => pct0(j.invade))}
    ${row('前 8 分钟抓到人', (j) => pct0(j.gankGames))}
    ${row('第一次抓到人', (j) => (j.firstGankAvg != null ? clock(j.firstGankAvg) : '—'))}
    ${row('前期常去', target)}
    ${row('第一个资源', objs)}
    ${row('前 8 分钟被杀', (j) => pct0(j.earlyDeath))}
  </table>`;
}

/** 自我分析的打野路线：蓝色方、红色方分开，各有一张对比表和一对路线图（你 / 本服高分）。 */
function renderJungleSelf(s, idx, mine, bench) {
  const me = jungleBySide(mine);
  const hi = bench ? jungleBySide(bench) : null;
  if (!me.pairs.length && !hi?.pairs.length) return '<div class="bph-dim">最近没有可分析的打野对局。</div>';
  let html = '';
  for (const side of ['blue', 'red']) {
    const a = me.sides[side];
    const b = hi?.sides[side] ?? null;
    if (!a && !b) continue;
    html += `<div class="bph-side-head"><i class="bph-key ${side === 'blue' ? 'bph-s1' : 'bph-s2'}"></i><b>${SIDE_LABEL[side]}</b></div>
      ${jungleSideTable(a, hi ? b : undefined)}
      <div class="bph-maps">
        ${sideMap(idx, { pack: me, side, cur: s.routeMine?.[side], act: 'route-mine', cls: 'bph-s1', title: '你', empty: `没有在${SIDE_LABEL[side]}的对局` })}
        ${hi ? sideMap(idx, { pack: hi, side, cur: s.routeBench?.[side], act: 'route-bench', cls: 'bph-s2', title: '本服高分', empty: `没有在${SIDE_LABEL[side]}的对局` }) : ''}
      </div>`;
  }
  return `${html}<div class="bph-foot">打野在红色方和蓝色方的开野路线一般不一样，所以分开比。起手 = 1 分钟时站在哪个野怪旁边（野怪 1:30 刷新）；
    红开 = 红buff / 锋喙鸟 / 石甲虫这一侧，蓝开 = 蓝buff / 魔沼蛙 / 暗影狼这一侧。路线图按真实地图方向画，粗线是最典型的一局（标了分钟数），淡线是其他各局；
    ○ 击杀 · ● 助攻 · ✖ 阵亡 · ◆ 我方拿下的资源。</div>`;
}

function renderDeaths(d) {
  if (!d) return '<div class="bph-dim">没有带时间线的对局。</div>';
  const zones = Object.entries(d.zones).sort((a, b) => b[1] - a[1]);
  const total = zones.reduce((s, [, c]) => s + c, 0);
  const buckets = d.buckets.filter((b) => b.games > 0)
    .map((b) => `${b.from}~${b.to === Infinity ? '' : b.to} 分钟 <b>${b.perGame.toFixed(1)}</b>`).join(' · ');
  return `<div class="bph-row">场均死亡 <b>${d.total.toFixed(1)}</b>（其中前 14 分钟 ${d.early.toFixed(1)}）· 被单杀占 ${pct0(d.solo)}</div>
    <div class="bph-row bph-dim">各时间段场均：${buckets}</div>
    <div class="bph-row bph-dim">死在哪：${zones.map(([z, c]) => `${ZONE_NAME[z] ?? z} ${pct0(c / total)}`).join(' · ') || '—'}</div>`;
}

function renderRecs(idx, s, defaultPos) {
  const r = s.recs;
  const head = `<div class="bph-row">位置 <select data-act="self-rec-pos">${posOptions(r?.pos || defaultPos, '选位置')}</select>
    <button data-act="self-rec-run">${r?.result ? '重新分析' : '开始分析'}</button>
    <span class="bph-dim">按你最近每局遇到的对线和队友阵容，算谁最容易赢</span></div>`;
  if (!r) return head;
  if (r.status === 'loading') return `${head}<div class="bph-dim">分析中… ${r.progress ? `${r.progress[0]}/${r.progress[1]}` : ''}（首次约 20~40 秒）</div>`;
  if (r.status === 'error') return `${head}<div class="bph-warn">分析失败：${esc(r.error)}</div>`;
  const res = r.result;
  if (!res?.list?.length) return `${head}<div class="bph-dim">样本里没有这个位置的对局环境。</div>`;
  let html = `${head}<div class="bph-sub2">${res.envN} 局对局环境；常遇到的对线：${res.opponents.slice(0, 5).map((o) => `${icon(idx, o.id, 16)}${esc(cname(idx, o.id))}×${o.n}`).join(' ')}</div><ol class="bph-list">`;
  for (const x of res.list.slice(0, 12)) {
    const mine = x.mine.n ? `你 ${x.mine.n} 局 ${pct0(x.mine.w / x.mine.n)}` : '<span class="bph-dim">你没玩过</span>';
    const vs = x.vs.map((v) => `${icon(idx, v.id, 16)}<span class="${wrClass(v.wr)}">${pct0(v.wr)}</span>`).join(' ');
    html += `<li>${icon(idx, x.id)} <span class="bph-name">${esc(cname(idx, x.id))}</span>
      <span class="bph-wr ${wrClass(x.score)}">${pct(x.score)}</span>${x.inPool ? '<span class="bph-tag bph-tag-pool">池</span>' : ''}
      ${x.envLift >= 0.01 ? '<span class="bph-tag" title="在你常遇到的局面里比它平时更强">适合你的环境</span>' : ''}
      <div class="bph-sub2">环境期望 ${pct(x.expected)}（平时 ${pct(x.baseWr)}，${signedPct(x.envLift)}）· ${mine} · 打常见对线 ${vs}</div></li>`;
  }
  html += '</ol>';
  // 自己常玩的英雄排第几（可能不在前 12）
  const played = res.list.map((x, i) => ({ ...x, rank: i + 1 })).filter((x) => x.mine.n >= 3);
  if (played.length) {
    html += `<div class="bph-row">你常玩的：${played.map((x) => `${icon(idx, x.id, 16)}${esc(cname(idx, x.id))} 第 ${x.rank} 名
      <span class="${wrClass(x.score)}">${pct(x.score)}</span>`).join(' · ')}</div>`;
  }
  html += '<div class="bph-foot">推荐分 = 你用它的战绩 与 环境期望胜率 加权（你玩得越多越看你自己的战绩）。环境期望 = 在你最近每一局的对线和队友阵容下，OP.GG 对位 + 配合数据算出的胜率平均。</div>';
  return html;
}

/** 一次死亡：时间、阶段、地点、怎么死的、被谁杀、当时和对线对手的经济差、回放按钮。 */
function deathRow(idx, g, d) {
  const who = d.killers.length ? ` ${d.killers.map((id) => icon(idx, id, 16)).join('')}` : '';
  const gd = d.gd != null ? ` · <span class="bph-dim">当时经济差</span> <span class="${deltaClass(d.gd / 5000)}">${signed(d.gd)}</span>` : '';
  const kindCls = ['gank', 'solo-opp', 'solo'].includes(d.kind) ? 'bph-warn' : 'bph-dim';
  return `<li><b>${clock(d.t)}</b> <span class="bph-dim">${PHASE_LABEL[d.phase]} · ${ZONE_NAME[d.zone] ?? '未知位置'}</span>
    <span class="${kindCls}">${DEATH_KIND[d.kind]}</span>${who}${gd}
    <button data-act="replay" data-game="${g.id}" data-t="${Math.round(d.t / 1000)}" data-secs="${g.secs}" title="打开这局的回放，跳到死前 15 秒">▶ 回放</button></li>`;
}

/** 单局的死亡清单。 */
function renderGameDeaths(s, idx, g) {
  if (!g.curve) return '<div class="bph-dim">这局没有时间线，看不到死亡细节。</div>';
  if (!g.deaths.length) return '<div class="bph-row good">这局一次没死 ✔</div>';
  return `<div class="bph-h2">这局的死亡（${g.deaths.length} 次）</div>
    <ol class="bph-list">${g.deaths.map((d) => deathRow(idx, g, classifyDeath(g, d))).join('')}</ol>`;
}

function renderDeathReview(s, idx, games) {
  const r = deathReview(games, 10);
  if (!r.n) return '<div class="bph-dim">没有带时间线的对局。</div>';
  const kinds = Object.entries(r.byKind).sort((a, b) => b[1] - a[1]).map(([k, c]) => `${DEATH_KIND[k]} ${c}`).join(' · ');
  let html = `<div class="bph-row">最近 ${r.n} 局死了 ${r.total} 次：${kinds || '—'}</div>`;
  if (r.top) {
    html += `<div class="bph-row bph-warn">最常见的死法：${PHASE_LABEL[r.top.phase]}在${ZONE_NAME[r.top.zone] ?? '某处'}${DEATH_KIND[r.top.kind]}（${r.top.count} 次），先看这几次的回放。</div>`;
  }
  r.games.forEach(({ g, deaths }, i) => {
    if (!deaths.length) return;
    html += `<details ${i === 0 ? 'open' : ''}><summary>${gameTime(g.t)} ${icon(idx, g.champ, 16)}${esc(cname(idx, g.champ))}
      <span class="${g.win ? 'good' : 'bad'}">${g.win ? '胜' : '负'}</span> <span class="bph-dim">死 ${deaths.length} 次</span></summary>
      <ol class="bph-list">${deaths.map((d) => deathRow(idx, g, d)).join('')}</ol></details>`;
  });
  return `${html}<div class="bph-foot">点「▶ 回放」会用客户端打开这局的回放（没下载的先下载），并自动跳到死前 15 秒。
    只有当前游戏版本打的对局有回放。</div>`;
}

/** 页面顶部的回放状态：第一次要不要打开回放控制接口的询问、下载 / 打开进度、是否已经跳到指定时间。 */
function renderReplayBar(s) {
  const p = s.replayPrompt;
  if (p) {
    return `<div class="bph-card bph-col"><div>想自动跳到 <b>${clock(p.t * 1000)}</b> 前 15 秒，需要打开游戏的回放控制接口
      （Riot 官方提供的功能，在游戏配置 game.cfg 里加一行 EnableReplayApi=1，会先备份原文件，不影响正常游戏）。</div>
      <div><button data-act="replay-go" data-seek="1">打开接口并回放</button> <button data-act="replay-go" data-seek="0">只打开回放，我自己拖</button>
      <button data-act="replay-cancel">取消</button></div></div>`;
  }
  const req = s.replayReq;
  const job = s.jobs?.replay;
  if (!req || !job || job.gameId !== req.gameId) return '';
  const at = clock(Math.max(0, req.t - 15) * 1000);
  let text;
  if (job.status === 'queued') text = '<span class="bph-dim">回放：等客户端接手…（英雄联盟客户端要开着）</span>';
  else if (job.status === 'running') text = `<span class="bph-dim">回放：${esc(job.step)}${job.progress != null ? ` ${Math.round(job.progress)}%` : ''}…</span>`;
  else if (job.status === 'error') text = `<span class="bph-warn">回放失败：${esc(job.error)}</span>`;
  else if (!req.seek) text = `回放已打开，在回放里把进度拖到 <b>${at}</b>`;
  else {
    const seek = s.replaySeek;
    if (seek?.status === 'done') text = `<span class="good">回放已跳到 ${at}（死前 15 秒）</span>`;
    else if (seek?.status === 'waiting') text = `<span class="bph-dim">回放打开中，加载好后会自动跳到 ${at}…</span>`;
    else text = `<span class="bph-warn">没能自动跳转（回放接口可能要下次启动游戏才生效），请在回放里拖到 <b>${at}</b></span>`;
  }
  return `<div class="bph-row bph-card">${text} <button data-act="replay-dismiss" title="关掉这条提示">×</button></div>`;
}

const goalFmt = (goal) => {
  const m = GOAL_METRICS[goal.metric];
  if (goal.metric.startsWith('gd')) return (v) => signed(v);
  return (v) => fmtMetric(m, v);
};

/** 单局报告里的目标完成情况。 */
function renderGoalCheck(s, g) {
  const goals = (s.goals ?? []).filter((x) => !x.pos || x.pos === g.pos);
  const rows = goals.map((goal) => {
    const v = GOAL_METRICS[goal.metric]?.get(g);
    const met = goalMet(goal, v);
    if (met == null) return '';
    return `<span class="bph-chip ${met ? 'good' : 'bad'}">${met ? '✔' : '✖'} ${esc(goalText(goal))}：${goalFmt(goal)(v)}</span>`;
  }).filter(Boolean);
  return rows.length ? `<div class="bph-row">目标：${rows.join('')}</div>` : '';
}

const GOAL_POS_ANY = '任何位置';

function renderGoals(s, idx) {
  const games = (s.history?.games ?? []).slice(0, HISTORY_GAMES);
  const goals = s.goals ?? [];
  let html = goals.length ? '' : '<div class="bph-dim">还没有目标。定 1~2 个具体的小目标、每局看有没有做到，比一次想改很多东西有效。</div>';
  goals.forEach((goal, i) => {
    const p = goalProgress(games, goal);
    const fmt = goalFmt(goal);
    html += `<div class="bph-h2">${esc(goalText(goal))} <button data-act="goal-rm" data-i="${i}" title="删除这个目标">×</button></div>`;
    if (!p?.points.length) {
      html += '<div class="bph-dim">还没有能算这个指标的对局。</div>';
      return;
    }
    const rate = (h) => (h.n ? h.met / h.n : null);
    let trend = '';
    if (p.prev.n >= 5) {
      const d = rate(p.recent) - rate(p.prev);
      if (d >= 0.1) trend = `<span class="good">↑ 比之前 ${p.prev.n} 局（${p.prev.met} 局达标）进步了</span>`;
      else if (d <= -0.1) trend = `<span class="bad">↓ 比之前 ${p.prev.n} 局（${p.prev.met} 局达标）退步了</span>`;
      else trend = `<span class="bph-dim">和之前 ${p.prev.n} 局（${p.prev.met} 局达标）差不多</span>`;
    }
    let streak = 0;
    for (let j = p.points.length - 1; j >= 0 && p.points[j].met; j--) streak++;
    html += `<div class="bph-row">最近 ${p.recent.n} 局达标 <b>${p.recent.met}</b> 局 ${trend}
      ${streak >= 3 ? `<span class="bph-tag">连续 ${streak} 局达标</span>` : ''}</div>`;
    html += lineChart({
      series: [{ label: '近 5 局平均', points: p.avg }],
      dots: p.points,
      ref: { y: goal.target, label: `目标 ${fmt(goal.target)}` },
      fmt,
      signed: goal.metric.startsWith('gd'),
      integer: GOAL_METRICS[goal.metric].fmt === 0,
      xTick: (x) => (x === 1 || x % 5 === 0 ? `第${x}局` : null),
      xTip: (x) => {
        const pt = p.points[x - 1];
        return pt ? `第 ${x} 局 · ${gameTime(pt.t)} ${cname(idx, pt.champ)}` : `第 ${x} 局`;
      },
    });
  });
  const sug = suggestGoals(games, goals, s.pos ?? '');
  if (sug.length) {
    html += `<div class="bph-row">推荐目标：${sug.map((x) => `<button data-act="goal-add" data-metric="${x.metric}" data-target="${x.target}"
      data-pos="${x.pos}" title="${esc(x.why)}">＋ ${esc(goalText(x))}</button>`).join(' ')}</div>`;
  }
  const metricOpts = Object.entries(GOAL_METRICS).map(([k, m]) => `<option value="${k}">${m.label}（${m.higher ? '≥' : '≤'}）</option>`).join('');
  html += `<div class="bph-row">自定义：<select id="bph-goal-metric">${metricOpts}</select>
    <input id="bph-goal-target" type="number" step="any" placeholder="目标值" style="width:70px">
    <select id="bph-goal-pos">${posOptions('', GOAL_POS_ANY)}</select>
    <button data-act="goal-new">添加目标</button> <span id="bph-goal-msg" class="bph-warn"></span></div>
    <div class="bph-foot">图里每个点是一局（绿 ✔ 达标、红 ✖ 没达标），线是近 5 局平均，横线是目标。参团率填百分数，如 55。</div>`;
  return html;
}

const gameTime = (t) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** 单局报告选中的对局：s.reportId，没有或不在了就用最新一局。 */
export function reportGame(s) {
  const games = s?.history?.games ?? [];
  return games.find((g) => g.id === s?.reportId) ?? games[0] ?? null;
}

function renderGameReport(s, idx) {
  const games = (s.history?.games ?? []).slice(0, HISTORY_GAMES);
  const g = reportGame(s);
  if (!g) return '';
  const krData = s.kr?.[g.champ];
  const kr = krAggregate(krData?.status === 'done' ? krData.data : null, g.pos);
  const r = gameReport(g, games, kr);
  const opts = games.slice(0, 30).map((x) => `<option value="${x.id}" ${x.id === g.id ? 'selected' : ''}>`
    + `${gameTime(x.t)} ${esc(cname(idx, x.champ))} ${x.win ? '胜' : '负'} ${x.me.k}/${x.me.d}/${x.me.a}</option>`).join('');
  const kda = (x) => (x.k != null ? ` ${x.k}/${x.d}/${x.a}` : '');
  let html = `<div class="bph-row"><select data-act="self-report">${opts}</select></div>
    <div class="bph-card">${icon(idx, g.champ, 32)}<div><b>${esc(cname(idx, g.champ))}</b>
      <span class="bph-wr ${g.win ? 'good' : 'bad'}">${g.win ? '胜利' : '失败'}</span>
      <span class="bph-dim">${POS_LABEL[g.pos] ?? ''} · ${QUEUE_LABEL[g.queue] ?? ''} · ${Math.round(g.secs / 60)} 分钟</span>
      <div class="bph-sub2">${g.me.k}/${g.me.d}/${g.me.a} · 补刀 ${g.me.cs} · 经济 ${g.me.gold}
      ${g.opp ? ` · 对线 ${icon(idx, g.opp.champ, 16)}${esc(cname(idx, g.opp.champ))}${kda(g.opp)}` : ''}</div></div></div>`;
  html += r.highlights.length
    ? renderInsights(r.highlights.map((x) => ({ ...x, title: { bad: '差', warn: '注意', good: '好' }[x.level] })))
    : '<div class="bph-dim">这局各项和你平时差不多。</div>';
  html += renderGoalCheck(s, g);
  const baseLabel = r.base.by === 'champ' ? `平时（这个英雄 ${r.base.n} 局）` : `平时（${POS_LABEL[g.pos] ?? ''} ${r.base.n} 局）`;
  const krBy = Object.fromEntries(r.krRows.map((x) => [x.key, x]));
  html += `<table class="bph-table"><tr class="bph-dim"><td></td><td>本局</td><td>${baseLabel}</td><td>韩服绝活</td></tr>`;
  for (const x of r.rows) {
    const cls = x.verdict === 'good' ? 'good' : x.verdict === 'bad' ? 'bad' : '';
    html += `<tr><td class="bph-dim">${x.label}</td><td class="${cls}">${fmtMetric(x, x.mine)}</td><td>${fmtMetric(x, x.ref)}</td>
      <td>${krBy[x.key] ? fmtMetric(x, krBy[x.key].ref) : '—'}</td></tr>`;
  }
  html += '</table>';
  if (r.lane.some(([, one]) => one)) {
    html += '<table class="bph-table"><tr class="bph-dim"><td>和对线对手比</td><td>本局经济差</td><td>平时</td><td>本局补刀差</td><td>平时</td></tr>';
    for (const [m, one, base] of r.lane) {
      if (!one) continue;
      html += `<tr><td class="bph-dim">${m} 分钟</td><td class="${deltaClass(one.gold / 5000)}">${signed(one.gold)}</td><td>${signed(base?.gold)}</td>`
        + `<td class="${deltaClass(one.cs / 100)}">${signed(one.cs)}</td><td>${signed(base?.cs, 1)}</td></tr>`;
    }
    html += '</table>';
  }
  html += renderGameDeaths(s, idx, g);
  return html;
}

/**
 * 自我分析页当前选中的对局范围：筛选后的对局、选中的英雄（默认玩得最多的）和它的主位置。
 * 窗口据此去取韩服数据 / 本服高分数据，渲染时也用它，保证两边一致。
 */
export function selfSelection(s) {
  const games = s?.history?.games ?? [];
  const pos = s?.pos ?? '';
  const ranked = !!s?.ranked;
  const list = filterGames(games, { pos, ranked }).slice(0, HISTORY_GAMES);
  const champs = groupStats(list, 'champ');
  const champ = champs.some((c) => c.key === s?.champ) ? s.champ : champs[0]?.key ?? 0;
  const champGames = list.filter((g) => g.champ === champ);
  const champPos = pos || groupStats(champGames, 'pos')[0]?.key || '';
  return { games, pos, ranked, list, champs, champ, champPos, cg: champPos ? champGames.filter((g) => g.pos === champPos) : champGames };
}

/** 可折叠的一节，折叠状态存在 s.closed[id]（重绘后保持）。 */
const section = (s, id, title, body) => `<details data-sec="${id}" ${s?.closed?.[id] ? '' : 'open'}><summary class="bph-h">${title}</summary>${body}</details>`;

export function renderSelf(s, idx) {
  const sel = selfSelection(s);
  const { games, pos, ranked, list, champs, champ, champPos, cg } = sel;
  const job = s?.jobs?.history;
  const who = s?.history?.name || s?.me?.name || '';
  const syncing = job?.status === 'running' || job?.status === 'queued';
  let html = renderReplayBar(s ?? {});
  html += `<div class="bph-row">${who ? `<b>${esc(who)}</b> · ` : ''}已分析 ${games.length} 局
    <button data-act="self-sync" ${syncing ? 'disabled' : ''}>同步战绩</button>
    ${jobLine(job, '同步战绩')}${job?.status === 'done' && job.added ? `<span class="bph-dim">新增 ${job.added} 局</span>` : ''}</div>`;
  if (!games.length) {
    return `${html}<div class="bph-empty">还没有战绩数据。打开英雄联盟客户端后会自动同步最近 ${HISTORY_GAMES} 局（也可以点上面的「同步战绩」），
      之后每打完一局也会自动加进来。第一次大约需要 30 秒~1 分钟。</div>`;
  }
  html += `<div class="bph-row">筛选 <select data-act="self-pos">${posOptions(pos)}</select>
    <label><input type="checkbox" data-act="self-ranked" ${ranked ? 'checked' : ''}> 只看排位</label>
    <span class="bph-dim">（${list.length} 局）</span></div>`;
  if (!list.length) return `${html}<div class="bph-empty">这个筛选下没有对局。</div>`;

  const all = aggregate(list);
  const lane10 = laneDiff(list, 10);
  const lane15 = laneDiff(list, 15);
  html += `<div class="bph-kpis">
    <div><span>胜率</span><b class="${wrClass(all.wr)}">${pct0(all.wr)}</b><i>${all.wins} 胜 ${all.n - all.wins} 负</i></div>
    <div><span>KDA</span><b>${all.kda.toFixed(2)}</b><i>${num(all.k)} / ${num(all.d)} / ${num(all.a)}</i></div>
    <div><span>分均补刀</span><b>${num(all.csm)}</b><i>分均经济 ${Math.round(all.gpm)}</i></div>
    <div><span>15 分钟经济差</span><b class="${lane15 ? deltaClass(lane15.gold / 5000) : ''}">${lane15 ? signed(lane15.gold) : '—'}</b><i>对比对线对手</i></div>
  </div>`;

  html += section(s, 'report', '单局报告', renderGameReport(s, idx));
  html += section(s, 'goals', '目标追踪', renderGoals(s, idx));

  const krData = s.kr?.[champ];
  const kr = krAggregate(krData?.status === 'done' ? krData.data : null, champPos);
  const mine = aggregate(cg);
  const bench = s.bench?.[`${champ}_${champPos}`] ?? null;
  const benchGames = bench?.games ?? [];
  const myJungle = summarizeJungle(cg.map((g) => g.jungle).filter(Boolean));
  const benchJungle = summarizeJungle(benchGames.map((g) => g.jungle).filter(Boolean));
  const insights = selfInsights({
    mine, kr, lane10, lane15, deaths: deathProfile(list), split: winLossSplit(list),
    streak: streakStats(filterGames(games, { ranked })),
    champs: champs.map((c) => ({ ...c, name: cname(idx, c.key) })),
    jungle: myJungle, benchJungle, champName: champ ? `${cname(idx, champ)}：` : '', review: deathReview(list, 10),
  });
  html += section(s, 'insights', '需要提升的点', `${renderInsights(insights)}
    <div class="bph-foot">和韩服绝活 / 本服高分的对比按下面选中的英雄算，其余按筛选出的全部对局算。</div>`);
  html += section(s, 'deaths', '死亡复盘', renderDeathReview(s, idx, list));

  html += section(s, 'champ', '英雄深度对比', renderChampDeep(s, idx, sel, { krData, kr, mine, bench, benchGames, myJungle, benchJungle }));
  const mainPos = pos || groupStats(list, 'pos')[0]?.key || '';
  html += section(s, 'recs', '推荐练的英雄', renderRecs(idx, s, mainPos));

  const row = (label, x) => `<tr><td>${label}</td><td>${x.n}</td><td class="${wrClass(x.wr)}">${pct0(x.wr)}</td>`
    + `<td>${x.kda.toFixed(2)}</td><td>${num(x.csm)}</td><td>${signed(x.gd15)}</td></tr>`;
  const headRow = (first) => `<tr class="bph-dim"><td>${first}</td><td>局</td><td>胜率</td><td>KDA</td><td>分均补刀</td><td>15分经济差</td></tr>`;
  html += section(s, 'tables', '按英雄 / 位置', `<table class="bph-table">${headRow('英雄')}
    ${champs.slice(0, 15).map((c) => row(`${icon(idx, c.key, 18)}${esc(cname(idx, c.key))}`, c)).join('')}</table>
    <table class="bph-table">${headRow('位置')}
    ${groupStats(filterGames(games, { ranked }).slice(0, HISTORY_GAMES), 'pos').map((p) => row(POS_LABEL[p.key] ?? '未知', p)).join('')}</table>`);

  const mu = matchupRecord(list, mainPos).filter((r) => r.n >= 2);
  html += section(s, 'matchups', `对位记录（${POS_LABEL[mainPos] ?? ''}，遇到 2 次以上的）`, mu.length
    ? `<table class="bph-table"><tr class="bph-dim"><td>对手</td><td>局</td><td>你的胜率</td><td>10 分钟经济差</td></tr>${mu.slice(0, 12).map((r) => `<tr>
      <td>${icon(idx, r.id, 18)}${esc(cname(idx, r.id))}</td><td>${r.n}</td><td class="${wrClass(r.wr)}">${pct0(r.wr)}</td><td>${signed(r.gd10)}</td></tr>`).join('')}</table>`
    : '<div class="bph-dim">还没有遇到过 2 次以上的对手。</div>');

  const st = streakStats(filterGames(games, { ranked }));
  const split = winLossSplit(list);
  const streakLine = st.afterWin.n + st.afterLoss.n
    ? `赢了之后接着打：胜率 ${pct0(st.afterWin.wr)}（${st.afterWin.n} 局）· 输了之后：${pct0(st.afterLoss.wr)}（${st.afterLoss.n} 局）·
      连输两局后：${pct0(st.afterLoss2.wr)}（${st.afterLoss2.n} 局）`
    : '<span class="bph-dim">最近没有连着打的对局（和上一局隔了 2 小时以上的不算"接着打"）</span>';
  html += section(s, 'mood', '状态与心态', `<div class="bph-row">${streakLine}</div>
    ${split.win && split.loss ? `<table class="bph-table"><tr class="bph-dim"><td></td><td>赢的局（${split.win.n}）</td><td>输的局（${split.loss.n}）</td></tr>
      <tr><td class="bph-dim">前 14 分钟死亡</td><td>${num(split.win.early)}</td><td>${num(split.loss.early)}</td></tr>
      <tr><td class="bph-dim">10 分钟补刀</td><td>${num(split.win.cs10)}</td><td>${num(split.loss.cs10)}</td></tr>
      <tr><td class="bph-dim">15 分钟经济差</td><td>${signed(split.win.gd15)}</td><td>${signed(split.loss.gd15)}</td></tr>
      <tr><td class="bph-dim">场均死亡</td><td>${num(split.win.d)}</td><td>${num(split.loss.d)}</td></tr></table>` : ''}`);
  html += `<div class="bph-foot">战绩来自客户端（最近 ${HISTORY_GAMES} 局召唤师峡谷，不含人机 / 极速 / 自定义）；韩服数据来自 OP.GG 官方接口；
    对线对手 = 对面同位置的玩家（分路按客户端记录 + 英雄推断）。局数少时差距仅供参考。</div>`;
  return html;
}

function renderChampDeep(s, idx, sel, { krData, kr, mine, bench, benchGames, myJungle, benchJungle }) {
  const { champs, champ, champPos, cg } = sel;
  const champOpts = champs.map((c) => `<option value="${c.key}" ${c.key === champ ? 'selected' : ''}>${esc(cname(idx, c.key))}（${c.n} 局）</option>`).join('');
  let html = `<div class="bph-row">${icon(idx, champ, 24)}<select data-act="self-champ">${champOpts}</select>
    <span class="bph-dim">${champPos ? POS_LABEL[champPos] : ''} ${cg.length} 局 · 胜率 ${pct0(mine?.wr)}</span></div>`;

  html += '<div class="bph-h2">对比韩服绝活</div>';
  if (!krData || krData.status === 'loading') {
    html += '<div class="bph-dim">正在取 OP.GG 韩服本英雄排行榜前几名的对局…（首次约 20 秒）</div>';
  } else if (krData.status === 'error') {
    html += `<div class="bph-warn">取不到韩服数据：${esc(krData.error)} <button data-act="self-kr-retry">重试</button></div>`;
  } else if (!kr) {
    html += '<div class="bph-dim">OP.GG 上没有这个英雄的韩服排行榜数据。</div>';
  } else {
    const top = (krData.data.players ?? []).slice(0, 3)
      .map((p) => `${esc(p.name)}#${esc(p.tag)}（${esc(p.tier)} ${p.play} 局 ${pct0(p.win / p.play)}）`).join('、');
    const src = kr.src === 'games'
      ? `韩服排行榜前 ${kr.players} 名最近的 ${kr.n} 局${kr.samePos ? POS_LABEL[champPos] ?? '' : '（各位置混合）'}排位`
      : `韩服排行榜前 ${kr.players} 名本赛季汇总（${kr.n} 局）`;
    html += `<div class="bph-sub2">${src}；代表玩家：${top}</div>${renderCompareTable(compareMetrics(mine, kr), '韩服绝活')}`;
    const krGames = (krData.data.games ?? []).filter((g) => !champPos || OPGG_POS[g.pos] === champPos);
    if (s.items) {
      html += `<div class="bph-row">你的常用装备：${itemIcons(idx, s.items, itemFreq(cg, s.items))}</div>
        <div class="bph-row">韩服绝活装备：${itemIcons(idx, s.items, itemFreq(krGames, s.items))}</div>`;
    }
    if (s.keystones) {
      html += `<div class="bph-row">基石符文 你：${keystoneChips(s.keystones, keystoneFreq(cg))}
        · 韩服：${keystoneChips(s.keystones, keystoneFreq(krGames))}</div>`;
    }
    if (champPos === 'jungle' && kr.dragons != null && cg.length) {
      const avg = (f) => cg.reduce((x, g) => x + f(g), 0) / cg.length;
      html += `<div class="bph-row bph-dim">场均团队资源 你：小龙 ${num(avg((g) => g.me.dragons))} · 先锋 ${num(avg((g) => g.me.heralds))} · 虚空巢虫 ${num(avg((g) => g.me.grubs))}
        ｜ 韩服：小龙 ${num(kr.dragons)} · 先锋 ${num(kr.heralds)} · 虚空巢虫 ${num(kr.grubs)}</div>`;
    }
  }

  html += `<div class="bph-h2">对线期（和对线对手比）</div>${laneTable([['5 分钟', laneDiff(cg, 5)], ['10 分钟', laneDiff(cg, 10)], ['15 分钟', laneDiff(cg, 15)]])}`;
  const gd = avgCurve(cg, 'g', 'diff');
  if (gd.length > 3) {
    html += `<div class="bph-sub2">经济差曲线（你 − 对线对手，每分钟平均）</div>${lineChart({ series: [{ label: '经济差', points: gd }], signed: true })}
      <div class="bph-sub2">补刀差曲线</div>${lineChart({ series: [{ label: '补刀差', points: avgCurve(cg, 'cs', 'diff') }], signed: true })}`;
  }

  const benchJob = s.jobs?.bench;
  const mineJob = benchJob?.champ === champ && benchJob?.pos === champPos;
  const benchRunning = benchJob && ['queued', 'running'].includes(benchJob.status);
  html += `<div class="bph-h2">对比本服高分玩家（王者 / 宗师 / 大师）</div>
    <div class="bph-row"><button data-act="self-bench" ${benchRunning || !champPos ? 'disabled' : ''}>${bench ? '重新查找' : '查找'}本服高分的${esc(cname(idx, champ))}${champPos ? POS_LABEL[champPos] : ''}对局</button>
    ${mineJob ? jobLine(benchJob, '查找') : ''}</div>
    <div class="bph-sub2">韩服没有公开的每分钟数据，所以经济 / 补刀曲线和打野路线用本服高分玩家的对局对比（通过客户端查战绩，首次 1~3 分钟）。</div>`;
  if (bench && !benchGames.length) {
    html += `<div class="bph-dim">翻了 ${bench.players} 个高分玩家最近的单排，没找到这个英雄这个位置的对局。</div>`;
  } else if (bench) {
    html += `<div class="bph-sub2">${benchGames.length} 局本服高分对局（${esc(new Date(bench.at).toLocaleDateString())} 查找）</div>
      ${renderCompareTable(compareMetrics(mine, aggregate(benchGames)), '本服高分')}
      ${laneTable([['你 10 分钟', laneDiff(cg, 10)], ['高分 10 分钟', laneDiff(benchGames, 10)], ['你 15 分钟', laneDiff(cg, 15)], ['高分 15 分钟', laneDiff(benchGames, 15)]])}
      <div class="bph-sub2">经济曲线（每分钟平均总经济）</div>
      ${lineChart({ series: [{ label: '你', points: avgCurve(cg, 'g') }, { label: '本服高分', points: avgCurve(benchGames, 'g') }] })}
      <div class="bph-sub2">补刀曲线</div>
      ${lineChart({ series: [{ label: '你', points: avgCurve(cg, 'cs') }, { label: '本服高分', points: avgCurve(benchGames, 'cs') }] })}`;
  }
  if (champPos === 'jungle') {
    html += `<div class="bph-h2">打野路线</div>${renderJungleSelf(s, idx, cg, bench ? benchGames : null)}`;
  }
  return `${html}<div class="bph-h2">死亡分析</div>${renderDeaths(deathProfile(cg))}`;
}

function renderPool(idx, pool, tier) {
  const tierOpts = Object.entries(TIERS)
    .map(([k, v]) => `<option value="${k}" ${k === tier ? 'selected' : ''}>${v}</option>`)
    .join('');
  let html = `<div class="bph-row">数据分段 <select data-act="tier">${tierOpts}</select></div>`;
  for (const pos of POSITIONS) {
    const chips = (pool[pos] ?? [])
      .map((id) => `<span class="bph-chip">${icon(idx, id, 18)}${esc(cname(idx, id))}<button data-act="rm" data-pos="${pos}" data-id="${id}" title="移除">×</button></span>`)
      .join('');
    html += `<div class="bph-pool"><div class="bph-h">${POS_LABEL[pos]}</div><div>${chips}</div>
      <input data-act="add" data-pos="${pos}" list="bph-champs" placeholder="输入英雄名后回车，如 大虫子 / 剑姬 / 亚索"></div>`;
  }
  const options = Object.values(idx.byId)
    .sort((x, y) => x.name.localeCompare(y.name, 'zh'))
    .map((c) => `<option value="${esc(c.name)}">${esc(c.title)}</option>`)
    .join('');
  html += `<datalist id="bph-champs">${options}</datalist><div id="bph-pool-msg" class="bph-warn"></div>`;
  return html;
}

export function renderBody(view) {
  const { tab, analysis, idx, pool, tier, posOverride, error, loading, scout } = view;
  if (!idx) return `<div class="bph-empty">${error ? `加载失败：${esc(error)}` : '正在加载英雄数据…'}</div>`;
  let html = '';
  if (error) html += `<div class="bph-warn">出错：${esc(error)}</div>`;
  if (loading && tab !== 'scout' && tab !== 'self') html += '<div class="bph-dim">正在更新…</div>';
  if (tab === 'self') html += renderSelf(view.self, idx);
  else if (tab === 'scout') html += renderScout(scout, idx);
  else if (tab === 'tips') html += renderTips(analysis, idx);
  else if (tab === 'pool') html += renderPool(idx, pool, tier);
  else html += renderRec(analysis, idx, posOverride);
  return html;
}

// ───────────────────────── 窗口样式 ─────────────────────────

/** 独立窗口（proxy/app.html）的样式；渲染函数输出的 HTML 都挂在 #bph-root 下。 */
export const CSS = `
#bph-root{display:flex;flex-direction:column;background:rgba(1,10,19,.96);color:#f0e6d2;font-size:12px}
#bph-root .bph-head{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#1e2328;user-select:none}
#bph-root .bph-head b{color:#c8aa6e;font-size:13px}
#bph-root button{background:#1e2328;color:#cdbe91;border:1px solid #785a28;cursor:pointer;font-size:12px;padding:1px 6px}
#bph-root .bph-tabs{display:flex}
#bph-root .bph-tabs button{flex:1;border-width:0 0 2px 0;border-color:transparent;padding:4px}
#bph-root .bph-tabs button.on{border-color:#c8aa6e;color:#f0e6d2}
#bph-root .bph-body{overflow-y:auto;padding:6px 8px}
#bph-root .bph-row{margin:4px 0;line-height:1.6}
#bph-root .bph-h{color:#c8aa6e;margin:8px 0 3px;font-weight:bold}
#bph-root .bph-dim{color:#a09b8c;font-weight:normal}
#bph-root .bph-warn{color:#e0a43a}
#bph-root .bph-empty{color:#a09b8c;padding:8px 0}
#bph-root .bph-ic{vertical-align:middle;border-radius:2px;margin-right:3px}
#bph-root .bph-wr{font-weight:bold}
#bph-root .good{color:#5bbd72}
#bph-root .bad{color:#e74c3c}
#bph-root .bph-card{display:flex;gap:6px;align-items:center;background:#1e2328;padding:4px 6px;margin:4px 0}
#bph-root .bph-list{margin:0;padding-left:18px}
#bph-root .bph-list li{margin:4px 0}
#bph-root .bph-sub2{color:#a09b8c;font-size:11px;margin-top:1px}
#bph-root .bph-name{display:inline-block;min-width:64px}
#bph-root .bph-tag{display:inline-block;font-size:10px;line-height:14px;padding:0 3px;margin-left:4px;border:1px solid #5bbd72;color:#5bbd72;border-radius:2px}
#bph-root .bph-tag-pool{border-color:#785a28;color:#c8aa6e}
#bph-root .bph-col{flex-direction:column;align-items:stretch;gap:1px}
#bph-root .bph-me{color:#e0a43a;font-weight:bold}
#bph-root .bph-table{width:100%;border-collapse:collapse}
#bph-root .bph-table td{padding:2px 3px;border-bottom:1px solid #1e2328}
#bph-root details{margin:4px 0;background:rgba(30,35,40,.6);padding:3px 6px}
#bph-root summary{cursor:pointer}
#bph-root ul{margin:3px 0;padding-left:16px}
#bph-root select,#bph-root input{background:#010a13;color:#f0e6d2;border:1px solid #463714;font-size:12px}
#bph-root .bph-pool input{width:100%;box-sizing:border-box;margin-top:3px}
#bph-root .bph-chip{display:inline-flex;align-items:center;gap:2px;background:#1e2328;margin:2px;padding:1px 3px}
#bph-root .bph-chip button{border:0;padding:0 3px}
#bph-root .bph-foot{color:#5b5a56;margin-top:8px;font-size:11px}
#bph-root .bph-h2{color:#cdbe91;margin:10px 0 3px;border-top:1px solid #1e2328;padding-top:6px}
#bph-root summary.bph-h{display:list-item}
#bph-root .bph-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;margin:6px 0}
#bph-root .bph-kpis div{background:#1e2328;padding:4px 6px;display:flex;flex-direction:column;gap:1px}
#bph-root .bph-kpis span{color:#a09b8c;font-size:11px}
#bph-root .bph-kpis b{font-size:16px}
#bph-root .bph-kpis i{font-style:normal;color:#a09b8c;font-size:10px}
#bph-root .bph-insights{list-style:none;padding-left:2px}
#bph-root .bph-insights li{margin:5px 0;line-height:1.5}
#bph-root .bph-insights .bph-bad b{color:#e74c3c}
#bph-root .bph-insights .bph-warn b{color:#e0a43a}
#bph-root .bph-insights .bph-good b{color:#5bbd72}
#bph-root .bph-insights .bph-warn{color:#f0e6d2}
#bph-root .bph-chart{width:100%;height:auto;display:block;margin:2px 0 6px}
#bph-root .bph-grid{stroke:#1e2328;stroke-width:1}
#bph-root .bph-zero{stroke:#5b5a56;stroke-width:1}
#bph-root .bph-axis{fill:#a09b8c;font-size:10px}
#bph-root .bph-end{fill:#f0e6d2;font-size:10px}
#bph-root .bph-line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
#bph-root path.bph-s1{stroke:#3987e5}
#bph-root path.bph-s2{stroke:#d95926}
#bph-root circle.bph-dot{stroke:#010a13;stroke-width:2}
#bph-root circle.bph-s1{fill:#3987e5}
#bph-root circle.bph-s2{fill:#d95926}
#bph-root .bph-hit{fill:transparent}
#bph-root .bph-cross,#bph-root .bph-tip,#bph-root .bph-tiptext{opacity:0;pointer-events:none}
#bph-root .bph-hx:hover .bph-cross,#bph-root .bph-hx:hover .bph-tip,#bph-root .bph-hx:hover .bph-tiptext{opacity:1}
#bph-root .bph-cross{stroke:#a09b8c;stroke-width:1}
#bph-root .bph-tip{fill:#1e2328;stroke:#463714}
#bph-root .bph-tiptext{fill:#f0e6d2;font-size:11px}
#bph-root .bph-legend{display:flex;gap:12px;font-size:11px;color:#a09b8c}
#bph-root .bph-legend i{display:inline-block;width:14px;height:2px;vertical-align:middle;margin-right:4px}
#bph-root .bph-legend i.bph-s1{background:#3987e5}
#bph-root .bph-legend i.bph-s2{background:#d95926}
#bph-root button:disabled{opacity:.5;cursor:default}
#bph-root .bph-ref{stroke:#c8aa6e;stroke-width:1;stroke-dasharray:4 3}
#bph-root circle.bph-pt{stroke:#010a13;stroke-width:1.5}
#bph-root circle.bph-met{fill:#5bbd72}
#bph-root circle.bph-miss{fill:#e74c3c}
#bph-root .bph-chip.good{color:#5bbd72}
#bph-root .bph-maps{display:flex;gap:8px;flex-wrap:wrap;margin:4px 0}
#bph-root .bph-map{flex:1;min-width:200px}
#bph-root .bph-minimap{width:100%;max-width:260px;height:auto;display:block;background:#0a1428}
#bph-root .bph-route-faint{opacity:.6;stroke-width:1.5}
#bph-root .bph-route-ghost{opacity:.22;stroke-width:1.5}
#bph-root .bph-side-head{margin:4px 0 2px}
#bph-root .bph-maps .bph-map{display:flex;flex-direction:column}
#bph-root .bph-maps .bph-map .bph-minimap{margin-top:auto;padding-top:4px}
#bph-root i.bph-key{display:inline-block;width:14px;height:3px;vertical-align:middle;margin-right:5px;border-radius:2px}
#bph-root i.bph-key.bph-s1{background:#3987e5}
#bph-root i.bph-key.bph-s2{background:#d95926}
#bph-root .bph-side-row{color:#f0e6d2;margin:2px 0}
#bph-root circle.bph-min{fill:#010a13;stroke-width:1.5}
#bph-root circle.bph-min.bph-s1{stroke:#3987e5}
#bph-root circle.bph-min.bph-s2{stroke:#d95926}
#bph-root .bph-mint{fill:#f0e6d2;font-size:8px;text-anchor:middle;pointer-events:none}
#bph-root .bph-killmark{fill:none;stroke:#5bbd72;stroke-width:2}
#bph-root .bph-killmark.bph-assist{fill:#5bbd72;stroke:none}
#bph-root .bph-deathmark{fill:#e74c3c;font-size:12px;text-anchor:middle;font-weight:bold}
#bph-root .bph-objmark{fill:#c8aa6e;stroke:#010a13;stroke-width:1}
#bph-root .bph-chip.bad{color:#e74c3c}
`;

/** 只在影响结果的字段变化时重算，忽略计时器之类的高频更新。 */
export function sessionSignature(s) {
  const pick = (m) => [m.cellId, m.championId, m.championPickIntent, m.assignedPosition];
  const acts = (s.actions ?? []).flat(2).filter(Boolean).map((a) => [a.type, a.actorCellId, a.championId, a.completed]);
  return JSON.stringify([s.localPlayerCellId, (s.myTeam ?? []).map(pick), (s.theirTeam ?? []).map(pick), acts, s.bans]);
}

// ───────────────────────── 客户端插件：读客户端数据，转发给独立窗口 ─────────────────────────
// 界面都在独立窗口（本地服务 + Chrome/Edge 应用窗口，见 proxy/）。插件不在客户端里画界面，
// 只做窗口做不到的事：读选人会话、进入游戏后用客户端战绩接口分析对手，每 2 秒转发给本地服务。

const ui = {
  pool: {}, // 旧版在客户端里编辑的英雄池，只用来给窗口做第一次的初始值
  tier: DEFAULT_TIER,
  inSelect: false,
  scout: null,
  scoutBusy: false,
  bridgeOk: undefined,
  me: null, // 当前账号 { puuid, name, key }
  jobs: {}, // 窗口排队的任务的进度：{ history: {...}, bench: {...} }
  historyBusy: false,
  benchBusy: false,
  syncedAfter: 0, // 已经为哪一局（gameId）的结束同步过战绩
  installDir: '', // 英雄联盟安装目录（本地服务据此找 game.cfg，回放跳转用）
  replayBusy: false,
  queue: null, // 本次选人的队列 { id, mode, mapId }
  aram: null, // 大乱斗：{ phase: 'select' | 'game', gameId, queue, allies, enemies }（各人实力见 aramStrength）
  game: null, // 正在进行的嚎哭深渊对局 { gameId, mapId, queueId, mode, championId, alias }：本地服务据此识别局内海克斯
};

function bridge(session) {
  fetch(`${PROXY}/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' }, // 简单请求，免 CORS 预检
    body: JSON.stringify({
      session, pool: ui.pool, tier: ui.tier, version: VERSION, scout: ui.scout, me: ui.me, jobs: ui.jobs, installDir: ui.installDir,
      aram: ui.aram, game: ui.game,
    }),
  }).then(async (res) => {
    if (ui.bridgeOk !== true) console.log('[bp-helper] 已连接本地服务（独立窗口）');
    ui.bridgeOk = true;
    const data = await res.json().catch(() => null);
    for (const job of data?.jobs ?? []) runJob(job);
  }, (e) => {
    if (ui.bridgeOk !== false) console.warn('[bp-helper] 本地服务连不上', e?.message ?? e);
    ui.bridgeOk = false;
  });
}

async function pollSession() {
  let session = null;
  try {
    const res = await fetch('/lol-champ-select/v1/session');
    if (res.ok) session = await res.json();
  } catch {
    return; // 客户端接口暂时不可用
  }
  if (session && !ui.inSelect) {
    // 新的一局选人，上一局的对手分析作废
    Object.assign(ui, { scout: null, aram: null, game: null, queue: null });
    loadQueue();
  }
  ui.inSelect = !!session;
  if (session) aramSelect(session);
  else checkGame();
  bridge(session);
}

async function loadQueue() {
  try {
    const q = (await lcuJson('/lol-gameflow/v1/session'))?.gameData?.queue;
    if (q) ui.queue = { id: q.id ?? 0, mode: q.gameMode ?? '', mapId: q.mapId ?? 0 };
  } catch { /* 拿不到就按选人会话判断 */ }
}

/** 大乱斗选人（有替补席）：看队友最近的嚎哭深渊战绩。 */
function aramSelect(session) {
  if (!session.benchEnabled && ui.queue?.mapId !== HA_MAP) return;
  ui.aram = { phase: 'select', gameId: 0, queue: ui.queue, allies: aramCache.view(aramSelectPlayers(session)), enemies: [] };
}

/** 大乱斗对局中（含加载界面）：双方实力 + 告诉本地服务我用的英雄（局内识别海克斯用）。 */
async function aramGame(gf) {
  const gd = gf?.gameData ?? {};
  if (!ui.me) await currentMe().catch(() => null);
  const { allies, enemies } = aramPlayers(gf, ui.me?.puuid);
  const champ = allies.find((p) => p.me)?.championId ?? 0;
  const idx = champ ? await getChampionIndex().catch(() => null) : null;
  const queue = { id: gd.queue?.id ?? 0, mode: gd.queue?.gameMode ?? '', mapId: HA_MAP };
  ui.game = { gameId: gd.gameId ?? 0, mapId: HA_MAP, queueId: queue.id, mode: queue.mode, championId: champ, alias: (idx?.byId[champ]?.alias ?? '').toLowerCase() };
  ui.aram = { phase: 'game', gameId: gd.gameId ?? 0, queue, allies: aramCache.view(allies), enemies: aramCache.view(enemies) };
}

const lcuLimit = limiter(6);
const lcuJson = (path) => lcuLimit(async () => {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${path}`);
  return res.json();
});
const aramCache = aramScout(lcuJson);

/** 进入游戏（加载界面）后，每局分析一次对面的战绩。 */
async function checkGame() {
  if (ui.scoutBusy) return;
  ui.scoutBusy = true;
  let gameId = 0;
  try {
    if (!IN_GAME_PHASES.has(await lcuJson('/lol-gameflow/v1/gameflow-phase'))) {
      ui.game = null;
      // 一局打完：等一分钟（服务器出战绩要点时间）把这局加进自我分析
      const last = ui.scout?.gameId ?? 0;
      if (last && ui.syncedAfter !== last) {
        ui.syncedAfter = last;
        setTimeout(() => syncHistory(last), 60000);
      }
      return;
    }
    const gf = await lcuJson('/lol-gameflow/v1/session');
    gameId = gf?.gameData?.gameId ?? 0;
    if ((gf?.map?.id ?? gf?.gameData?.queue?.mapId) === HA_MAP) {
      await aramGame(gf);
      return;
    }
    if (!gameId || ui.scout?.gameId === gameId) return;
    const [me, roleData] = await Promise.all([lcuJson('/lol-summoner/v1/current-summoner'), getRoleTable(ui.tier).catch(() => ({ roles: {} }))]);
    console.log('[bp-helper] 开始分析对手', gameId);
    const update = (s) => { ui.scout = s; };
    update(await scoutGame(gf, { myPuuid: me?.puuid, roles: roleData.roles, fetchJson: lcuJson, onUpdate: update }));
  } catch (e) {
    if (gameId) ui.scout = { gameId, status: 'error', error: `对手分析失败：${e?.message ?? e}`, players: [] };
    console.warn('[bp-helper] 对手分析失败', e);
  } finally {
    ui.scoutBusy = false;
  }
}

// ───── 自我分析：窗口排队的任务（同步自己的战绩 / 本服高分对比） ─────

function setJob(type, status) {
  ui.jobs = { ...ui.jobs, [type]: { ...status, at: Date.now() } };
}

function runJob(job) {
  if (job?.type === 'history') syncHistory();
  else if (job?.type === 'bench' && job.champ > 0 && POSITIONS.includes(job.pos)) runBench(job);
  else if (job?.type === 'replay' && job.gameId > 0) runReplay(job);
  else if (job?.type === 'itemset' && (job.remove || (job.champ > 0 && Array.isArray(job.blocks)))) runItemSet(job);
}

async function lcuPost(path, body = {}) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${path}`);
  return res.json().catch(() => null);
}

const REPLAY_BUTTON = { componentType: 'replay-button_match-history' };
const REPLAY_ERRORS = {
  incompatible: '这局的回放和现在的游戏版本不一样，看不了（只能看当前版本打的对局）',
  missingOrExpired: '服务器上已经没有这局的回放了（太久以前的对局）',
  lost: '服务器上已经没有这局的回放了',
  unsupported: '这种对局没有回放',
  error: '回放出错了，可以到客户端的战绩页面试试',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 回放任务：确认回放可用 → 需要时先下载（报进度）→ 打开回放。跳到哪一秒由本地服务负责。 */
async function runReplay({ gameId }) {
  if (ui.replayBusy) return;
  ui.replayBusy = true;
  const status = (s) => setJob('replay', { gameId, ...s });
  const meta = () => lcuJson(`/lol-replays/v1/metadata/${gameId}`).catch(() => null);
  try {
    status({ status: 'running', step: '检查回放' });
    const cfg = await lcuJson('/lol-replays/v1/configuration').catch(() => null);
    if (cfg && cfg.isReplaysEnabled === false) throw new Error('客户端的回放功能是关着的（可能这个服务器不支持回放）');
    let m = await meta();
    if (!m || ['checking', 'retrying'].includes(m.state)) {
      // 客户端还没有这局的回放信息：和战绩页面一样先让它去查
      const game = await lcuJson(`/lol-match-history/v1/games/${gameId}`).catch(() => null);
      if (game) {
        await lcuPost(`/lol-replays/v2/metadata/${gameId}/create`, {
          gameVersion: game.gameVersion ?? '', gameType: game.gameType ?? '', queueId: game.queueId ?? 0,
          gameEnd: (game.gameCreation ?? 0) + (game.gameDuration ?? 0) * 1000,
        }).catch(() => null);
      }
      for (let i = 0; i < 15 && (!m || ['checking', 'retrying'].includes(m.state)); i++) {
        await sleep(1000);
        m = await meta();
      }
    }
    if (!m) throw new Error('客户端查不到这局的回放');
    if (m.state === 'download' || m.state === 'downloading') {
      if (m.state === 'download') await lcuPost(`/lol-replays/v1/rofls/${gameId}/download`, REPLAY_BUTTON);
      for (let i = 0; i < 300; i++) {
        await sleep(1000);
        m = (await meta()) ?? m;
        if (m.state === 'watch' || REPLAY_ERRORS[m.state]) break;
        status({ status: 'running', step: '下载回放', progress: m.downloadProgress ?? null });
      }
    }
    if (m.state !== 'watch') throw new Error(REPLAY_ERRORS[m.state] ?? `回放暂时不可用（${m.state}）`);
    status({ status: 'running', step: '正在打开回放' });
    await lcuPost(`/lol-replays/v1/rofls/${gameId}/watch`, REPLAY_BUTTON);
    status({ status: 'done' });
  } catch (e) {
    status({ status: 'error', error: e?.message ?? String(e) });
    console.warn('[bp-helper] 回放失败', e);
  } finally {
    ui.replayBusy = false;
  }
}

// ───── 大乱斗：把推荐出装写进游戏内商店（客户端的装备方案），只增删 BP助手 自己的那一套 ─────

export const ITEMSET_UID = 'bp-helper-aram';

/**
 * 当前装备方案 + 新的一套 → 要写回去的完整内容：去掉以前 BP助手 写的（uid 以 ITEMSET_UID 开头），
 * 加上新的；set 为 null 时只删不加。玩家自己建的方案原样保留。
 */
export function mergeItemSets(current, set) {
  const keep = (current?.itemSets ?? []).filter((s) => !String(s?.uid ?? '').startsWith(ITEMSET_UID));
  if (!set) return { ...current, itemSets: keep };
  return {
    ...current,
    itemSets: [...keep, {
      uid: `${ITEMSET_UID}-${set.champ}`, title: String(set.title).slice(0, 75), type: 'custom', map: 'any', mode: 'any',
      priority: false, sortrank: 0, startedFrom: 'blank', associatedChampions: [set.champ], associatedMaps: [HA_MAP],
      preferredItemSlots: [],
      blocks: set.blocks.map((b) => ({
        type: String(b.type), hideIfSummonerSpell: '', showIfSummonerSpell: '',
        items: b.items.map((id) => ({ id: String(id), count: 1 })),
      })),
    }],
  };
}

async function runItemSet(job) {
  setJob('itemset', { status: 'running', champ: job.champ ?? 0 });
  try {
    const me = await lcuJson('/lol-summoner/v1/current-summoner');
    if (!me?.summonerId) throw new Error('拿不到当前账号');
    const path = `/lol-item-sets/v1/item-sets/${me.summonerId}/sets`;
    const body = mergeItemSets(await lcuJson(path), job.remove ? null : job);
    const res = await fetch(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, timestamp: Date.now() }) });
    if (!res.ok) throw new Error(`客户端返回 HTTP ${res.status}`);
    setJob('itemset', { status: 'done', champ: job.champ ?? 0, removed: !!job.remove });
  } catch (e) {
    setJob('itemset', { status: 'error', error: e?.message ?? String(e) });
    console.warn('[bp-helper] 写装备方案失败', e);
  }
}

const storeUrl = (key) => `${PROXY}/store?key=${encodeURIComponent(key)}`;
const storeGet = (key) => fetch(storeUrl(key)).then((r) => r.json());
async function storePut(key, data) {
  const res = await fetch(storeUrl(key), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(data) });
  if (!res.ok) throw new Error(`本地服务保存失败 HTTP ${res.status}`);
}

async function currentMe() {
  const s = await lcuJson('/lol-summoner/v1/current-summoner');
  if (!s?.puuid) throw new Error('拿不到当前登录的账号');
  ui.me = { puuid: s.puuid, name: riotName(s) || s.displayName || '', key: storeKey('history', s.puuid) };
  return ui.me;
}

async function summarizeById(gameId, puuid, roles) {
  const [game, tl] = await Promise.all([
    lcuJson(`/lol-match-history/v1/games/${gameId}`),
    lcuJson(`/lol-match-history/v1/game-timelines/${gameId}`).catch(() => null),
  ]);
  return summarizeGame(game, tl, puuid, roles);
}

/**
 * 同步自己最近 60 局召唤师峡谷对局的摘要（只分析新增的对局，旧的沿用）。
 * newGame：刚打完的那局（任务状态里带上它，窗口据此弹出单局报告）；服务器还没出这局战绩时过一会儿再试，最多 3 次。
 */
async function syncHistory(newGame = 0, attempt = 1) {
  if (ui.historyBusy) {
    if (newGame) setTimeout(() => syncHistory(newGame, attempt), 30000);
    return;
  }
  ui.historyBusy = true;
  setJob('history', { status: 'running', done: 0, total: 0 });
  try {
    const me = await currentMe();
    const [stored, roleData, raw] = await Promise.all([
      storeGet(me.key).catch(() => null),
      getRoleTable(ui.tier).catch(() => ({ roles: {} })),
      fetchMatchHistory(me.puuid, lcuJson, HISTORY_FETCH),
    ]);
    const old = stored?.games ?? [];
    const have = new Set(old.filter((g) => g.v >= SUMMARY_VERSION).map((g) => g.id)); // 旧格式的重新分析
    const recent = parseMatchList(raw, me.puuid).filter((g) => g.queue == null || SR_QUEUES.has(g.queue)).slice(0, HISTORY_GAMES);
    const todo = recent.filter((g) => !have.has(g.gameId));
    let done = 0;
    let failed = 0;
    const fresh = await Promise.all(todo.map(async (g) => {
      try {
        const s = await summarizeById(g.gameId, me.puuid, roleData.roles);
        if (!s) failed++;
        return s;
      } catch {
        failed++;
        return null;
      } finally {
        setJob('history', { status: 'running', done: ++done, total: todo.length });
      }
    }));
    const added = fresh.filter(Boolean);
    const addedIds = new Set(added.map((g) => g.id));
    const games = [...added, ...old.filter((g) => !addedIds.has(g.id))].sort((a, b) => b.t - a.t).slice(0, HISTORY_KEEP);
    await storePut(me.key, { puuid: me.puuid, name: me.name, at: Date.now(), games });
    const gotNew = newGame && games.some((g) => g.id === newGame);
    setJob('history', { status: 'done', added: added.length, failed, total: games.length, newGame: gotNew ? newGame : 0 });
    if (newGame && !gotNew && attempt < 3) setTimeout(() => syncHistory(newGame, attempt + 1), 90000);
    console.log('[bp-helper] 战绩同步完成', added.length, '局新对局');
  } catch (e) {
    setJob('history', { status: 'error', error: e?.message ?? String(e) });
    console.warn('[bp-helper] 战绩同步失败', e);
  } finally {
    ui.historyBusy = false;
  }
}

/** 本服高分榜（王者 → 宗师 → 大师）的玩家，按胜点排。 */
async function apexPlayers() {
  const out = [];
  for (const tier of APEX_TIERS) {
    try {
      out.push(...ladderPuuids(await lcuJson(`/lol-ranked/v1/apex-leagues/RANKED_SOLO_5x5/${tier}`)));
    } catch { /* 这个段位没有榜单或接口不可用 */ }
    if (out.length >= BENCH_LADDER) break;
  }
  return [...new Set(out)].filter((p) => p !== ui.me?.puuid).slice(0, BENCH_LADDER);
}

const APEX_INDEX = 'apex_index';

/**
 * 本服高分对比：翻高分玩家最近 20 局单排，找某英雄某位置的对局（翻过的玩家 1 天内不重复翻，所有英雄共用），
 * 凑够 BENCH_GAMES 局后拉时间线压成摘要，存到 bench_{英雄}_{位置}。
 */
async function runBench({ champ, pos }) {
  if (ui.benchBusy) return;
  ui.benchBusy = true;
  const status = (s) => setJob('bench', { champ, pos, ...s });
  status({ status: 'running', step: '读取高分榜', done: 0, total: 0 });
  try {
    if (!ui.me) await currentMe();
    const ladder = await apexPlayers();
    if (!ladder.length) throw new Error('客户端没有返回王者 / 宗师 / 大师榜单');
    const saved = await storeGet(APEX_INDEX).catch(() => null);
    const index = { players: {} };
    const inLadder = new Set(ladder);
    for (const [p, e] of Object.entries(saved?.players ?? {})) {
      if (inLadder.has(p) && Date.now() - e.t < 3 * DAY_MS) index.players[p] = e;
    }
    const matches = () => Object.entries(index.players)
      .flatMap(([puuid, e]) => e.games.filter((g) => g.champ === champ && g.pos === pos).map((g) => ({ ...g, puuid })));
    const todo = ladder.filter((p) => !(index.players[p] && Date.now() - index.players[p].t < DAY_MS)).slice(0, BENCH_SCAN);
    let scanned = 0;
    for (let i = 0; i < todo.length && matches().length < BENCH_GAMES; i += 3) {
      const batch = todo.slice(i, i + 3);
      await Promise.all(batch.map(async (puuid) => {
        let list = [];
        try {
          list = parseMatchList(await fetchMatchHistory(puuid, lcuJson, MATCH_PAGE), puuid);
        } catch { /* 查不到这个人就跳过 */ }
        index.players[puuid] = {
          t: Date.now(),
          games: list.filter((g) => g.queue == null || g.queue === 420).map((g) => ({ id: g.gameId, champ: g.championId, pos: g.pos, t: g.t })),
        };
      }));
      scanned += batch.length;
      status({ status: 'running', step: '翻高分玩家的战绩', done: scanned, total: todo.length, found: matches().length });
      if (scanned % 30 === 0) await storePut(APEX_INDEX, index).catch(() => {});
    }
    await storePut(APEX_INDEX, index).catch(() => {});
    const picks = matches().sort((a, b) => b.t - a.t).slice(0, BENCH_GAMES);
    const roleData = await getRoleTable(ui.tier).catch(() => ({ roles: {} }));
    let done = 0;
    const games = (await Promise.all(picks.map(async (g) => {
      try {
        return await summarizeById(g.id, g.puuid, roleData.roles);
      } catch {
        return null;
      } finally {
        status({ status: 'running', step: '分析对局时间线', done: ++done, total: picks.length });
      }
    }))).filter(Boolean);
    await storePut(storeKey('bench', champ, pos), { champ, pos, at: Date.now(), players: Object.keys(index.players).length, games });
    status({ status: 'done', games: games.length, players: Object.keys(index.players).length });
  } catch (e) {
    status({ status: 'error', error: e?.message ?? String(e) });
    console.warn('[bp-helper] 本服高分对比失败', e);
  } finally {
    ui.benchBusy = false;
  }
}

export function init() {
  console.log('[bp-helper] init', VERSION);
}

export function load() {
  console.log('[bp-helper] load');
  const savedPool = store.get('pool', {});
  ui.pool = savedPool && typeof savedPool === 'object' ? savedPool : {};
  ui.tier = TIERS[store.get('tier', '')] ? store.get('tier') : DEFAULT_TIER;
  setInterval(pollSession, 2000);
  pollSession();
  currentMe().catch(() => {});
  lcuJson('/data-store/v1/install-dir').then((d) => { if (typeof d === 'string') ui.installDir = d; }).catch(() => {});
  setTimeout(syncHistory, 20000); // 打开客户端后同步一次（只分析新增的对局）
}
