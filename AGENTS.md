# AGENTS.md · 本仓库的施工守则

> 给在本仓库工作的 AI agent。人类也建议读。
> 与本文件冲突时：**用户当面的直接要求 > 本文件 > 全局规范**。

---

## 一、先搞清楚三件事

1. **代码在哪**：`_research/wickes1/`（fork 自 wickes1/chromium-bookmarks-mcp，MIT）。根目录只放文档与脚本。
2. **现在造到哪**：跑 `node scripts/status.mjs`，别猜，别信任何文档里的进度表。
3. **接着干什么**：读 [HANDOFF.md](HANDOFF.md) 第五节「下一步」。

---

## 二、九条硬规矩（不可协商）

### 规矩 1｜所有写入必须走计划

不存在"直接改书签"的对外接口。新增写能力时，只能：
- 在 `apps/mcp-server/src/plan/schema.ts` 里加 op 类型，或
- 复用已有的 `bookmark_plan` 通道

**绝不允许**在 `stdio-proxy.ts` 里重新注册 `bookmark_create` / `move` / `update` / `delete` / `batch_*` 这类直写工具。那会在撤销能力上撕开一个口子，而撤销是本品类的立身之本。

> 自检脚本会检查这条：`scripts/status.mjs` 的「写入只走计划」一项。

**补充：`plan` 的 schema 是落盘契约，不是内部实现。**
`~/.cache/chromium-bookmarks-mcp/undo.json` 里存的就是 `Op[]`。改 op 结构而不做兼容，
旧撤销记录就**回放不了**——用户点了"撤销"却回不去，这是产品的地基。

所以：新增 op 类型可以，**改已有 op 的字段必须考虑旧记录**（迁移、或给 op 加 `v` 字段、或在读不到时明确报错而不是静默跳过）。

### 规矩 2｜测试：既不许破，也不许不加

基线是 **186 通过 / 0 失败**。其中 134 个来自 upstream，是地基。改扩展层之前先跑一遍，改完再跑一遍。

**新增能力必须带测试**——不需要很多，但要有能证明它真的工作的那一条。
这个项目的 186 个测试不是攒出来的，是每一步"先让它可验证"攒出来的。

**如果为了新功能让老测试变红，先停下来想为什么。**

### 规矩 3｜改完两侧都要重建，扩展还要人重载

`apps/extension/.output/` 和 `apps/mcp-server/dist/` **都是构建产物**，改了源码不 `build` 就等于没改。

**只重建扩展、忘了服务端**是实际发生过的错误，两边都要跑。

扩展还有第二层：它是加载式安装，**重建了不重载，测的还是旧代码**。
这个假象踩过：MCP 侧工具都注册好了，一调用却回 `Unknown tool`——浏览器里跑的是旧 bundle。

顺序永远是：**改 → 两侧 `bun run build` → 让人在 `edge://extensions` 重载 → 再验证**。

### 规矩 4｜本地优先是承诺，不是口号

除 `127.0.0.1` 之外不得引入任何网络请求。不接 LLM API、不上报遥测、不请求远程配置。

做死链检测这类需要外网的功能时，交给 agent 的联网能力，不要塞进插件——那会同时扩大权限面和安全风险。

**补充：存下来的东西也算隐私。** 书签 URL 里常有凭据（`?stok=…`、`?token=…`、会话 ID），
而 `inbox` 和审计记录会把 URL 持久化到 `chrome.storage`。

所以：**持久化日志尽量只存 host 与标题，不存完整 URL**；确需存时先脱敏查询串。
"不发出去"只是一半，"不乱存"是另一半。

### 规矩 5｜宁可不动，不可乱放

分类规则里 **空 `when` 必须被拒绝**：一条空规则会吞掉所有新书签，是最危险的单点故障。

同理：
- 非法正则 → 判为不匹配，不报错、不猜
- 已经在体系内的书签 → 不动
- 计划执行期间产生的节点 → 不被规则二次搬运

现在这套是"可逆性决定一切"的模型。**任何让操作变得不可逆的改动，都需要重新论证。**

### 规矩 6｜进度不手写

- 进度 → `node scripts/status.mjs`（测出来的）
- 决策与验收 → `docs/第N步施工记录.md`（只追加，不改旧条目）
- 交接 → `HANDOFF.md`（快照，会过期，标注日期）

**不要**在 `DESIGN.md` 或 `HANDOFF.md` 里维护"当前进度表"——历史教训：`DESIGN.md` 里那张表漂过一次，跟实际执行对不上，直到用户问才发现。

### 规矩 7｜用户说「交接」= 执行交接协议

听到「**交接**」「**做一次交接**」「**交接一下**」，**不要**直接开始写文档，先读
[docs/交接协议.md](docs/交接协议.md) 并严格照做。

要点（完整版看协议）：

1. **先自己复核**（跑 `status.mjs` 与 e2e），**不采信上一版 HANDOFF 的结论**
2. 旧版必须先归档到 `docs/handoff/HANDOFF-<日期>-<阶段>.md`
3. `HANDOFF.md` **整体重写**，不许追加；只允许协议里那七个小节，**不许新增**
4. 每节有行数预算，超了删旧留结论；全文 ≤130 行
5. 复核证据追加进 `docs/交接记录.md`（那里只追加，不改历史）
6. 收尾必须跑 `node scripts/handoff-check.mjs`，不过不算交接完成

> 判别口诀：**要"现在"看 STATUS，要"接上"看 HANDOFF，要"追溯"看交接记录。**

### 规矩 8｜接口铁律：有界、事件驱动、权限最小

新增任何 MCP 工具或浏览器能力，先过这三关：

**① 输出必须有界。** 参照 [DESIGN.md](DESIGN.md) §4：列表一律带 `{items, total, nextCursor, truncated}`，
默认 limit 小、超限显式截断。**一个能吐全量书签的工具，等于让 agent 自己把上下文撑爆。**

**② 只能事件驱动。** MV3 服务工作者会在 30 秒空闲后休眠。`setInterval` 轮询、常驻心跳、
"后台定时扫描"这类设计在扩展里会静默失效——现在代码里一个都没有，**别做第一个**。
需要被动响应就用事件（`chrome.bookmarks.onCreated` 这类），需要定时就用 `chrome.alarms`。

**③ 权限最小化，且要论证。** 新增 manifest 权限必须在提交说明里写清"为什么非它不可"。
`storage` 那次就是教训：少了它，读静默退回默认值、写抛错，**功能看着都对，什么都没存**。

### 规矩 9｜跑 e2e 前先备份，跑完必须清理

`plan-e2e.mjs` 和 `rules-e2e.mjs` 跑的是**用户的真实收藏夹**，不是测试库。

- 动手前先 `bookmark_export_html` 备份到 `_backups/`
- 脚本里造的数据**必须自带清理**，且清理本身也要走 `bookmark_plan`（这样连清理都可撤销）
- 中途失败会留垃圾——**失败了先清场再排查**，别在脏数据上继续测

**不要在用户的真实书签上做实验。** 需要实验就先备份，或者先导出一份到文件模式里试。

---

## 三、命令速查

```powershell
$BUN = 'C:\Users\11236\AppData\Roaming\npm\node_modules\bun\bin\bun.exe'   # 必须用绝对路径，见 docs/坑.md 的 P4
cd D:\TRAE_Project\浏览器插件\_research\wickes1

& $BUN test                                              # 应 186 pass / 0 fail
& $BUN x tsc -p apps/mcp-server/tsconfig.json --noEmit
& $BUN x tsc -p apps/extension/tsconfig.json --noEmit

cd apps\extension; & $BUN run build                      # -> .output/chrome-mv3
cd ..\mcp-server;  & $BUN run build                      # -> dist/index.js
```

验证脚本（在项目根）：

```powershell
$env:BUN_EXE = $BUN
$SRV = 'D:\TRAE_Project\浏览器插件\_research\wickes1\apps\mcp-server\dist\index.js'

node scripts\status.mjs --write        # 自检 + 刷新 STATUS.md
node _research\plan-e2e.mjs  $SRV      # B 步：非法计划被拒 + 撤销复原（应 12/12）
node _research\rules-e2e.mjs $SRV      # C 步：规则 + 新收藏自动归位（应 15/15）
```

---

## 四、改完之后的验证阶梯

按顺序走，**任一环失败就停在那**，不要往下走再回来补：

```
1. bun test              全部绿
2. tsc --noEmit          两个包都干净
3. build（两侧都跑）       产物时间戳变新
4. status.mjs            全部通过
5. e2e 脚本              断言全过
6. 给人一句话            改了什么、验证了什么、还差什么
```

第 6 步别省。**没交代清楚的改动，等于没做完。**

---

## 五、目录约定

```
_research/wickes1/                 代码本体（fork）
  apps/mcp-server/src/plan/        ★ 计划与撤销引擎（B 步的产物）
  apps/extension/.../rules/        ★ 分类规则引擎（C 步的产物）
  apps/extension/.../handlers/     工具处理函数
docs/坑.md                         坑的全量清单（只增不减，编号不复用）
docs/交接协议.md                    交接流程手册
docs/交接记录.md                    每次交接验了什么（只追加）
docs/handoff/                      已归档的历史交接快照
docs/B步施工记录.md · C步施工记录.md  各步决策与验收证据
scripts/status.mjs                 进度自检 → 生成 STATUS.md
scripts/handoff-check.mjs          交接文档自检
_backups/                          改动前的书签备份（HTML）
_analysis/                         早期对用户导出文件的分析脚本与产物
```

**`_research/` 这个名字是本项目最大的临时债**：开源前应把 fork 上移为仓库根，`_research/` 只留分析产物。迁移时注意保留 `docs/` 的链接。

---

## 六、动手前必读

坑的全量清单在 **[docs/坑.md](docs/坑.md)**（P1–P11）。

它不在本文件里展开，也不在 HANDOFF 里展开——因为**清单会变，抄一份就会漂一份**。
这个文件只放"不动的规矩"，会变的清单放它自己的家。

> 判别：**规矩**（长期不变）→ AGENTS.md ｜ **坑**（只增不减）→ docs/坑.md ｜ **现状**（随时变）→ STATUS.md ｜ **交接**（每次重写）→ HANDOFF.md