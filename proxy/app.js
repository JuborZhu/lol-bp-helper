// BP 助手独立窗口：选人数据由客户端插件经本地服务转发，计算与渲染复用插件本身的代码。
import * as P from '/plugin.js';
import * as A from '/aram.js';

const TIER_KEYS = ['emerald_plus', 'diamond_plus', 'master_plus', 'platinum_plus', 'all'];
const EXTRA_CSS = `
html,body{margin:0;background:#010a13}
#bph-root{height:100vh}
#bph-root #bph-status{margin-left:auto}
#bph-root,#bph-root *{box-sizing:border-box}
#bph-root .bph-sub2{overflow-wrap:anywhere}
`;

const app = {
  tab: 'rec',
  idx: null,
  analysis: null,
  error: '',
  loading: false,
  session: null,
  signature: '',
  posOverride: '',
  enemyPos: {}, // 手动指定的敌方分路 { 英雄 id → 位置 }，每局选人重置
  pool: {},
  tier: 'emerald_plus',
  seq: 0,
  pluginAgo: undefined,
  scout: null,
  scoutSig: 'null',
  // 自我分析页
  self: {
    me: null, history: null, jobs: {}, pos: '', ranked: false, champ: 0,
    kr: {}, bench: {}, recs: null, items: null, keystones: null, closed: {},
  },
  jobsSig: '{}',
  // 大乱斗页：插件给的队友 / 对手实力、对局，本地服务识别出的局内三选一
  aram: null,
  game: null,
  ingame: null,
  aramSig: '',
  wasAram: false,
};
// 大乱斗页给插件排的任务（写装备方案）直接发给本地服务，不经 queueJob（它会重绘，而这是在绘制中调用的）
const aramPage = A.createAramPage({
  proxy: location.origin,
  onChange: () => { if (app.tab === 'aram') render(); },
  onJob: (job) => { post('/jobs', job).catch(() => {}); },
});
const aramView = () => ({ idx: app.idx, session: app.session, aram: app.aram, game: app.game, ingame: app.ingame, jobs: app.self.jobs });
const $ = (sel) => document.querySelector(sel);

function statusText() {
  if (app.pluginAgo === undefined) return '连接本地服务中…';
  if (app.pluginAgo === null) return '英雄联盟客户端没打开（刚装好的话，需要重启一次客户端）';
  if (app.pluginAgo > 10) return '英雄联盟客户端没打开';
  if (!app.session && app.game?.mapId === 12) return '大乱斗对局中';
  if (!app.session && app.scout) return app.scout.status === 'loading' ? '游戏中 · 正在分析对手' : '游戏中 · 对手分析';
  return app.session ? '选人中 · 实时同步' : '已连接客户端 · 等待选人';
}

function renderStatus() {
  $('#bph-status').textContent = statusText();
}

function render() {
  // 正在操作下拉框 / 输入框时先不重绘（重绘会打断操作），等失焦后再画
  const active = document.activeElement;
  if (active && $('.bph-body').contains(active) && ['SELECT', 'INPUT'].includes(active.tagName) && app.tab === 'self') {
    app.renderPending = true;
    return;
  }
  app.renderPending = false;
  document.querySelectorAll('.bph-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === app.tab));
  renderStatus();
  const body = $('.bph-body');
  const top = body.scrollTop;
  // 大乱斗页的搜索框：重绘后把焦点和光标放回去
  const search = active?.dataset?.act === 'aram-search' ? [active.selectionStart, active.selectionEnd] : null;
  body.innerHTML = app.tab === 'aram' ? aramPage.render(aramView()) : P.renderBody(app);
  body.scrollTop = top;
  if (search) {
    const el = body.querySelector('[data-act="aram-search"]');
    el?.focus();
    el?.setSelectionRange(...search);
  }
}

const post = (url, data) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(data) });

function saveSettings() {
  post('/settings', { pool: app.pool, tier: app.tier }).catch(() => { /* 服务停了，下次修改再存 */ });
}

async function refresh() {
  if (!app.session) return;
  const seq = ++app.seq;
  app.loading = true;
  render();
  try {
    const opts = { pool: app.pool, tier: app.tier, posOverride: app.posOverride, enemyPos: app.enemyPos, proxy: location.origin };
    // 先用 OP.GG 数据立刻出结果，跨分路与全部英雄配合数据（慢）到了再刷新一次
    const quick = await P.analyze(app.session, { ...opts, skipCross: true });
    if (seq !== app.seq) return;
    app.analysis = quick;
    app.error = '';
    if (quick.pending) {
      render();
      const full = await P.analyze(app.session, opts);
      if (seq !== app.seq) return;
      app.analysis = full;
    }
  } catch (e) {
    if (seq !== app.seq) return;
    app.error = e?.message ?? String(e);
  }
  app.loading = false;
  render();
}

// ───────────────────────── 自我分析 ─────────────────────────

const storeGet = (key) => fetch(`/store?key=${encodeURIComponent(key)}`, { cache: 'no-store' }).then((r) => r.json());

async function loadHistory() {
  const me = app.self.me;
  if (!me?.key) return;
  try {
    const [history, goals] = await Promise.all([storeGet(me.key), storeGet(P.storeKey('goals', me.puuid)).catch(() => null)]);
    app.self.history = history;
    app.self.goals = Array.isArray(goals?.goals) ? goals.goals : [];
  } catch { /* 服务没响应，下次再取 */ }
  // 刚打完的一局：切到自我页、打开它的单局报告（选人中不打扰）
  const s = app.self;
  if (s.pendingReport && (s.history?.games ?? []).some((g) => g.id === s.pendingReport)) {
    s.reportId = s.pendingReport;
    s.closed.report = false;
    if (!app.session) app.tab = 'self';
    s.pendingReport = 0;
  }
  ensureSelfData();
  if (app.tab === 'self') render();
}

/** 选中的英雄变了：取韩服绝活数据、读已存的本服高分对局；第一次打开时取装备 / 符文资料。 */
function ensureSelfData() {
  const s = app.self;
  const { champ, champPos } = P.selfSelection(s);
  if (champ && !s.kr[champ]) loadKr(champ);
  const rg = P.reportGame(s);
  if (rg && !s.kr[rg.champ]) loadKr(rg.champ);
  const bk = `${champ}_${champPos}`;
  if (champ && champPos && !(bk in s.bench)) {
    s.bench[bk] = null;
    storeGet(P.storeKey('bench', champ, champPos)).then((b) => {
      s.bench[bk] = b;
      if (app.tab === 'self') render();
    }).catch(() => { delete s.bench[bk]; });
  }
  if (!s.items && app.idx) {
    s.items = {}; // 占位，避免重复请求
    Promise.all([P.getItems(app.idx.version), P.getKeystones(app.idx.version)]).then(([items, keystones]) => {
      Object.assign(s, { items, keystones });
      if (app.tab === 'self') render();
    }).catch(() => { s.items = null; });
  }
}

async function loadKr(champ) {
  app.self.kr[champ] = { status: 'loading' };
  try {
    const res = await fetch(`/kr?champ=${champ}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
    app.self.kr[champ] = { status: 'done', data };
  } catch (e) {
    app.self.kr[champ] = { status: 'error', error: e?.message ?? String(e) };
  }
  if (app.tab === 'self') render();
}

async function runRecs() {
  const s = app.self;
  // 没选位置时用筛选结果里打得最多的位置（和页面上默认显示的一致）
  const sel = P.selfSelection(s);
  const pos = s.recs?.pos || sel.pos || P.groupStats(sel.list, 'pos')[0]?.key || 'top';
  const games = (s.history?.games ?? []).slice(0, P.HISTORY_GAMES);
  const recs = { pos, status: 'loading', progress: null };
  s.recs = recs;
  render();
  try {
    recs.result = await P.practiceRecs(games, pos, {
      tier: app.tier,
      pool: app.pool,
      onProgress: (done, total) => {
        recs.progress = [done, total];
        if (app.tab === 'self' && s.recs === recs) render();
      },
    });
    recs.status = 'done';
  } catch (e) {
    Object.assign(recs, { status: 'error', error: e?.message ?? String(e) });
  }
  if (s.recs === recs) render();
}

function saveGoals() {
  const me = app.self.me;
  if (me?.puuid) post(`/store?key=${encodeURIComponent(P.storeKey('goals', me.puuid))}`, { goals: app.self.goals }).catch(() => {});
  render();
}

function addGoal(metric, target, pos) {
  const m = P.GOAL_METRICS[metric];
  const msg = $('#bph-goal-msg');
  if (!m || !Number.isFinite(target)) {
    if (msg) msg.textContent = '目标值要填数字';
    return;
  }
  if (m.fmt === 'pct' && target > 1) target /= 100; // 参团率按百分数填
  const goals = (app.self.goals ?? []).filter((g) => !(g.metric === metric && (g.pos ?? '') === pos));
  app.self.goals = [...goals, { metric, target, pos }];
  app.self.closed.goals = false;
  saveGoals();
}

// ───── 回放：第一次问要不要打开回放控制接口（自动跳到死前 15 秒要用） ─────

const REPLAY_ASK_KEY = 'bph-replay-ask';

async function startReplay(req) {
  const s = app.self;
  const api = await fetch('/replay-api').then((r) => r.json()).catch(() => null);
  if (api?.enabled) return queueReplay({ ...req, seek: true });
  if (api?.found?.length && localStorage.getItem(REPLAY_ASK_KEY) !== 'no') {
    s.replayPrompt = req;
    render();
    $('.bph-body').scrollTop = 0; // 询问和进度在页面最上面
    return null;
  }
  return queueReplay({ ...req, seek: false }); // 没找到 game.cfg，或之前选过"自己拖"
}

async function replayGo(seek) {
  const s = app.self;
  const req = s.replayPrompt;
  if (!req) return;
  s.replayPrompt = null;
  if (!seek) {
    localStorage.setItem(REPLAY_ASK_KEY, 'no');
    queueReplay({ ...req, seek: false });
    return;
  }
  const api = await post('/replay-api', { enable: true }).then((r) => r.json()).catch(() => null);
  queueReplay({ ...req, seek: !!api?.enabled });
}

function queueReplay(req) {
  app.self.replayReq = req;
  app.self.replayPrompt = null;
  queueJob({ type: 'replay', ...req });
  $('.bph-body').scrollTop = 0;
}

function queueJob(job) {
  app.self.jobs = { ...app.self.jobs, [job.type]: { status: 'queued', ...(job.gameId ? { gameId: job.gameId } : {}) } };
  render();
  post('/jobs', job).catch(() => {
    app.self.jobs[job.type] = { status: 'error', error: '本地服务没响应' };
    render();
  });
}

/** 任务进度变化：同步完成后重新读战绩，本服高分查找完成后读结果。 */
function onJobs(jobs) {
  const prev = app.self.jobs ?? {};
  app.self.jobs = jobs;
  const finished = (k) => jobs[k]?.status === 'done' && (prev[k]?.status !== 'done' || prev[k]?.at !== jobs[k]?.at);
  if (finished('history')) {
    const h = jobs.history;
    if (h.newGame && Date.now() - (h.at ?? 0) < 10 * 60000) app.self.pendingReport = h.newGame;
    loadHistory();
  }
  if (finished('bench')) {
    delete app.self.bench[`${jobs.bench.champ}_${jobs.bench.pos}`];
    ensureSelfData();
  }
}

// ───────────────────────── 轮询 ─────────────────────────

async function poll() {
  let data;
  try {
    data = await (await fetch('/session', { cache: 'no-store' })).json();
  } catch {
    $('#bph-status').textContent = '本地服务没响应（英雄联盟关了吗？）';
    return;
  }
  app.pluginAgo = data.pluginAgo;
  if (data.me?.key && data.me.key !== app.self.me?.key) {
    app.self.me = data.me;
    post('/store?key=last_me', data.me).catch(() => {});
    loadHistory();
  }
  const jobsSig = JSON.stringify([data.jobs ?? {}, data.replaySeek ?? null]);
  const jobsChanged = jobsSig !== app.jobsSig;
  if (jobsChanged) {
    app.jobsSig = jobsSig;
    app.self.replaySeek = data.replaySeek ?? null;
    onJobs(data.jobs ?? {});
  }
  // 大乱斗：进入大乱斗选人 / 对局时切到「大乱斗」页（识别时间戳不算变化，免得每次识别都重绘）
  const ingame = data.ingame ? { ...data.ingame, at: 0 } : null;
  const aramSig = JSON.stringify([data.aram ?? null, data.game ?? null, ingame]);
  const aramChanged = aramSig !== app.aramSig;
  if (aramChanged) {
    Object.assign(app, { aramSig, aram: data.aram ?? null, game: data.game ?? null, ingame: data.ingame ?? null });
  }
  const isAram = A.isAramView({ session: data.session, aram: data.aram, game: data.game });
  if (isAram && !app.wasAram && app.tab !== 'pool') app.tab = 'aram';
  app.wasAram = isAram;
  // 对手分析（加载界面）：新的一局切到「对手」页
  const scoutSig = JSON.stringify(data.scout ?? null);
  const scoutChanged = scoutSig !== app.scoutSig;
  if (scoutChanged) {
    if (data.scout && data.scout.gameId !== app.scout?.gameId && !['pool', 'self'].includes(app.tab)) app.tab = 'scout';
    app.scout = data.scout ?? null;
    app.scoutSig = scoutSig;
  }
  const session = data.session;
  if (!session) {
    if (app.session) {
      Object.assign(app, { session: null, signature: '', analysis: null, posOverride: '', enemyPos: {} });
      app.seq++;
      render();
    } else if (scoutChanged || (jobsChanged && ['self', 'aram'].includes(app.tab)) || (aramChanged && app.tab === 'aram') || app.renderPending) {
      render();
    } else {
      renderStatus(); // 只更新状态，避免打断英雄池输入
    }
    return;
  }
  app.session = session;
  const sig = P.sessionSignature(session);
  if (isAram) {
    // 大乱斗选人：没有分路和禁用，排位那套推荐不适用，只刷新大乱斗页
    const changed = sig !== app.signature || aramChanged;
    app.signature = sig;
    if (app.tab === 'aram' && (changed || app.renderPending)) render();
    else renderStatus();
    return;
  }
  if (sig !== app.signature) {
    app.signature = sig;
    if (app.tab === 'pool' || app.tab === 'self') app.tab = 'rec'; // 新的选人变化时切回推荐页
    refresh();
  } else if (app.renderPending) {
    render();
  } else {
    renderStatus();
  }
}

function addToPool(input) {
  const pos = input.dataset.pos;
  const champ = P.findChampion(app.idx, input.value);
  if (!champ) {
    const msg = $('#bph-pool-msg');
    if (msg) msg.textContent = `没找到「${input.value}」，换个叫法试试（中文名 / 称号 / 英文名）`;
    return;
  }
  const list = app.pool[pos] ?? [];
  if (!list.includes(champ.id)) app.pool = { ...app.pool, [pos]: [...list, champ.id] };
  saveSettings();
  render();
  document.querySelector(`input[data-act="add"][data-pos="${pos}"]`)?.focus();
  if (app.session) refresh();
}

function bindEvents() {
  const root = $('#bph-root');
  root.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    const s = app.self;
    if (app.tab === 'aram' && aramPage.click(t, aramView())) {
      render();
      return;
    }
    if (t.dataset.tab) {
      app.tab = t.dataset.tab;
      if (app.tab === 'self') ensureSelfData();
      render();
    } else if (t.dataset.act === 'rm') {
      const pos = t.dataset.pos;
      app.pool = { ...app.pool, [pos]: (app.pool[pos] ?? []).filter((id) => id !== Number(t.dataset.id)) };
      saveSettings();
      render();
      if (app.session) refresh();
    } else if (t.dataset.act === 'enemy-pos-reset') {
      app.enemyPos = {};
      refresh();
    } else if (t.dataset.act === 'self-sync') {
      queueJob({ type: 'history' });
    } else if (t.dataset.act === 'self-kr-retry') {
      loadKr(P.selfSelection(s).champ);
    } else if (t.dataset.act === 'self-bench') {
      const { champ, champPos } = P.selfSelection(s);
      if (champ && champPos) queueJob({ type: 'bench', champ, pos: champPos });
    } else if (t.dataset.act === 'self-rec-run') {
      runRecs();
    } else if (t.dataset.act === 'replay') {
      startReplay({ gameId: Number(t.dataset.game), t: Number(t.dataset.t), secs: Number(t.dataset.secs) || null });
    } else if (t.dataset.act === 'replay-go') {
      replayGo(t.dataset.seek === '1');
    } else if (t.dataset.act === 'replay-cancel') {
      s.replayPrompt = null;
      render();
    } else if (t.dataset.act === 'replay-dismiss') {
      s.replayReq = null;
      render();
    } else if (t.dataset.act === 'goal-add') {
      addGoal(t.dataset.metric, Number(t.dataset.target), t.dataset.pos ?? '');
    } else if (t.dataset.act === 'goal-new') {
      addGoal($('#bph-goal-metric').value, parseFloat($('#bph-goal-target').value), $('#bph-goal-pos').value);
    } else if (t.dataset.act === 'goal-rm') {
      s.goals = (s.goals ?? []).filter((_, i) => i !== Number(t.dataset.i));
      saveGoals();
    }
  });
  root.addEventListener('change', (e) => {
    const t = e.target;
    const s = app.self;
    const act = t.dataset.act;
    if (act === 'pos') {
      app.posOverride = t.value;
      refresh();
    } else if (act === 'enemy-pos') {
      app.enemyPos = P.setEnemyPos(app.enemyPos, t.dataset.pos, Number(t.value));
      refresh();
    } else if (act === 'tier') {
      app.tier = t.value;
      saveSettings();
      render();
      refresh();
    } else if (act === 'route-mine' || act === 'route-bench') {
      // 蓝色方、红色方各自选哪一局
      const k = act === 'route-mine' ? 'routeMine' : 'routeBench';
      s[k] = { ...(typeof s[k] === 'object' ? s[k] : {}), [t.dataset.side]: Number(t.value) || 0 };
      t.blur();
      render();
    } else if (act === 'self-report') {
      s.reportId = Number(t.value);
      t.blur();
      ensureSelfData();
      render();
    } else if (act === 'self-pos' || act === 'self-ranked' || act === 'self-champ' || act === 'self-rec-pos') {
      if (act === 'self-pos') s.pos = t.value;
      if (act === 'self-ranked') s.ranked = t.checked;
      if (act === 'self-champ') s.champ = Number(t.value);
      if (act === 'self-rec-pos') s.recs = t.value ? { pos: t.value } : null;
      t.blur();
      ensureSelfData();
      render();
    }
  });
  // 折叠 / 展开的状态记下来，重绘后保持
  root.addEventListener('toggle', (e) => {
    const sec = e.target.dataset?.sec;
    if (sec) app.self.closed[sec] = !e.target.open;
  }, true);
  root.addEventListener('focusout', () => {
    if (app.renderPending) setTimeout(() => app.renderPending && render(), 0);
  });
  root.addEventListener('input', (e) => {
    if (app.tab === 'aram' && aramPage.input(e.target)) render();
  });
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.dataset?.act === 'add') addToPool(e.target);
  });
}

async function main() {
  const style = document.createElement('style');
  style.textContent = P.CSS + A.CSS + EXTRA_CSS;
  document.head.appendChild(style);
  bindEvents();
  try {
    const [settings, idx, lastMe] = await Promise.all([
      fetch('/settings').then((r) => r.json()), P.getChampionIndex(), storeGet('last_me').catch(() => null),
    ]);
    app.idx = idx;
    app.tier = TIER_KEYS.includes(settings.tier) ? settings.tier : 'emerald_plus';
    if (settings.pool && typeof settings.pool === 'object') {
      app.pool = settings.pool;
    } else {
      app.pool = P.mergePool({}, P.DEFAULT_POOL, idx);
      saveSettings();
    }
    // 客户端没开时也能看上次同步的战绩
    if (lastMe?.key) {
      app.self.me = lastMe;
      loadHistory();
    }
  } catch (e) {
    app.error = `初始化失败：${e?.message ?? e}`;
  }
  render();
  await poll();
  setInterval(poll, 1000);
}

main();
