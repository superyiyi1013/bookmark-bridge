# D 步施工记录：文件模式（不装扩展也能用）

> 日期：2026-12-03 ｜ 基线：`_research/wickes1`（MIT，fork 自 wickes1/chromium-bookmarks-mcp）
> 状态：**代码完成，测试全绿，CLI 级冒烟 10/10 通过**

---

## 一、这一步要解决什么

A/B/C 之后，这套东西只有一种用法：装扩展、开浏览器、接原生消息。想让人试一下，
得先装扩展——这是上手门槛，也是"本地优先、任何 agent"这条命题最后一块没兑现的承诺。

D 步把它补上：

> **给 agent 一份浏览器导出的 HTML，就能整理书签，产出新 HTML，全程不装扩展。**

顺带还有一个验证价值：如果"计划 → 应用 → 撤销"这套引擎真的和浏览器解耦，那换一个
后端（文件）应该不动引擎一行代码。D 步就是这条断言的实测。

## 二、关键设计决定

### ① 不重写引擎，换后端

计划的校验、执行、逆操作、diff、落盘全在 `plan/` 里，它们只依赖一个原语通道：

```ts
type CallTool = (name: string, args) => Promise<ToolCallResponse>
```

浏览器模式里这条通道走原生消息到扩展；文件模式里换成 `FileBackend` —— 一个内存树 +
HTML 持久化，实现**同名同语义**的原语：

`bookmark_get_tree / list / search / get / count / find_duplicates / export_html / create / move / update / delete / delete_folder`

结论：`plan/` 没有为文件模式改过一行。这既省了重复实现，也说明分层的判断是对的。

### ② 写入仍然只有一条路

文件模式的 MCP 工具面 = **读 8 个 + 计划 7 个**，原语（create/move/update/delete）**不注册**。
它们只被计划执行器调用，地位和浏览器模式里的扩展侧原语完全一样。

这条守的是 AGENTS 规矩 1：不存在"直写"的对外接口，撤销能力没有被开第二个口子。
`scripts/status.mjs` 的【文件模式 · 工具面】会检查读工具里有没有混进直写原语。

### ③ 导入文件只读，改的是工作副本

`--in` 是浏览器导出的 HTML，永远不动；所有变更写到 `--out`（默认同目录
`<名字>.organized.html`）。整理完把这个文件导回浏览器即可。

这样即便工具写坏了，原始导出还在；也避免了"整理到一半把唯一的导出覆盖了"。

### ④ id 必须持久化，外部改动必须能识别

导出格式里没有 id。文件模式自己发 id：根文件夹照 Chrome 习惯 `1..N`，其余 `n*`。

问题是计划里的 `move` / `delete` 都按 id 寻址，而撤销记录也存 id。所以：
- `state.json` 存节点表 + `nextId`，重开服务沿用同一套 id；
- 同时存 `htmlDigest`。如果工作副本被人手改过，指纹对不上 → 重新导入，**并清空
  `plans/` 与 `undo.json`**（旧 id 已经失效，留着比删掉更危险）。详见坑 P13。

### ⑤ 落盘是"整文件原子替换"，不是增量

每次原语变更后：渲染整棵树 → 写 `<out>.tmp` → `rename`。任何时刻中断都不会留下半个 HTML。
每次装载前把当前工作副本拷进 `<out>.bmstate/backup/`（最多留 5 份，内容相同不重复写）。

代价是单个大计划会重写 N 次文件；对几千条书签的规模完全够用，先简单，真慢了再优化。

### ⑥ 计划与撤销跟着文件走

`plan/store.ts` 原来把计划/撤销固定放在 `~/.cache/chromium-bookmarks-mcp`。文件模式加了
`setStoreDir()`：把这两样放进 `<工作副本>.bmstate/`，并让 `baseDir()` 在每次调用时求值。
不设时行为与原来完全一致（浏览器模式不受影响）。

## 三、刻意不做的（以及为什么）

| 不做 | 理由 |
|---|---|
| **规则引擎 / inbox** | 文件模式没有"新收藏进来"这个事件，规则没有触发点。扫存量其实是 C 步 `sweep` 的活，等 E 步再说 |
| **死链检测** | 需要联网。DESIGN §1 的本地优先承诺要求把联网能力留给 agent 自己 |
| **`bookmark_import_html`** | 在浏览器里它绕过计划（不可撤销）。文件模式不复制这个后门 |
| **taxonomy 持久化** | 当前文件模式的用法是"agent 直接出计划"，体系还不参与判断。等 E 步的一键流程再定 |
| **保留 favicon / ICON** | 多半是 data: URI，只会把状态文件撑大；浏览器导入后会自己重新抓 |

## 四、改了什么

### 新增

| 文件 | 作用 |
|---|---|
| `mcp-server/src/file/html.ts` | Netscape Bookmark HTML 解析 / 渲染（纯函数，零依赖） |
| `mcp-server/src/file/backend.ts` | 文件后端：内存树 + 同名原语 + 状态持久化 + 原子写回 + 自动备份 |
| `mcp-server/src/file/server.ts` | 文件模式 MCP 服务：读 8 + 计划 7 |
| `mcp-server/src/file-mode.ts` | CLI 入口（`--in / --out / --state`） |
| `mcp-server/src/file/html.test.ts` | 解析 / 渲染 / 实体 / 空夹，10 个测试 |
| `mcp-server/src/file/backend.test.ts` | 原语与持久化 / 外部改动 / 备份 / 重复项有界，10 个测试 |
| `mcp-server/src/file/file-mode.test.ts` | MCP 端到端：计划 → 应用 → 撤销，2 个测试 |
| `_research/file-mode-smoke.mjs` | CLI 级冒烟：真起进程、真走 stdio、10 项断言 |
| `_research/backup-now.mjs` | 跑真实书签 e2e 前的强制备份 |

### 修改

| 文件 | 改动 |
|---|---|
| `mcp-server/src/plan/store.ts` | 增加 `setStoreDir()`，路径改为按次求值（默认行为不变） |
| `mcp-server/package.json` | build 增加 `src/file-mode.ts`；bin 增加 `chromium-bookmarks-mcp-file` |
| `scripts/status.mjs` | 新增【文件模式】一组：产物 / 工具面 / 冒烟；"最新备份"改按 mtime 排序 |
| `docs/坑.md` | 新增 P13：手改工作副本会让旧 id 失效 |

## 五、验证证据（2026-12-03）

| 项 | 结果 |
|---|---|
| `bun test` | **245 通过 / 0 失败**（223 → +22） |
| 两侧 `tsc --noEmit` | clean |
| 两侧 `bun run build` | 扩展 38.47 kB；服务端 `dist/file-mode.js` 90.5 kB |
| `node scripts/status.mjs` | 全部通过（含【文件模式】3 项，冒烟 10/10） |
| `_research/file-mode-smoke.mjs` | **10 / 10**（工具面、只读导入、建计划不改文件、应用、撤销） |
| `plan-e2e.mjs`（真实书签） | **12 / 12**（验证 `store.ts` 改动没让浏览器模式回归） |
| `danger-e2e.mjs`（真实书签） | **27 / 27**，计数回基线、无残留 |
| 备份 | `_backups/bookmarks-before-D步回归-20261203024354.html`（384 条 / 24 夹） |

## 六、怎么用

```powershell
# 1. 先从浏览器导出书签（edge://bookmarks → 导出）
# 2. 起文件模式（这就是一个 MCP stdio 服务）
$BUN='C:\Users\11236\AppData\Roaming\npm\node_modules\bun\bin\bun.exe'
& $BUN dist\file-mode.js --in C:\path\bookmarks.html --out C:\path\bookmarks.organized.html
```

接 agent（DSH）：`mcp_connector_configure`，stdio，command=`bun.exe` 绝对路径，
args=`["<dist/file-mode.js 绝对路径>", "--in", "<导出.html>", "--out", "<工作副本.html>"]`。

之后照常对话："读我的书签，按场景分 9 类，给我计划" → `bookmark_plan` →
`bookmark_plan_apply` → 后悔就 `bookmark_plan_undo`。整理完把工作副本导回浏览器。

状态目录 `<工作副本>.bmstate/` 里：`state.json`（节点表与 id）、`plans/`、`undo.json`、
`backup/`。删掉它等于放弃撤销历史。

## 七、已知边界

1. **大计划会重写多次文件**：每个原语一次。500 op 的计划 = 500 次整文件写。规模不大时无感，
   真要做上万条需要"批内只写一次"。
2. **导回浏览器是手工步骤**：生产化的"一键"要等 E 步。
3. **不保留图标**，导入后浏览器重新抓。
4. **HANDOFF / DESIGN 的进度标记还没刷新**：按 AGENTS 规矩 6，它们不手写进度；
   下一次「交接」会整体重写。