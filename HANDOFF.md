# HANDOFF · 交接快照

> 更新 2026-12-03 ｜ 上一版归档：`docs/handoff/HANDOFF-2026-12-02-D前.md`

## 一、位置

**A / B / C / D 全部完成；P0–P3 完成；E 未开始。**
唯一悬着的事：扩展**还没重载**——冻结区与迁移建议在浏览器模式下暂不可用（见二、三）。
**进度看 [STATUS.md](STATUS.md)，历史看 [docs/交接记录.md](docs/交接记录.md)。**

## 二、接手第一件事

```powershell
$BUN='C:\Users\11236\AppData\Roaming\npm\node_modules\bun\bin\bun.exe'   # 必须绝对路径，见坑 P4
$env:BUN_EXE=$BUN
node scripts\status.mjs                    # 全绿才继续：测试+类型检查+构建+工具面+冒烟+CLI
cd _research\wickes1; & $BUN test          # 应 279 pass / 0 fail
cd apps\extension;  & $BUN run build       # 改过扩展才需要
cd ..\mcp-server;   & $BUN run build       # 改过服务端才需要（产出 index/file-mode/cli）
```

然后**人工**：`edge://extensions` → 开发人员模式 → 加载解压缩 → 选 `.output\chrome-mv3` → 点「重新加载」。
**扩展不重载，新工具一律 `Unknown tool`**（当前就是这个状态：`bookmark_locks_get` 探测失败）。
重载后，agent 侧同步 `mcp_connector_reconnect` 一次（坑 P9）。

## 三、边界

**能用**：33 个工具（代理 20 + 计划 9 + 桥侧 4）。读取 / 计划 / 撤销 / 导入导出 / 死链；
计划非法整批拒绝且零变更，撤销后结构逐条一致；删夹/合并/去重/快照恢复都走计划、可撤销；
规则引擎 + inbox + 自动归位；**文件模式**（吃导出 HTML，不装扩展）；**`bm` CLI**；
**体系迁移**；**标签**（计划里的 tag op）；**快照**（创建/列表/恢复）；**审计**；
**冻结区**与**防瞎忙四守卫**（零变更 / 碎夹 / 冻结 / 7 天防抖）。

**不能用 / 半成品**：
- **扩展未重载** → 冻结区、迁移建议（`bookmark_migration_proposals`）在浏览器模式不可用；文件模式/CLI 不受影响。
- **没有侧边栏、没有一键**——全靠 agent 或 CLI。
- **体系历史不保留**（DESIGN §4.4 承诺过）；**换体系不自动迁移**，要 agent 调 `bookmark_taxonomy_migrate`。
- 文件模式无规则引擎、无冻结区、无体系存储；迁移需 `--top-levels` 直传。
- 快照恢复受单计划 500 op 上限（全库重建级会拒绝）。
- 只支持 Chromium。

**已知行为**（不是 bug）：删文件夹撤销后 id 会变；`sweep` 带 `folder_id` 时 `from` 为空；
`bookmark_count` 与 `ping` 的夹数差 1（根节点）；迁移**不删旧空夹**；标签跟着归一化 URL 走。

## 四、坑

**全量清单在 [docs/坑.md](docs/坑.md)（P1–P15，只追加、编号不复用）。接手最可能撞上的：**

- **P1** 扩展只能人工加载——`--load-extension` 已被 Edge 禁用。
- **P4** `bun` 一律写 `bun.exe` 绝对路径，否则 `spawn` 直接 `ENOENT`。
- **P5** 缺 `storage` 权限时 chrome.storage **读静默退默认、写抛错**：看着都正常，其实没存。
- **P7** 受限会话里 Node 起子进程会 `EPERM`（表现为测试 278/1 或 e2e 跑不起来），**不是回归**。
- **P9** 扩展重建后不重载 / 连接器不重连 → `Unknown tool`，工具面还是旧的。
- **P13** 文件模式手改工作副本 → 旧 id 全失效，计划/撤销会被清空（有 HTML 指纹检测）。
- **P14** 计划被"防瞎忙"拦下不是 bug：`NO_CHANGE / SMALL_FOLDER / LOCKED / TOO_RECENT`，
  后两者有开关（`allow_small_folders` / `allow_recent_move`），冻结区只能解冻。
- **P15** 根容器 `0` 不能当 parent；顶层分类建在书签栏根夹下。

## 五、立即下一步

1. **人工重载扩展**，重跑 `plan-e2e` / `rules-e2e`；再实测冻结区：`bm lock <id>` → 计划碰它应被拒。
2. **迁移实测**（浏览器模式）：`bm migrate` 预览 → `bm migrate --confirm` → `undo` 复原。
3. **体系版本历史**：DESIGN §4.4 说要"保留历史"，实现还是单键覆盖。
4. **E 步**：侧边栏、一键整理/报告/还原、安装文档。
5. 弹窗中文化与版本号已构建，重载后做一次视觉确认。

## 六、规矩

不在此重复。**动手前读 [AGENTS.md](AGENTS.md)**——九条硬规矩。
最小记忆：**写入只走计划**、**不许破上游测试且新能力要带测试**、**两侧都重建、扩展还要人重载**、
**e2e 跑真实书签，先备份、跑完清场**。

## 七、指针

归档：`docs/handoff/` ｜ 证据：[docs/交接记录.md](docs/交接记录.md) ｜ 协议：[docs/交接协议.md](docs/交接协议.md)
设计：[DESIGN.md](DESIGN.md) ｜ 施工：[B](docs/B步施工记录.md) · [C](docs/C步施工记录.md) · [D](docs/D步施工记录.md) · [P0–P3](docs/P0-P3施工记录.md) ｜ 坑：[docs/坑.md](docs/坑.md)
自检：`node scripts/status.mjs --write` 与 `node scripts/handoff-check.mjs`