# LoL BP 助手

英雄联盟选人（BP）助手 + 对手分析 + 自我复盘。

由 **Jubor** 和 **Keven** 共同开发，**完全免费**。

国服、外服（澳服 / 美服 / 欧服 / 韩服等）都能用；客户端是英文也没关系，界面照样显示中文英雄名。

## 下载安装

1. 到 [Releases](https://github.com/JuborZhu/lol-bp-helper/releases/latest) 下载 `BP-Helper-JuborZhu-版本号.exe`（即 BP助手.exe），双击运行。
   - Windows 提示"已保护你的电脑"：点「更多信息」→「仍要运行」。
   - 杀毒软件（360 / 火绒等）拦截：选「允许」或「信任」。它会修改英雄联盟客户端的启动项来加载插件，容易被误报。
2. 电脑上没有 [Pengu Loader](https://github.com/PenguLoader/PenguLoader) 时会自动安装，Windows 弹窗问"是否允许修改设备"时点「是」。
3. 看到「安装完成」后重启一次英雄联盟客户端。

不需要另外装任何东西：Python 运行环境已经打包在 exe 里。更新时直接双击新版 exe；卸载在开始菜单 → BP 助手 → 卸载 BP 助手。

## 功能

**选人（推荐页）**
- 英雄池推荐 / 全部英雄推荐：对线胜率 + 对敌方其他路 + 和队友的配合，综合排序
- Ban 推荐、各路对位、敌方英雄的对抗技巧
- 对面分路推断错了可以手动改，推荐马上重算

**对手（加载界面）**
- 对面打野的开野方向、前期常去哪路、第一次抓人时间
- 对线选手前 14 分钟拿到击杀 / 被击杀的概率

**自我分析**（自动同步最近 60 局，每打完一局自动加进来）
- 单局报告：打完一局自动弹出，这局比你平时、比韩服绝活差在哪
- 目标追踪：定具体的小目标（如"10 分钟补刀 ≥ 65"），看每局有没有做到、是进步还是退步
- 需要提升的点：自动找出差距最大的地方
- 英雄深度对比：和 OP.GG 韩服排行榜前几名的绝活比补刀 / 经济 / 伤害 / 死亡 / 参团 / 视野 / 出装 / 符文；和对线对手的经济差、补刀差曲线
- 对比本服王者 / 宗师 / 大师玩家：经济补刀曲线、打野路线
- 打野路线图：小地图上看前 8 分钟每分钟的位置
- 死亡复盘：每次死亡是被抓、被单杀还是团战，点「▶ 回放」直接打开回放并跳到死前 15 秒
- 推荐练的英雄：按你实际遇到的对线和队友阵容，算哪些英雄最容易赢

## 安全说明

- 只读取客户端里本来就显示的信息，**不会**自动选人 / 禁用 / 锁定，不读取对局中的实时数据。
- 数据只在本机处理；本地服务只监听 `127.0.0.1`。
- 回放自动跳转需要在游戏配置 `game.cfg` 里打开 Riot 官方的回放控制接口（`EnableReplayApi=1`），第一次使用时会先询问，修改前自动备份原文件。

## 数据来源

- [OP.GG](https://www.op.gg/)：对位 / 配合统计；韩服绝活数据来自 OP.GG 官方 MCP 接口
- [LoLalytics](https://lolalytics.com/)：跨分路对抗数据
- [Riot Data Dragon](https://developer.riotgames.com/docs/lol#data-dragon)：英雄 / 装备 / 符文资料（中文）
- 英雄联盟客户端本地接口：选人会话、战绩、对局时间线、回放

## 开发

```
index.js                 Pengu Loader 插件 + 独立窗口的计算 / 渲染逻辑
proxy/lolalytics_proxy.py 本地服务（LoLalytics 代理、独立窗口、数据存储）
proxy/opgg.py            OP.GG MCP 客户端
proxy/replay.py          回放跳转
proxy/bp_helper_exe.py   exe 入口：安装器 / 窗口启动器 / 后台服务
build_exe.py             打包成单个 exe（PyInstaller，需本机装有 Pengu Loader，路径见 PENGU_SRC）
```

运行测试：

```
node --test test/plugin.test.mjs test/self.test.mjs   # 联网测试可用 BPH_OFFLINE=1 跳过
python -m pytest proxy/test
```

## 第三方组件

exe 内置 [Pengu Loader](https://github.com/PenguLoader/PenguLoader)（MIT 许可），许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 免责声明

本项目不是 Riot Games 官方产品，与 Riot Games 及其关联方无关，也未获其认可。League of Legends 及相关名称、标志是 Riot Games, Inc. 的商标或注册商标。使用第三方客户端插件的风险由使用者自行承担。
