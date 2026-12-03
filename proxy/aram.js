// 海克斯大乱斗页（独立窗口）：选英雄推荐、队友 / 对手实力、海克斯胜率与局内三选一、按海克斯和敌方阵容调整的出装。
//
// 数据（国服优先，拿不到时用 OP.GG 全球数据）：
//   - 本地服务 /mayhem/heroes、/mayhem/augments、/mayhem/build：国服统计（aramhex-data，CC BY-NC 4.0）+
//     腾讯官方数据（海克斯国服名字 / 分级、鞋子、出门装、加点、配合好的队友），见 proxy/cn_data.py
//   - OP.GG 大乱斗统计：lol-api-champion.op.gg 的 aram 模式就是海克斯大乱斗
//       /aram            全部英雄的胜率 / 定位（按出装分的坦克、战士…，用来判断法术伤害倾向）
//       /aram/{id}/none  某英雄的出装、符文、召唤师技能、加点（国服数据没有的部分用它）
//   - 本地服务 /session 里插件给的 aram（队友 / 对手实力）、game（对局）、ingame（截图识别出的三选一）
//   - Riot Data Dragon：英雄定位、装备 / 符文 / 召唤师技能的中文名和图标
// 计算都是纯函数（test/aram.test.mjs）；页面状态和数据加载在 createAramPage 里，由 app.js 调用。

const OPGG = 'https://lol-api-champion.op.gg/api/global/champions';
const DDRAGON = 'https://ddragon.leagueoflegends.com';
const PICK_PRIOR = 500; // 英雄胜率向 50% 收缩的虚拟局数
const ITEM_PRIOR = 100; // 装备胜率向英雄平均收缩的虚拟局数
const LOW_PLAY = 300;
const RARITY = { prismatic: ['棱彩', 'prism'], gold: ['金', 'gold'], silver: ['银', 'silver'] };
const RARITY_ORDER = ['prismatic', 'gold', 'silver', ''];
const NO_TIER = 5;
const LEVEL = { strong: ['强', 'good'], normal: ['中', ''], weak: ['弱', 'bad'], few: ['局数少', 'bph-dim'] };
const PENDING_RETRY_MS = 8000; // 国服数据里腾讯那部分还在拉：过几秒再取一次

// ───────────────────────── 小工具 ─────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pct = (p) => (p == null || Number.isNaN(p) ? '—' : `${(p * 100).toFixed(1)}%`);
const signedPct = (d) => `${d >= 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(1)}%`;
const wrClass = (p) => (p == null ? '' : p >= 0.52 ? 'good' : p <= 0.48 ? 'bad' : '');
const deltaClass = (d) => (d == null ? '' : d >= 0.01 ? 'good' : d <= -0.01 ? 'bad' : '');
export const shrink = (wins, games, prior, strength) => (wins + prior * strength) / (games + strength);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** 海克斯说明（带 <crit> 等标签、%i:图标%、{{ 变量 }}，数值是 ? 或 @变量@）→ 纯文本。 */
export function plainTip(tip) {
  return String(tip ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<rules>[\s\S]*?<\/rules>/g, '')
    .replace(/<flavorText>[\s\S]*?<\/flavorText>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/@[^@\s]*@/g, '?')
    .replace(/%i:[A-Za-z]+%/g, '') // 行内图标
    .replace(/\{\{\s*Item_Keyword_\w+\s*\}\}/g, '')
    .replace(/\{\{[^}]*\}\}/g, '?')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ───────────────────────── 数据解析（纯函数） ─────────────────────────

/** OP.GG /aram 列表 → { version, byId: { id → { wr, play, tier, rank, roles: { TANK: 占比 } } } }。 */
export function parseTable(j) {
  const byId = {};
  for (const c of j?.data ?? []) {
    const s = c.average_stats ?? {};
    if (!(s.play > 0)) continue;
    const roles = {};
    for (const r of c.roles ?? []) roles[r.name] = r.stats?.role_rate ?? 0;
    byId[c.id] = { wr: s.win_rate ?? 0.5, play: s.play, tier: s.tier ?? null, rank: s.rank ?? null, roles };
  }
  return { version: j?.meta?.version ?? '', byId };
}

/** 本地服务 /mayhem/heroes（国服英雄胜率）→ { meta, byId: { id → { wr, play, wins, rank } } }。 */
export function parseCnHeroes(j) {
  const byId = {};
  for (const [id, h] of Object.entries(j?.byId ?? {})) {
    if (h.games > 0) byId[id] = { wr: h.wins / h.games, play: h.games, wins: h.wins, rank: h.rank ?? null };
  }
  return { meta: j?.meta ?? null, byId };
}

/** Data Dragon champion.json → { id → { tags, ap } }，ap 为法术伤害倾向 0~1（info.magic 占比）。 */
export function parseChampInfo(j) {
  const out = {};
  for (const c of Object.values(j?.data ?? {})) {
    const atk = c.info?.attack ?? 0;
    const mag = c.info?.magic ?? 0;
    out[Number(c.key)] = { tags: c.tags ?? [], ap: atk + mag > 0 ? mag / (atk + mag) : 0.5 };
  }
  return out;
}

const rows = (list) => (list ?? []).filter((x) => x && x.play > 0).map((x) => ({ ...x, ids: (x.ids ?? []).map(String) }));

/** OP.GG /aram/{id}/none → 出装数据（每项 { ids, play, win, pick_rate }）。 */
export function parseBuild(j) {
  const d = j?.data ?? {};
  const s = d.summary?.average_stats ?? {};
  return {
    source: 'opgg', wr: s.win_rate ?? 0.5, play: s.play ?? 0, tier: s.tier ?? null, rank: s.rank ?? null,
    starter: rows(d.starter_items), boots: rows(d.boots), core: rows(d.core_items), items: rows(d.last_items),
    runes: (d.runes ?? []).filter((r) => r.play > 0),
    spells: rows(d.summoner_spells),
    skills: (d.skills ?? []).filter((r) => r.play > 0),
    masteries: (d.skill_masteries ?? []).filter((r) => r.play > 0),
    partners: [], destiny: [], itemMeta: {},
  };
}

/**
 * 国服出装（本地服务 /mayhem/build）为主，缺的部分（符文、召唤师技能；腾讯数据没拉到时的鞋子 / 出门装 / 加点）
 * 用 OP.GG 的补上。两份都没有返回 null。
 */
export function combineBuild(cn, op) {
  if (!cn) return op ?? null;
  const fallback = [];
  const pick = (k) => {
    if (cn[k]?.length) return cn[k];
    if (op?.[k]?.length) fallback.push(k);
    return op?.[k] ?? [];
  };
  return {
    fallback, // 哪几项用的是 OP.GG 全球数据（界面上标出来，免得和国服胜率混着比）
    source: 'cn', wr: cn.wr, play: cn.play, tier: op?.tier ?? null, rank: cn.rank ?? null,
    starter: pick('starter'), boots: pick('boots'), core: cn.core ?? [], items: cn.items ?? [],
    runes: op?.runes ?? [], spells: op?.spells ?? [], skills: pick('skills'), masteries: pick('masteries'),
    partners: cn.partners ?? [], destiny: cn.destiny ?? [], itemMeta: cn.itemMeta ?? {},
  };
}

/** 出装小标题：用的是 OP.GG 全球数据的标出来。 */
const sectionTitle = (build, key, title) => `<div class="bph-h2">${title}${build.source === 'cn' && build.fallback?.includes(key) ? ' <span class="bph-dim">OP.GG 全球数据</span>' : ''}</div>`;

/** Data Dragon item.json → { id → { name, tags, gold, img, from } }（嚎哭深渊能买的；from 为合成材料）。 */
export function parseItems(j) {
  const out = {};
  for (const [id, it] of Object.entries(j?.data ?? {})) {
    if (it.maps && it.maps['12'] === false) continue;
    out[id] = { name: it.name, tags: it.tags ?? [], gold: it.gold?.total ?? 0, img: it.image?.full ?? `${id}.png`, from: it.from ?? [] };
  }
  return out;
}

/** 大乱斗专用的装备 id（如 126697）是"12 + 原装备 id"：取回原装备，写进商店方案和看合成树时用。 */
export const baseItemId = (id) => {
  const s = String(id);
  return s.length > 4 && /^(12|32)/.test(s) ? s.slice(-4) : s;
};

/** Data Dragon 装备 + 国服装备资料（名字、图标、属性类型，含大乱斗专用装备）→ 出装计算用的装备表。 */
export function mergeItems(dd, meta) {
  const out = { ...(dd ?? {}) };
  for (const [id, m] of Object.entries(meta ?? {})) {
    const base = dd?.[id] ?? dd?.[baseItemId(id)];
    out[id] = { ...(base ?? {}), name: m.name || base?.name || id, tags: m.types?.length ? m.types : base?.tags ?? [], gold: m.gold || base?.gold || 0, icon: m.icon, from: base?.from ?? [] };
  }
  return out;
}

/** runesReforged.json → { id → { name, icon } }（符文系和符文都在里面）。 */
export function parseRunes(j) {
  const out = {};
  for (const tree of j ?? []) {
    out[tree.id] = { name: tree.name, icon: tree.icon };
    for (const slot of tree.slots ?? []) for (const r of slot.runes ?? []) out[r.id] = { name: r.name, icon: r.icon };
  }
  return out;
}

/** summoner.json → { 数字 id → { name, img } }。 */
export function parseSpells(j) {
  const out = {};
  for (const s of Object.values(j?.data ?? {})) out[Number(s.key)] = { name: s.name, img: s.image?.full ?? '' };
  return out;
}

// ───────────────────────── 选英雄推荐 ─────────────────────────

const FRONT_TAG = { Tank: 1, Fighter: 0.6 };

/**
 * 英雄的前排程度与法术伤害倾向（0~1）。
 * 前排看 Data Dragon 定位（第一定位算满，第二定位打八折）。法术倾向优先看 OP.GG 大乱斗里实际出装的
 * 定位占比（MAGE 算法术、MARKSMAN 算物理，其余按 Data Dragon 的 magic 占比）：OP.GG 的定位是按出装分的
 * （伊泽瑞尔 84% 是"战士"出装、墨菲特 62% 是"法师"出装），所以不能拿来判断前排。
 */
export function champTraits(id, table, info) {
  const tags = info?.[id]?.tags ?? [];
  const front = Math.max(0, ...tags.map((t, i) => (FRONT_TAG[t] ?? 0) * (i === 0 ? 1 : 0.8)));
  const dd = info?.[id]?.ap ?? 0.5;
  const roles = table?.byId?.[id]?.roles ?? {};
  if (!Object.keys(roles).length) return { front, ap: dd };
  const mage = roles.MAGE ?? 0;
  return { front, ap: clamp(mage + (1 - mage - (roles.MARKSMAN ?? 0)) * dd, 0, 1) };
}

/** 选人会话里能选的英雄：自己手上的、替补席上的、队友手上的（要队友同意换）。 */
export function pickCandidates(session) {
  const team = session?.myTeam ?? [];
  const me = team.find((m) => m.cellId === session?.localPlayerCellId) ?? null;
  const out = [];
  const seen = new Set();
  const add = (id, src, extra = {}) => {
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push({ id, src, ...extra });
    }
  };
  add(me?.championId ?? 0, 'mine');
  for (const b of session?.benchChampions ?? []) add(b.championId ?? b, 'bench');
  for (const m of team) if (m !== me) add(m.championId ?? 0, 'ally', { cellId: m.cellId });
  return { me, myChamp: me?.championId ?? 0, list: out };
}

/**
 * 给能选的英雄打分：大乱斗胜率（国服优先，收缩）+ 阵容补位（缺前排 / 缺某种伤害）+ 和队友的配合（腾讯
 * "配合好的队友"）+ 自己玩这个英雄的战绩。
 * cn：parseCnHeroes 的结果；table：OP.GG 表（没有国服数据时用它的胜率，另外用它的定位判断伤害类型）；
 * partners：{ 英雄 id → [{ hero, win }] }；myChamps：{ 英雄 id → [局数, 胜场] }（自己最近的嚎哭深渊对局）。
 */
export function rankPicks(session, { table, cn, info, myChamps = {}, partners = {} } = {}) {
  const { myChamp, list } = pickCandidates(session);
  const others = (session?.myTeam ?? []).filter((m) => m.cellId !== session?.localPlayerCellId && m.championId > 0);
  const traits = (id) => champTraits(id, table, info);
  const out = list.map((c) => {
    // 阵容：除了自己和这个候选以外的队友（候选是队友手上的英雄时，换过来后那个队友拿的是我现在的英雄）
    const mates = others.filter((m) => m.championId !== c.id).map((m) => m.championId);
    if (c.src === 'ally' && myChamp) mates.push(myChamp);
    const t = cn?.byId?.[c.id] ?? table?.byId?.[c.id];
    const base = t ? shrink(t.wr * t.play, t.play, 0.5, PICK_PRIOR) : 0.5;
    const adj = [];
    if (mates.length >= 2) {
      const tr = traits(c.id);
      const front = mates.reduce((s, id) => s + traits(id).front, 0);
      if (front < 1 && tr.front >= 0.5) adj.push({ label: '补前排', v: 0.015 });
      const ap = mates.reduce((s, id) => s + traits(id).ap, 0) / mates.length;
      if (ap <= 0.35 && tr.ap >= 0.6) adj.push({ label: '补法术伤害', v: 0.01 });
      if (ap >= 0.65 && tr.ap <= 0.4) adj.push({ label: '补物理伤害', v: 0.01 });
    }
    for (const p of partners[c.id] ?? []) {
      if (!mates.includes(p.hero) || p.win == null) continue;
      const lift = clamp((p.win - (t?.wr ?? 0.5)) * 0.5, 0, 0.02);
      if (lift >= 0.003) adj.push({ label: `配合 ${p.hero}`, hero: p.hero, v: lift });
    }
    const mine = myChamps[c.id];
    if (mine && mine[0] >= 3) {
      const lift = clamp(shrink(mine[1], mine[0], 0.5, 4) - 0.5, -0.03, 0.03);
      adj.push({ label: `你玩过 ${mine[0]} 局胜 ${mine[1]}`, v: lift });
    }
    const score = base + adj.reduce((s, a) => s + a.v, 0);
    return { ...c, base, play: t?.play ?? 0, tier: table?.byId?.[c.id]?.tier ?? null, adj, score };
  }).sort((a, b) => b.score - a.score);
  const cur = out.find((c) => c.id === myChamp);
  const best = out[0];
  let advice = '';
  if (best && cur && best.id !== myChamp && best.score - cur.score >= 0.01) {
    advice = best.src === 'bench'
      ? `替补席上有更好的：点它换过来（综合 ${pct(best.score)}，比你手上的高 ${signedPct(best.score - cur.score)}）`
      : `队友手上的更好（综合 ${pct(best.score)}），可以问问队友换不换`;
  }
  const rerolls = session?.rerollsRemaining ?? 0;
  if (cur && rerolls > 0 && cur.score < 0.49 && (!best || best.id === myChamp || best.score < 0.5)) {
    advice = `手上的英雄偏弱（${pct(cur.score)}），替补席也没有更好的，可以重随（还剩 ${rerolls} 次）`;
  }
  return { myChamp, list: out, advice, rerolls };
}

// ───────────────────────── 海克斯 ─────────────────────────
// 本地服务给的海克斯（cn_data.merge_augments）：{ id, name, names, rarity, tip, icon, games, wr, score, delta,
// low, tier（腾讯同稀有度分级 S/A/B…）, op（OP.GG 评级 0~5）, perf }。score 是向英雄平均收缩过的胜率。

/** 排序键：有国服统计且样本够的按收缩胜率；其次按 OP.GG 评级；都没有的最后（和 mayhem.offer_key 一致）。 */
export function augRankKey(a) {
  if (a.score != null && !a.low) return [0, -a.score, 0];
  if (a.op != null && a.op < NO_TIER) return [1, a.op, -(a.perf ?? 0)];
  return [2, -(a.games ?? 0), 0];
}
const cmpKey = (x, y) => {
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};
export const sortAugments = (list) => [...list].sort((a, b) => cmpKey(augRankKey(a), augRankKey(b)));
const hasData = (a) => augRankKey(a)[0] < 2;

/** 按稀有度分组（棱彩 → 金 → 银），组内按排序键（同一次三选一的卡稀有度相同，所以只和同组比）。 */
export function groupByRarity(list) {
  const groups = new Map(RARITY_ORDER.map((r) => [r, []]));
  for (const a of sortAugments(list)) (groups.get(a.rarity) ?? groups.get('')).push(a);
  return [...groups].filter(([, l]) => l.length).map(([rarity, l]) => ({ rarity, list: l }));
}

/** 海克斯名字 / 说明的模糊搜索（忽略空格和标点）。 */
export function searchAugments(list, q) {
  const n = (s) => String(s ?? '').replace(/[\s!！?？:：·,，.。、'"“”‘’\-—()（）【】]/g, '').toLowerCase();
  const k = n(q);
  if (!k) return list;
  return list.filter((a) => (a.names ?? [a.name]).some((x) => n(x).includes(k)) || n(plainTip(a.tip)).includes(k));
}

// 海克斯说明里的标签 → 和它契合的装备属性（Data Dragon / 腾讯装备属性类型）及权重
const AUG_ITEM_TAGS = {
  crit: [['CriticalStrike', 1]],
  attackSpeed: [['AttackSpeed', 1]],
  OnHit: [['OnHit', 1], ['AttackSpeed', 0.5]],
  scaleAP: [['SpellDamage', 1]],
  scaleAD: [['Damage', 1]],
  scaleBonus: [['Damage', 0.5]],
  scaleHealth: [['Health', 1]],
  scaleAbilityHaste: [['AbilityHaste', 1], ['CooldownReduction', 1]],
  scaleMana: [['Mana', 1]],
  scaleArmor: [['Armor', 1]],
  scaleMR: [['SpellBlock', 1], ['MagicResist', 1]],
  scaleLethality: [['ArmorPenetration', 1]],
  armorPen: [['ArmorPenetration', 1]],
  magicPen: [['MagicPenetration', 1]],
  lifeSteal: [['LifeSteal', 1]],
  lifesteal: [['LifeSteal', 1]],
  omnivamp: [['SpellVamp', 0.5], ['LifeSteal', 0.5]],
  magicDamage: [['SpellDamage', 0.3]],
  physicalDamage: [['Damage', 0.3]],
};
const TAG_LABEL = {
  CriticalStrike: '暴击', AttackSpeed: '攻速', OnHit: '攻击特效', SpellDamage: '法强', Damage: '攻击力', Health: '生命值',
  AbilityHaste: '技能急速', CooldownReduction: '技能急速', Mana: '法力', Armor: '护甲', SpellBlock: '魔抗', MagicResist: '魔抗',
  ArmorPenetration: '穿甲', MagicPenetration: '法穿', LifeSteal: '吸血', SpellVamp: '全能吸血',
};

/** 海克斯 → { 装备属性 → 权重 }（只看说明正文，不看"已造成的伤害：?"之类的统计行）。 */
export function augmentTags(aug) {
  const text = String(aug?.tip ?? '').replace(/<rules>[\s\S]*?<\/rules>/g, '');
  const w = {};
  for (const m of text.matchAll(/<([A-Za-z]+)[\s>]/g)) {
    for (const [tag, wt] of AUG_ITEM_TAGS[m[1]] ?? []) w[tag] = Math.max(w[tag] ?? 0, wt);
  }
  return w;
}

/** "升级：耀光"这类海克斯强化的装备名（不是这类返回空）。 */
export const upgradedItem = (aug) => String(aug?.name ?? '').match(/^升级\s*[:：]\s*(.+)$/)?.[1].trim() ?? '';

/** 装备 id 本身或它的合成树里有没有叫 name 的装备（耀光 → 三相之力、巫妖之祸都算）。 */
export function buildsFrom(items, id, name, depth = 0) {
  const it = items?.[id] ?? items?.[baseItemId(id)];
  if (!it || depth > 4) return false;
  return it.name === name || (it.from ?? []).some((f) => buildsFrom(items, f, name, depth + 1));
}

/**
 * 一件装备和已选海克斯的契合度：{ bonus（加到胜率上）, why: [{ aug, tags }] }。
 * items / id 给了时，"升级：X"类海克斯对 X 及由 X 合成的装备算强契合。
 */
export function itemFit(item, augs, items = null, id = null) {
  let total = 0;
  const why = [];
  for (const a of augs) {
    const up = upgradedItem(a);
    if (up && items && id != null && buildsFrom(items, id, up)) {
      why.push({ aug: a.name, tags: [`升级${up}`] });
      total += 2;
      continue;
    }
    const w = augmentTags(a);
    let s = 0;
    const hit = new Set();
    for (const t of item?.tags ?? []) {
      if (w[t]) {
        s += w[t];
        if (w[t] >= 0.5) hit.add(TAG_LABEL[t] ?? t);
      }
    }
    if (s >= 0.5) why.push({ aug: a.name, tags: [...hit] });
    total += Math.min(s, 1.5);
  }
  return { bonus: 0.012 * Math.min(total, 3), why };
}

// ───────────────────────── 敌方阵容 ─────────────────────────

// 自带大量治疗 / 回复的英雄（对面有两个以上就该带重伤）
const HEALERS = new Set([2, 8, 9, 16, 19, 36, 37, 44, 48, 50, 57, 106, 147, 154, 233, 235, 266, 267, 350, 420, 427, 517, 887, 888, 902]);
// 带重伤效果的装备（原 id；大乱斗专用版本按 baseItemId 认）
const ANTI_HEAL = new Set(['3123', '3033', '3165', '3075', '3076', '6609', '3916']);

/** 敌方阵容：{ n, ap（平均法术伤害倾向）, healers: [英雄 id] }；没有敌方返回 null。 */
export function enemyProfile(ids, table, info) {
  const list = (ids ?? []).filter((id) => id > 0);
  if (!list.length) return null;
  return {
    n: list.length,
    ap: list.reduce((s, id) => s + champTraits(id, table, info).ap, 0) / list.length,
    healers: list.filter((id) => HEALERS.has(id)),
  };
}

/** 一件装备对这套敌方阵容的加分：法术伤害多的加魔抗、物理多的加护甲、治疗多的加重伤。 */
export function enemyFit(item, id, enemy, isBoots = false) {
  if (!enemy) return { bonus: 0, tags: [] };
  const tags = item?.tags ?? [];
  const w = isBoots ? 0.02 : 0.008;
  let bonus = 0;
  const why = [];
  if (enemy.ap >= 0.6 && tags.some((t) => t === 'SpellBlock' || t === 'MagicResist')) {
    bonus += w;
    why.push('对面法术伤害多');
  }
  if (enemy.ap <= 0.35 && tags.includes('Armor')) {
    bonus += w;
    why.push('对面物理伤害多');
  }
  if (enemy.healers.length >= 2 && ANTI_HEAL.has(baseItemId(id))) {
    bonus += 0.015;
    why.push('对面治疗多，带重伤');
  }
  return { bonus, tags: why };
}

/**
 * 按已选海克斯和敌方阵容调整出装：每个选项的胜率（向英雄平均收缩）+ 和海克斯属性的契合度 + 针对敌方的加分，重新排序。
 * 返回 { core, boots, items, starter }，每项 { ids, play, wr, score, bonus, why }。
 */
export function adjustBuild(build, augs = [], items = {}, enemy = null) {
  if (!build) return null;
  const base = build.wr ?? 0.5;
  const score = (r, isBoots = false) => {
    // 整套装备的契合度按件数累加（核心三件里有两件暴击装就比只有一件的更契合），封顶 3%
    const fits = r.ids.map((id) => itemFit(items[id], augs, items, id));
    const vs = r.ids.map((id) => enemyFit(items[id], id, enemy, isBoots));
    const bonus = Math.min(0.03, fits.reduce((s, f) => s + f.bonus, 0) + vs.reduce((s, v) => s + v.bonus, 0));
    const why = [
      ...fits.flatMap((f, i) => f.why.map((w) => ({ ...w, item: r.ids[i] }))),
      ...vs.flatMap((v, i) => (v.tags.length ? [{ aug: '敌方阵容', tags: v.tags, item: r.ids[i] }] : [])),
    ];
    const wr = r.play > 0 ? r.win / r.play : base;
    return { ids: r.ids, play: r.play, pick: r.pick_rate ?? 0, wr, score: shrink(r.win, r.play, base, ITEM_PRIOR) + bonus, bonus, why, low: !!r.low };
  };
  const rank = (list, n, isBoots = false) => list.map((r) => score(r, isBoots)).sort((a, b) => b.score - a.score).slice(0, n);
  return {
    core: rank(build.core, 3),
    boots: rank(build.boots, 3, true),
    items: rank(build.items, 10),
    starter: build.starter.slice(0, 2).map((r) => score(r)),
  };
}

/**
 * 写进游戏内商店的装备方案：{ title, blocks: [{ type, items: [装备 id] }] }。
 * 大乱斗专用装备换回原装备（商店里买的是原装备），重复的、Data Dragon 里没有的跳过。
 */
export function itemSetBlocks(adj, champName, buyable) {
  if (!adj) return null;
  // 大乱斗专用装备换回原装备；原装备在嚎哭深渊买不到的（如毁坏仪式只有 123430）保留专用 id
  const norm = (id) => (!buyable || buyable[baseItemId(id)] ? baseItemId(id) : String(id));
  const ids = (list) => [...new Set(list.map(norm))].filter((id) => !buyable || buyable[id]);
  const blocks = [];
  const add = (type, list) => {
    const l = ids(list);
    if (l.length) blocks.push({ type, items: l });
  };
  if (adj.starter[0]) add('出门装', adj.starter[0].ids);
  if (adj.core[0]) add(`核心三件 · 胜率 ${pct(adj.core[0].wr)}`, adj.core[0].ids);
  add('鞋子', adj.boots.slice(0, 2).map((r) => r.ids[0]));
  add('后续可选（按推荐顺序）', adj.items.slice(0, 8).map((r) => r.ids[0]));
  add('其他三件套', adj.core.slice(1).flatMap((r) => r.ids));
  return blocks.length ? { title: `BP助手 · ${champName} · 大乱斗`, blocks } : null;
}

// ───────────────────────── 渲染 ─────────────────────────

function champIcon(idx, id, size = 24) {
  const c = idx?.byId?.[id];
  if (!c) return '';
  return `<img class="bph-ic" width="${size}" height="${size}" src="${DDRAGON}/cdn/${esc(idx.version)}/img/champion/${esc(c.img)}" title="${esc(c.title)}" alt="">`;
}
const champName = (idx, id) => idx?.byId?.[id]?.name ?? (id ? `#${id}` : '—');

function itemIcon(ver, items, id, size = 22) {
  const it = items?.[id];
  const title = it ? `${it.name}${it.gold ? `（${it.gold} 金）` : ''}` : `#${id}`;
  const src = it?.icon || `${DDRAGON}/cdn/${ver}/img/item/${it?.img ?? `${baseItemId(id)}.png`}`;
  return `<img class="bph-ic" width="${size}" height="${size}" src="${esc(src)}" title="${esc(title)}" alt="">`;
}

function augIcon(a, size = 22) {
  const r = RARITY[a.rarity]?.[1] ?? '';
  return a.icon ? `<img class="bph-ic bph-aug-ic ${r}" width="${size}" height="${size}" src="${esc(a.icon)}" alt="">` : '';
}

/** 海克斯的数据徽标：国服胜率（收缩）+ 比英雄平均高多少 + 腾讯分级；没有国服数据时显示 OP.GG 评级。 */
function augBadge(a) {
  const tier = a.tier ? `<span class="bph-tier tx-${esc(String(a.tier).toLowerCase())}" title="腾讯官方分级（同稀有度内）">${esc(a.tier)}</span> ` : '';
  if (a.score != null) {
    const low = a.low ? ' <span class="bph-warn">样本少</span>' : '';
    return `${tier}<span class="bph-wr ${wrClass(a.score)}" title="国服胜率（局数少的向英雄平均收缩），原始 ${pct(a.wr)}，${(a.games ?? 0).toLocaleString()} 局">${pct(a.score)}</span>`
      + ` <span class="${deltaClass(a.delta)}">${signedPct(a.delta)}</span>${low}`;
  }
  if (a.op != null && a.op < NO_TIER) return `${tier}<span class="bph-tier t${a.op}" title="OP.GG 全球评级（T0 最强）">T${a.op}</span>`;
  return `${tier}<span class="bph-tier low">没有数据</span>`;
}

function renderPicks(idx, recs) {
  if (!recs?.list.length) return '<div class="bph-empty">还没拿到英雄</div>';
  const SRC = { mine: '手上', bench: '替补席', ally: '队友' };
  let html = '<ol class="bph-list">';
  for (const c of recs.list) {
    const lowPlay = c.play < LOW_PLAY ? ' <span class="bph-warn">样本少</span>' : '';
    const adj = c.adj.map((a) => {
      const label = a.hero ? `${champIcon(idx, a.hero, 14)}配合好` : esc(a.label);
      return `<span class="bph-tag ${a.v < 0 ? 'bph-tag-bad' : ''}" title="${signedPct(a.v)}">${label}</span>`;
    }).join('');
    html += `<li class="${c.id === recs.myChamp ? 'bph-cur' : ''}"><button class="bph-link" data-act="aram-focus" data-id="${c.id}" title="看这个英雄的海克斯和出装">${champIcon(idx, c.id)}<span class="bph-name">${esc(champName(idx, c.id))}</span></button>
      <span class="bph-wr ${wrClass(c.score)}">${pct(c.score)}</span> <span class="bph-src bph-src-${c.src}">${SRC[c.src]}</span>${adj}
      <div class="bph-sub2">大乱斗胜率 ${pct(c.base)}${c.tier != null ? ` · OP.GG T${c.tier}` : ''} · ${c.play.toLocaleString()} 局${lowPlay}</div></li>`;
  }
  html += '</ol>';
  if (recs.advice) html = `<div class="bph-advice">${esc(recs.advice)}</div>${html}`;
  return html;
}

function recentDots(list) {
  return (list ?? []).map((w) => `<i class="bph-dot ${w ? 'w' : 'l'}"></i>`).join('');
}

function playerRow(idx, p) {
  const head = `${champIcon(idx, p.championId, 20)}<span class="bph-pname" title="${esc(p.name)}">${esc(p.name || '（隐藏名字）')}</span>${p.me ? '<span class="bph-tag">我</span>' : ''}`;
  if (p.status === 'loading') return `<tr><td>${head}</td><td colspan="5" class="bph-dim">读取战绩…</td></tr>`;
  if (p.status !== 'done') return `<tr><td>${head}</td><td colspan="5" class="bph-dim">${esc(p.error || '没有数据')}</td></tr>`;
  if (!p.games) return `<tr><td>${head}</td><td colspan="5" class="bph-dim">最近没有大乱斗战绩</td></tr>`;
  const [lv, cls] = LEVEL[p.level] ?? LEVEL.normal;
  const champ = p.champGames ? `${p.champGames} 局 ${Math.round((p.champWins / p.champGames) * 100)}%` : '<span class="bph-dim">没玩过</span>';
  const otp = p.champGames >= 5 ? '<span class="bph-tag" title="最近玩这个英雄很多">绝活</span>' : '';
  return `<tr><td>${head}</td><td class="${cls}"><b>${lv}</b></td>
    <td><span class="${wrClass(p.wr)}">${pct(p.wr)}</span><div class="bph-sub2">${p.games} 局${p.mayhem ? `（海克斯 ${p.mayhem}）` : ''}</div></td>
    <td>${p.kda.toFixed(1)}<div class="bph-sub2">${Math.round(p.dpm)}/分</div></td>
    <td>${champ}${otp}</td><td>${recentDots(p.recent)}</td></tr>`;
}

/** 一方平均实力（收缩胜率的平均）。 */
export function teamPower(list) {
  const ok = (list ?? []).filter((p) => p.status === 'done' && p.games > 0);
  if (!ok.length) return null;
  return { wr: ok.reduce((s, p) => s + p.wrAdj, 0) / ok.length, n: ok.length };
}

function renderTeam(idx, title, list) {
  if (!list?.length) return '';
  const pw = teamPower(list);
  return `<div class="bph-h">${title}${pw ? ` <span class="bph-dim">平均 ${pct(pw.wr)}</span>` : ''}</div>
    <table class="bph-ptable"><tr class="bph-dim"><td>玩家</td><td>实力</td><td>胜率</td><td>KDA</td><td>本英雄</td><td>最近 10 局</td></tr>
    ${list.map((p) => playerRow(idx, p)).join('')}</table>`;
}

function renderStrength(idx, aram) {
  if (!aram) return '<div class="bph-empty">进入大乱斗选人后自动读取队友战绩，进入游戏后读取对面的</div>';
  let html = renderTeam(idx, '我方', aram.allies);
  if (aram.enemies?.length) {
    html += renderTeam(idx, '敌方', aram.enemies);
    const a = teamPower(aram.allies);
    const e = teamPower(aram.enemies);
    if (a && e) {
      const d = a.wr - e.wr;
      const word = Math.abs(d) < 0.01 ? '两边差不多' : d > 0 ? `我方略强（${signedPct(d)}）` : `敌方略强（${signedPct(d)}）`;
      html += `<div class="bph-row">实力对比：<b class="${d > 0.01 ? 'good' : d < -0.01 ? 'bad' : ''}">${word}</b> <span class="bph-dim">（按各人最近大乱斗胜率，局数少的向 50% 收缩）</span></div>`;
    }
  } else if (aram.phase === 'select') {
    html += '<div class="bph-dim">敌方要进游戏（加载界面）后才看得到</div>';
  }
  return html;
}

function renderOffers(ingame, augById, picks) {
  if (!ingame || ingame.state === 'off') return '';
  const state = {
    starting: '准备识别…', watching: '正在识别海克斯三选一（快到给海克斯的等级时每秒看一次）',
    blind: ingame.error, error: ingame.error,
  }[ingame.state] ?? '';
  let html = `<div class="bph-sub2 ${['blind', 'error'].includes(ingame.state) ? 'bph-warn' : ''}">局内识别：${esc(state)}</div>`;
  const offers = ingame.offers ?? [];
  const last = offers.length ? offers : (ingame.history ?? []).at(-1) ?? [];
  if (!last.length) return html;
  html += `<div class="bph-h">${offers.length ? `现在的${last.length === 4 ? '四' : '三'}选一` : '上一次的三选一'}</div><div class="bph-offers">`;
  for (const o of last) {
    const a = augById[o.id] ?? { ...o, score: o.wr };
    const picked = picks.has(o.id);
    html += `<div class="bph-offer ${o.best ? 'best' : ''}">
      <div>${augIcon(a, 28)}<b>${esc(o.name)}</b></div>
      <div>${o.best ? '<span class="bph-tier t0">★ 推荐</span> ' : `第 ${o.rank} `}${augBadge(a)}</div>
      <div class="bph-sub2">${esc(plainTip(a.tip)).slice(0, 80)}</div>
      <button data-act="aram-pick" data-id="${o.id}" class="${picked ? 'on' : ''}">${picked ? '✓ 已选' : '我选了这个'}</button></div>`;
  }
  return `${html}</div>`;
}

function augRow(a, picked) {
  const games = a.games ? ` · ${a.games.toLocaleString()} 局` : '';
  return `<li class="${picked ? 'bph-picked' : ''}"><button class="bph-link" data-act="aram-pick" data-id="${a.id}" title="${esc(plainTip(a.tip))}">
    ${augIcon(a)}<span class="bph-aname">${esc(a.name)}</span></button> ${augBadge(a)}
    <span class="bph-dim">${games}</span>${picked ? ' <span class="bph-tag">已选</span>' : ''}</li>`;
}

function renderAugments(st, champ, picks) {
  const aug = st.augs[champ];
  if (!aug || aug.status === 'loading') return '<div class="bph-empty">正在读取海克斯数据…</div>';
  if (aug.status === 'error') return `<div class="bph-warn">海克斯数据读取失败：${esc(aug.error)} <button data-act="aram-aug-retry">重试</button></div>`;
  const shown = searchAugments(aug.data.augments ?? [], st.search);
  let html = `<input class="bph-search" data-act="aram-search" placeholder="搜海克斯名字或效果（如 暴击、护盾）" value="${esc(st.search)}">`;
  html += '<div class="bph-sub2">点海克斯标记"已选"，出装会跟着调整；鼠标停在名字上看说明。'
    + (aug.data.source === 'cn' ? '百分比是国服胜率（局数少的向英雄平均收缩），后面是比这个英雄平均高 / 低多少；同一次给的卡稀有度相同，看同一组里的排名' : '国服数据暂时拿不到，显示 OP.GG 全球评级')
    + '</div>';
  for (const g of groupByRarity(shown)) {
    const good = g.list.filter(hasData);
    const none = g.list.filter((a) => !hasData(a));
    const label = RARITY[g.rarity]?.[0] ?? '其他';
    html += `<details class="bph-sec" open><summary class="bph-h2"><span class="bph-rar ${RARITY[g.rarity]?.[1] ?? ''}">${label}</span> <span class="bph-dim">${good.length} 个</span></summary>
      <ol class="bph-list bph-augs">${good.map((a) => augRow(a, picks.has(a.id))).join('')}</ol>
      ${none.length ? `<details class="bph-sec"><summary class="bph-dim">没有数据的（${none.length}）</summary><ol class="bph-list bph-augs">${none.map((a) => augRow(a, picks.has(a.id))).join('')}</ol></details>` : ''}</details>`;
  }
  return html;
}

function buildRow(ver, items, r, extra = '') {
  const why = r.why?.length
    ? ` <span class="bph-tag" title="${esc(r.why.map((w) => `${items[w.item]?.name ?? w.item}：${w.aug === '敌方阵容' ? '' : `契合【${w.aug}】`}${w.tags.join('、')}`).join('\n'))}">${r.why.some((w) => w.aug === '敌方阵容') ? '针对敌方' : '契合海克斯'} ${signedPct(r.bonus)}</span>`
    : '';
  const low = r.low ? ' <span class="bph-warn">样本少</span>' : '';
  return `<div class="bph-brow">${r.ids.map((id) => itemIcon(ver, items, id)).join('')}
    <span class="bph-wr ${wrClass(r.wr)}">${pct(r.wr)}</span> <span class="bph-dim">${r.play.toLocaleString()} 局${extra}</span>${low}${why}</div>`;
}

function renderEnemy(idx, enemy) {
  if (!enemy) return '';
  const bits = [];
  bits.push(enemy.ap >= 0.6 ? '<b class="bad">法术伤害为主</b>，鞋子和防装优先魔抗' : enemy.ap <= 0.35 ? '<b class="bad">物理伤害为主</b>，鞋子和防装优先护甲' : '物理 / 法术伤害差不多');
  if (enemy.healers.length) bits.push(`治疗型：${enemy.healers.map((id) => champIcon(idx, id, 16)).join('')}${enemy.healers.length >= 2 ? ' <b class="bad">建议带重伤</b>' : ''}`);
  return `<div class="bph-advice">敌方阵容：${bits.join(' · ')}</div>`;
}

function renderDestiny(ver, items, build, picks) {
  if (!picks.has(3081) || !build?.destiny?.length) return '';
  return `<div class="bph-h2">命运之武器 · 首件传说装备参考 <span class="bph-dim">国服持有这个海克斯的对局</span></div>`
    + build.destiny.map((d) => `<div class="bph-brow">${itemIcon(ver, items, d.item)}${esc(d.name)} ${d.style && d.style !== '不拆' ? `<span class="bph-tag">${esc(d.style)}</span>` : ''}
      <span class="bph-wr ${wrClass(d.play ? d.win / d.play : null)}">${pct(d.play ? d.win / d.play : null)}</span> <span class="bph-dim">${d.play.toLocaleString()} 局</span>${d.low ? ' <span class="bph-warn">样本少</span>' : ''}</div>`).join('');
}

function renderBuild(st, idx, champ, augs, enemy, picks, inSelect) {
  const b = st.builds[champ];
  if (!b || b.status === 'loading' || !st.items) return '<div class="bph-empty">正在读取出装…</div>';
  if (b.status === 'error') return `<div class="bph-warn">出装读取失败：${esc(b.error)}</div>`;
  const build = b.data;
  const items = mergeItems(st.items, build.itemMeta);
  const adj = adjustBuild(build, augs, items, enemy);
  const ver = idx.version;
  const src = build.source === 'cn' ? '国服' : 'OP.GG 全球';
  let html = `<div class="bph-sub2">${esc(champName(idx, champ))} ${src}大乱斗胜率 ${pct(build.wr)}（${build.play.toLocaleString()} 局）`;
  html += augs.length ? ` · 已按 ${augs.map((a) => `【${esc(a.name)}】`).join('')} 调整排序` : ' · 选了海克斯后会按它调整排序';
  if (b.pending) html += ' · <span class="bph-dim">腾讯数据（鞋子 / 加点）读取中…</span>';
  html += '</div>';
  if (inSelect) {
    html += `<label class="bph-sub2"><input type="checkbox" data-act="aram-itemset" ${st.itemsetOn ? 'checked' : ''}> 写入游戏内商店（进游戏按 P 能看到「BP助手」装备方案，只替换 BP助手 自己的那一套）</label>`;
    if (st.itemsetMsg) html += ` <span class="bph-dim">${esc(st.itemsetMsg)}</span>`;
  }
  html += renderEnemy(idx, enemy);
  html += renderDestiny(ver, items, build, picks);
  html += `<div class="bph-h2">核心三件</div>${adj.core.map((r) => buildRow(ver, items, r)).join('') || '<div class="bph-dim">没有数据</div>'}`;
  html += `${sectionTitle(build, 'boots', '鞋子')}${adj.boots.map((r) => buildRow(ver, items, r)).join('') || '<div class="bph-dim">没有数据</div>'}`;
  html += `<div class="bph-h2">后续可选</div><div class="bph-grid">${adj.items.map((r) => buildRow(ver, items, r)).join('')}</div>`;
  if (adj.starter.length) html += `${sectionTitle(build, 'starter', '出门装')}${buildRow(ver, items, adj.starter[0])}`;
  const rune = build.runes[0];
  if (rune && st.runes) {
    const rn = (id) => st.runes[id];
    const ic = (id, size = 20) => (rn(id) ? `<img class="bph-ic" width="${size}" height="${size}" src="${DDRAGON}/cdn/img/${esc(rn(id).icon)}" title="${esc(rn(id).name)}" alt="">` : '');
    html += `<div class="bph-h2">符文 <span class="bph-dim">OP.GG · ${pct(rune.win / rune.play)} · ${rune.play.toLocaleString()} 局</span></div>
      <div class="bph-brow">${(rune.primary_rune_ids ?? []).map((id, i) => ic(id, i === 0 ? 26 : 20)).join('')}<span class="bph-gap"></span>${(rune.secondary_rune_ids ?? []).map((id) => ic(id)).join('')}
      <span class="bph-dim">${esc(rn(rune.primary_rune_ids?.[0])?.name ?? '')}</span></div>`;
  }
  const sp = build.spells[0];
  if (sp && st.spells) {
    html += `<div class="bph-h2">召唤师技能 <span class="bph-dim">OP.GG</span></div><div class="bph-brow">${sp.ids.map((id) => {
      const s = st.spells[id];
      return s ? `<img class="bph-ic" width="20" height="20" src="${DDRAGON}/cdn/${esc(ver)}/img/spell/${esc(s.img)}" title="${esc(s.name)}" alt="">${esc(s.name)} ` : '';
    }).join('')}<span class="bph-dim">${pct(sp.win / sp.play)}</span></div>`;
  }
  const m = build.masteries[0];
  const sk = build.skills[0];
  if (m || sk) {
    html += `${sectionTitle(build, 'masteries', '加点')}<div class="bph-row">${m ? `主升 <b>${m.ids.join(' > ')}</b>` : ''}${sk ? ` <span class="bph-dim">前 15 级：${sk.order.join(' ')}</span>` : ''}</div>`;
  }
  if (build.source === 'cn') html += `<div class="bph-sub2 bph-dim">国服数据：${esc(st.cnMeta?.attribution ?? '海克斯大乱斗统计数据（github.com/czgreat/aramhex-data），CC BY-NC 4.0')}${st.cnMeta?.patch ? ` · ${esc(st.cnMeta.patch)} 版本 ${(st.cnMeta.matches ?? 0).toLocaleString()} 局${st.cnMeta.snapshot ? `，截至 ${esc(String(st.cnMeta.snapshot).slice(0, 10))}` : ''}（随 BP 助手版本更新）` : ''}；鞋子 / 出门装 / 加点 / 配合来自腾讯官方数据（实时）</div>`;
  return html;
}

// ───────────────────────── 页面（状态 + 数据加载） ─────────────────────────

const memo = new Map();
function cached(key, fn) {
  if (!memo.has(key)) {
    const p = fn();
    memo.set(key, p);
    p.catch(() => memo.delete(key));
  }
  return memo.get(key);
}
async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

/** 是不是嚎哭深渊（大乱斗）的选人 / 对局。 */
export function isAramView({ session, aram, game }) {
  if (game?.mapId === 12) return true;
  if (session) return !!session.benchEnabled || aram?.queue?.mapId === 12;
  return false;
}

const ITEMSET_KEY = 'bph-itemset';
const storage = () => (typeof globalThis.localStorage?.getItem === 'function' ? globalThis.localStorage : null);

/**
 * 大乱斗页。proxy：本地服务地址；onChange：数据到了需要重绘时调用；onJob：给客户端插件排任务（写装备方案）。
 * render(view) 里 view = { idx, session, aram, game, ingame }（app.js 的轮询结果）。
 */
export function createAramPage({ proxy = '', onChange = () => {}, onJob = () => {} } = {}) {
  const st = {
    table: null, cn: null, cnMeta: null, info: null, items: null, runes: null, spells: null,
    builds: {}, augs: {}, picks: {}, search: '', focus: 0, focusFor: '', error: '',
    itemsetOn: storage()?.getItem(ITEMSET_KEY) !== 'off', itemsetSig: '', itemsetMsg: '',
  };
  const load = (key, fn, assign, optional = false) => cached(key, fn).then((v) => { assign(v); onChange(); }, (e) => {
    if (!optional) st.error = e?.message ?? String(e);
    onChange();
  });

  function ensureBase(idx) {
    if (!idx) return;
    if (!st.table) load('table', () => getJson(`${OPGG}/aram`).then(parseTable), (v) => { st.table = v; });
    if (!st.cn) {
      load('cn', () => getJson(`${proxy}/mayhem/heroes`).then(parseCnHeroes), (v) => { st.cn = v; st.cnMeta = v.meta; }, true);
    }
    const ver = idx.version;
    if (!st.info) load(`info${ver}`, () => getJson(`${DDRAGON}/cdn/${ver}/data/zh_CN/champion.json`).then(parseChampInfo), (v) => { st.info = v; });
    if (!st.items) load(`items${ver}`, () => getJson(`${DDRAGON}/cdn/${ver}/data/zh_CN/item.json`).then(parseItems), (v) => { st.items = v; });
    if (!st.runes) load(`runes${ver}`, () => getJson(`${DDRAGON}/cdn/${ver}/data/zh_CN/runesReforged.json`).then(parseRunes), (v) => { st.runes = v; });
    if (!st.spells) load(`spells${ver}`, () => getJson(`${DDRAGON}/cdn/${ver}/data/zh_CN/summoner.json`).then(parseSpells), (v) => { st.spells = v; });
  }

  /** 出装：国服（本地服务）和 OP.GG 同时取，国服为主；腾讯那部分还在拉时过几秒再取。 */
  function loadBuild(champ) {
    st.builds[champ] = st.builds[champ] ?? { status: 'loading' };
    const cn = getJson(`${proxy}/mayhem/build?champ=${champ}`).catch(() => null);
    const op = cached(`opb${champ}`, () => getJson(`${OPGG}/aram/${champ}/none`).then(parseBuild)).catch(() => null);
    Promise.all([cn, op]).then(([c, o]) => {
      const data = combineBuild(c, o);
      st.builds[champ] = data ? { status: 'done', data, pending: !!c?.pending } : { status: 'error', error: '国服和 OP.GG 都没拿到出装数据' };
      if (c?.pending) setTimeout(() => loadBuild(champ), PENDING_RETRY_MS);
      onChange();
    });
  }

  function loadAugments(idx, champ) {
    st.augs[champ] = st.augs[champ] ?? { status: 'loading' };
    const slug = idx.byId[champ].alias.toLowerCase();
    getJson(`${proxy}/mayhem/augments?champ=${champ}&slug=${encodeURIComponent(slug)}`)
      .then((data) => {
        st.augs[champ] = { status: 'done', data };
        if (data.pending) setTimeout(() => loadAugments(idx, champ), PENDING_RETRY_MS);
      }, (e) => { st.augs[champ] = { status: 'error', error: e?.message ?? String(e) }; })
      .finally(onChange);
  }

  function ensureChamp(idx, champ, withAugments = true) {
    if (!champ || !idx?.byId[champ]) return;
    if (!st.builds[champ]) loadBuild(champ);
    if (withAugments && !st.augs[champ]) loadAugments(idx, champ);
  }

  /** 这一局（或这次选人）标记过的海克斯。 */
  const pickKey = (view) => (view.game?.gameId ? `g${view.game.gameId}` : 'select');
  const picksOf = (view) => new Set(st.picks[pickKey(view)] ?? []);

  /** 现在看的是哪个英雄：手动点过的 > 对局里我的英雄 > 选人时手上的。 */
  function currentChamp(view) {
    const key = view.game?.gameId ? `g${view.game.gameId}` : view.session ? 'select' : '';
    if (st.focusFor !== key) {
      st.focus = 0;
      st.focusFor = key;
    }
    if (st.focus) return st.focus;
    if (view.game?.championId) return view.game.championId;
    return pickCandidates(view.session).myChamp;
  }

  /** 选人时：我手上的英雄出装拿到后，写进游戏内商店（内容变了才写）。 */
  function syncItemSet(idx, view, champ) {
    if (!view.session || st.focus || !st.items) return;
    const b = st.builds[champ];
    if (b?.status !== 'done') return;
    if (!st.itemsetOn) return;
    const set = itemSetBlocks(adjustBuild(b.data, [], mergeItems(st.items, b.data.itemMeta), null), champName(idx, champ), st.items);
    if (!set) return;
    const sig = JSON.stringify([champ, set]);
    if (sig === st.itemsetSig) return;
    st.itemsetSig = sig;
    st.itemsetMsg = '已发给客户端';
    onJob({ type: 'itemset', champ, ...set });
  }

  function render(view) {
    const { idx, session, aram, ingame } = view;
    if (!idx) return '<div class="bph-empty">正在加载英雄数据…</div>';
    const job = view.jobs?.itemset;
    if (job && st.itemsetOn !== false) {
      st.itemsetMsg = { queued: '写入中…', running: '写入中…', done: job.removed ? '已删掉' : '已写入客户端', error: `写入失败：${job.error ?? ''}` }[job.status] ?? st.itemsetMsg;
    }
    ensureBase(idx);
    const champ = currentChamp(view);
    ensureChamp(idx, champ);
    let html = st.error ? `<div class="bph-warn">部分数据读取失败：${esc(st.error)}</div>` : '';
    const mode = aram?.queue?.mode === 'KIWI' || [2400].includes(aram?.queue?.id) ? '海克斯大乱斗' : '大乱斗';
    if (session) {
      const myChamps = (aram?.allies ?? []).find((p) => p.me)?.champs ?? {};
      const cands = pickCandidates(session).list;
      for (const c of cands) ensureChamp(idx, c.id, false); // 候选的"配合好的队友"在出装数据里
      const partners = Object.fromEntries(cands.map((c) => [c.id, st.builds[c.id]?.data?.partners ?? []]));
      const recs = st.table || st.cn ? rankPicks(session, { table: st.table, cn: st.cn, info: st.info, myChamps, partners }) : null;
      const src = st.cn ? '国服胜率' : 'OP.GG 全球胜率';
      html += `<div class="bph-h">选英雄 <span class="bph-dim">${mode} · 替补席 + 手上 + 队友的，按${src}、阵容和配合排</span></div>`;
      html += recs ? renderPicks(idx, recs) : '<div class="bph-empty">正在读取大乱斗胜率…</div>';
    }
    const picks = picksOf(view);
    const augData = st.augs[champ]?.data?.augments ?? [];
    const augById = Object.fromEntries(augData.map((a) => [a.id, a]));
    html += renderOffers(ingame, augById, picks);
    html += `<details class="bph-sec" open><summary class="bph-h">队友 / 对手实力</summary>${renderStrength(idx, aram)}</details>`;
    if (champ) {
      const chosen = [...picks].map((id) => augById[id]).filter(Boolean);
      const enemy = enemyProfile((aram?.enemies ?? []).map((p) => p.championId), st.table, st.info);
      const focusNote = st.focus ? ' <button data-act="aram-unfocus">回到我的英雄</button>' : '';
      html += `<details class="bph-sec" open><summary class="bph-h">${champIcon(idx, champ, 20)}${esc(champName(idx, champ))} 的出装${focusNote}</summary>${renderBuild(st, idx, champ, chosen, enemy, picks, !!session && !st.focus)}</details>`;
      html += `<details class="bph-sec" open><summary class="bph-h">${esc(champName(idx, champ))} 的海克斯</summary>${renderAugments(st, champ, picks)}</details>`;
      syncItemSet(idx, view, champ);
    } else if (!session) {
      html += '<div class="bph-empty">进入大乱斗选人或对局后，这里显示推荐英雄、海克斯和出装</div>';
    }
    return html;
  }

  /** 点击：处理了返回 true。 */
  function click(t, view) {
    const act = t.dataset.act;
    if (act === 'aram-pick') {
      const key = pickKey(view);
      const set = new Set(st.picks[key] ?? []);
      const id = Number(t.dataset.id);
      if (set.has(id)) set.delete(id);
      else set.add(id);
      st.picks[key] = [...set];
      return true;
    }
    if (act === 'aram-focus') {
      st.focus = Number(t.dataset.id) || 0;
      return true;
    }
    if (act === 'aram-unfocus') {
      st.focus = 0;
      return true;
    }
    if (act === 'aram-aug-retry') {
      const champ = currentChamp(view);
      delete st.augs[champ];
      return true;
    }
    return false;
  }

  /** 输入框 / 勾选框：处理了返回 true。 */
  function input(t) {
    if (t.dataset.act === 'aram-search') {
      st.search = t.value;
      return true;
    }
    if (t.dataset.act === 'aram-itemset') {
      st.itemsetOn = !!t.checked;
      storage()?.setItem(ITEMSET_KEY, st.itemsetOn ? 'on' : 'off');
      st.itemsetSig = '';
      st.itemsetMsg = st.itemsetOn ? '' : '已从客户端删掉 BP助手 的装备方案';
      if (!st.itemsetOn) onJob({ type: 'itemset', remove: true });
      return true;
    }
    return false;
  }

  return { st, render, click, input };
}

export const CSS = `
#bph-root .bph-advice{background:#1e2328;border-left:3px solid #c8aa6e;padding:4px 6px;margin:4px 0;color:#f0e6d2}
#bph-root .bph-cur{background:rgba(200,170,110,.08)}
#bph-root .bph-link{background:none;border:none;padding:0;color:inherit;cursor:pointer;font:inherit;text-align:left}
#bph-root .bph-link:hover .bph-name,#bph-root .bph-link:hover .bph-aname{text-decoration:underline}
#bph-root .bph-src{font-size:10px;padding:0 3px;border-radius:2px;margin-left:4px;border:1px solid #5b5a56;color:#a09b8c}
#bph-root .bph-src-bench{border-color:#0ac8b9;color:#0ac8b9}
#bph-root .bph-src-ally{border-color:#cdbe91;color:#cdbe91}
#bph-root .bph-tag-bad{border-color:#e74c3c;color:#e74c3c}
#bph-root .bph-ptable{width:100%;border-collapse:collapse}
#bph-root .bph-ptable td{padding:2px 3px;vertical-align:middle;border-bottom:1px solid #1e2328}
#bph-root .bph-pname{display:inline-block;max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle}
#bph-root .bph-dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:1px}
#bph-root .bph-dot.w{background:#5bbd72}
#bph-root .bph-dot.l{background:#e74c3c}
#bph-root .bph-tier{display:inline-block;font-size:10px;line-height:14px;padding:0 4px;border-radius:2px;font-weight:bold;background:#3c3c41;color:#f0e6d2}
#bph-root .bph-tier.t0,#bph-root .bph-tier.tx-s{background:#c8aa6e;color:#010a13}
#bph-root .bph-tier.t1,#bph-root .bph-tier.tx-a{background:#0ac8b9;color:#010a13}
#bph-root .bph-tier.t2,#bph-root .bph-tier.tx-b{background:#1e6e64}
#bph-root .bph-tier.low{background:none;border:1px solid #3c3c41;color:#a09b8c;font-weight:normal}
#bph-root .bph-aug-ic{border:1px solid #3c3c41}
#bph-root .bph-aug-ic.silver{border-color:#a7b4bd}
#bph-root .bph-aug-ic.gold{border-color:#c8aa6e}
#bph-root .bph-aug-ic.prism{border-color:#c77dff}
#bph-root .bph-rar{font-weight:bold}
#bph-root .bph-rar.silver{color:#a7b4bd}
#bph-root .bph-rar.gold{color:#c8aa6e}
#bph-root .bph-rar.prism{color:#c77dff}
#bph-root .bph-augs li{margin:2px 0}
#bph-root .bph-picked{background:rgba(91,189,114,.12)}
#bph-root .bph-search{width:100%;background:#010a13;color:#f0e6d2;border:1px solid #785a28;padding:3px 6px;margin:4px 0}
#bph-root .bph-offers{display:flex;gap:6px}
#bph-root .bph-offer{flex:1;background:#1e2328;border:1px solid #3c3c41;padding:5px;display:flex;flex-direction:column;gap:3px}
#bph-root .bph-offer.best{border-color:#c8aa6e;box-shadow:0 0 6px rgba(200,170,110,.5)}
#bph-root .bph-offer button.on{border-color:#5bbd72;color:#5bbd72}
#bph-root .bph-h2{color:#cdbe91;margin:6px 0 2px}
#bph-root .bph-brow{margin:2px 0;display:flex;align-items:center;flex-wrap:wrap;gap:2px}
#bph-root .bph-gap{display:inline-block;width:8px}
#bph-root .bph-sec>summary{cursor:pointer}
`;
