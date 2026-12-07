# Bookmark Bridge

> 让你的 AI agent 安全地整理浏览器书签——**教它一次，以后不用再教。**

⚠️ **早期开发阶段**，尚未发布。当前可运行，但安装需要手动加载扩展。实时状态见 [STATUS.md](STATUS.md)。

---

## 它解决什么问题

现在的 AI 书签整理工具都只解决**这一次**怎么改：整理完，下次新收藏进来又乱了；再加一条书签，还要再过一次模型。

Bookmark Bridge 的目标不一样：

> **AI 整理一次 → 留下分类体系与规则 → 之后每条新收藏在浏览器本地自动归位。**
> 不联网、不调模型、零延迟。

## 三个设计主张

**① 不含 AI，也不存任何 API Key**
你的 agent 就是 AI。插件里存密钥是最差的架构，也没有第二个人愿意用。

**② 所有写入必须经过"计划"**
不存在"直接改"的接口。每一步先成为可预览、可拒绝、可撤销的计划——这也是唯一能放心让 agent 动手的方式。

**③ 本地优先**
除了 `127.0.0.1` 之外不发任何请求，不需要账号，没有遥测。数据不出你的机器。

## 它怎么工作

```
┌──────────────┐   MCP(stdio)   ┌──────────────────┐   WebSocket/原生消息   ┌────────────────┐
│ 任意 MCP 客户端 │◄─────────────►│ bookmark-bridge  │◄──────────────────────►│  浏览器扩展      │
│ DSH/Claude/   │               │  本地，单实例     │                        │  MV3 + 规则引擎  │
│ Cursor/Trae…  │               └──────────────────┘                        └────────────────┘
└──────────────┘                        │                                          │
                                  计划 / 撤销栈                                chrome.bookmarks
```

- **扩展**：唯一持有书签权限的一层，执行原子操作，并在本地跑分类规则
- **bridge**：把浏览器能力翻译成 MCP 工具，负责校验、排队、记账
- **agent**：负责推理与分类，不直接碰书签

## 能做什么

| 类别 | 工具 |
|---|---|
| 只读 | `bookmark_get_tree` / `bookmark_list` / `bookmark_search` / `bookmark_get` / `bookmark_count` / `bookmark_find_duplicates` |
| **计划（唯一写入通道）** | `bookmark_plan` / `bookmark_plan_apply` / `bookmark_plan_undo` / `bookmark_plan_list` |
| 体系与规则 | `bookmark_taxonomy_get` / `bookmark_taxonomy_set` / `bookmark_rules_get` / `bookmark_rules_set` / `bookmark_rules_test` / `bookmark_rules_sweep` / `bookmark_inbox` |
| 导入导出 | `bookmark_export_html` / `bookmark_import_html` |
| 分析 | `bookmark_check_dead_links` |

共 24 个工具。

**一个典型回合**：

```
你：帮我整理书签
agent: → 读骨架 + 抽样 → 提计划 → 「新建 8 个分类，移动 213 条，合并 12 组重复」
你：可以
agent: → 应用（留下撤销点）→ 「做完了，后悔随时说」

三周后，你收藏了一个 GitHub 仓库
     → 扩展本地规则命中 → 自动进「开发/代码托管」，全程没有任何 AI 参与
```

## 快速开始

```powershell
# 1. 依赖
npm i -g bun
git clone <this-repo> && cd bookmark-bridge

# 2. 构建
bun install && bun test
cd apps/extension && bun run build        # -> .output/chrome-mv3
cd ../mcp-server  && bun run build        # -> dist/index.js

# 3. 注册原生消息宿主（一次即可）
bun dist/index.js register <extension-id>

# 4. 浏览器：edge://extensions → 开发人员模式 → 加载解压缩 → 选 .output/chrome-mv3
# 5. agent 客户端里加一条 stdio MCP：bun <绝对路径>/dist/index.js
```

完整步骤、环境依赖与踩坑记录见 [HANDOFF.md](HANDOFF.md)。

## 安全模型

| 风险 | 判据 | 行为 |
|---|---|---|
| 可逆 + 局部 | 建夹、移动、改名 | 直接执行，进日志 |
| 可逆 + 批量 | 一次移 200 条 | 执行，留撤销点 |
| 不可逆 | 永久删除 | **必须人工确认** |

> **「关键决定」的定义是「不可撤销」，不是「影响大」。**
> 批量移动影响很大但一键可还原，不该打扰你；永久删除影响很小但回不来，必须问。
> 当回滚成本趋近于零时，事前确认就是多余的摩擦。

## 项目结构

```
apps/mcp-server/        MCP 服务 + 计划/撤销引擎
apps/extension/         MV3 扩展 + 规则引擎（本地执行）
packages/shared/        协议与类型
docs/                   借鉴清单、各步施工记录
scripts/status.mjs      进度自检（STATUS.md 由它生成）
```

## 文档

| 想知道 | 看 |
|---|---|
| 现在造到哪了 | [STATUS.md](STATUS.md)（脚本生成，非手写） |
| 产品要造成什么样 | [DESIGN.md](DESIGN.md) |
| 刚接手怎么继续 | [HANDOFF.md](HANDOFF.md) |
| 为什么这么设计 / 参考了谁 | [docs/借鉴清单.md](docs/借鉴清单.md) |

## 致谢

本项目 fork 自 [wickes1/chromium-bookmarks-mcp](https://github.com/wickes1/chromium-bookmarks-mcp)（MIT），扩展侧连接层与测试基建来自它。计划模型与撤销设计参考了 [sirwilliamiv/chrome-bookmarks-mcp](https://github.com/sirwilliamiv/chrome-bookmarks-mcp) 与 [caelum29/chrome-bookmarks-mcp](https://github.com/caelum29/chrome-bookmarks-mcp)。完整借鉴清单与"为什么改"见 `docs/借鉴清单.md`。

## 许可

MIT