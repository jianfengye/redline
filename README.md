# Redline

把完整的 Code Review 流程搬进 VS Code / Cursor：在真实编辑器里对照 Git 分支高亮改动、一键导入多个工蜂 / GitHub MR、LSP 溯源函数影响面、直连 MR 行内评论，并结合 Cursor CLI 提供按「变更函数 ➔ 受影响入口」树形展开的 **AI 导审面板**。

> 解决网页看 MR 无法跳转定义、多仓切分支繁琐、底层改动影响面难摸清、来回切浏览器写评论等日常评审痛点。

---

## 核心能力

- **一键粘贴 MR，自动准备多仓评审环境**
  直接粘贴包含多个工蜂（`git.woa.com`）或 GitHub（`github.com`）MR 链接的群消息，自动匹配本地根目录及嵌套子仓库、拉取远端最新提交、切换比对分支、筛选仅显示相关仓库并展开改动树。
- **完整文件高亮审阅 & 左右双栏随时切换**
  默认直接打开完整目标文件（完整保留语言服务、Go to Definition、Find References），用左侧标记与行内高亮标出新增与修改行；需要逐行对照时一键切换左右双栏 Diff。支持多根工作区、嵌套子 Git 仓库，并可随时切换查看「本地未提交差异」。
- **AI 导审面板（变更函数 ➔ 树形展开受影响入口）**
  支持对**整个仓库**或**单个改动文件**发起 AI 导审，结果展示在右侧并排面板与左侧「AI 导审」树视图中：
  - 顶层唯一归并展示本次所有 `[新增]` / `[变更]` 函数及一句话改动说明，避免底层函数改动把十几个入口铺满顶层；
  - 点击任意变更函数即可沿调用链向上树形展开，看清影响了哪些对外入口；
  - 点击任意变更函数、中间调用方或顶层 `[入口]`，直接在左侧主编辑区定位到对应代码行；
  - 默认使用 `composer-2.5-fast`，支持一键切换模型；支持 **Remote-SSH 本机桥接**，无需在远端开发机安装或登录 Cursor CLI。
- **LSP 函数级影响面追溯**
  在改动文件内任意代码行右键 `Redline → 影响面`，自动定位所在函数并沿 LSP 调用层次向上溯源受影响的对外入口，自动过滤单元测试与 `.pb.go` / `.trpc.go` / mock 等生成代码。
- **编辑器内直连工蜂 / GitHub MR 评论**
  在左侧「MR 评论」视图查看并回复已有讨论，在代码编辑器行号边栏直接新增行评，实时同步到工蜂 / GitHub MR。
- **远端分支更新提醒**
  检测到所选本地分支落后于远端同名分支时，提供一键确认更新，避免基于过期代码做评审。

---

## 快速安装

**无需自行拉代码编译打包**，`.vsix` 安装包可直接从仓库的 **Tag 页面**下载：

1. 打开最新版本 Tag 页面：<https://git.woa.com/jianfengye/redline/-/tags/v0.1.61>（历史或后续新版本见 [全部 Tags](https://git.woa.com/jianfengye/redline/-/tags)）；
2. 拉到页面底部的 **Attachments（附件）** 区域，直接下载对应的 `.vsix` 安装包：
   - **主插件**：[`redline-0.1.61.vsix`](https://git.woa.com/jianfengye/redline/uploads/tags/v0.1.61/redline-0.1.61.vsix)
   - **Remote-SSH 本机桥接插件**（仅 Remote-SSH 场景使用 AI 导审时需要）：[`redline-local-ai-0.1.2.vsix`](https://git.woa.com/jianfengye/redline/uploads/tags/v0.1.61/redline-local-ai-0.1.2.vsix)

### 场景 A：本地开发（代码在本机）

1. 在 Cursor / VS Code 中按 `Cmd+Shift+P`（Windows 为 `Ctrl+Shift+P`），执行 **`Extensions: Install from VSIX...`**。
2. 选择 `redline-0.1.61.vsix` 完成安装。
3. 执行一次 **`Developer: Reload Window`**，左侧活动栏即可看到 **Redline** 图标。

### 场景 B：Remote-SSH 远端开发（代码在开发机）

1. 在已连接 SSH 远端的窗口中，按 `Cmd+Shift+P` 执行 **`Extensions: Install from VSIX...`**，将 **`redline-0.1.61.vsix`** 安装到 **远端开发机**。
2. 如需使用 **AI 导审**，再将 **`redline-local-ai-0.1.2.vsix`** 安装到 **本机（Local）**（在本地窗口执行一次 `Install from VSIX...` 即可，后续连接任意开发机均可自动复用本机 Cursor CLI）。
3. 执行 **`Developer: Reload Window`** 使桥接生效。

### AI 导审前置准备（仅需在本机配置一次）

AI 导审直接复用你本机已登录的 Cursor CLI（`agent`），无需单独申请 API Key，也无需在远端开发机安装：

```bash
# 1. 在本机终端安装 Cursor CLI（如尚未安装）
curl https://cursor.com/install -fsS | bash

# 2. 在本机登录你的 Cursor 账号
agent login
```

> 若 `agent` 不在默认 PATH（`~/.local/bin/agent`、`/opt/homebrew/bin/agent`、`/usr/local/bin/agent`）中，可通过环境变量 `CURSOR_AGENT_PATH` 指定可执行路径。未安装或未登录时，首次点击 AI 导审也会在编辑器内弹出引导按钮。

---

## 日常 Review 上手流程

点击左侧活动栏的 **Redline** 图标，可以看到四个协作视图：**变更文件**、**MR 评论**、**AI 导审**、**影响面**。

### 1. 导入 MR 或选择比对分支

- **推荐方式（多仓 MR 一键就绪）**：点击「变更文件」视图右上角的 **「输入你要 review 的 mr」**（PR 图标），直接把群里发来的评审消息整段粘贴进去（支持同时识别多个工蜂 MR / GitHub PR 链接）。提交后 Redline 会自动：
  - 匹配工作区中对应的仓库（含嵌套子仓）；
  - 拉取并切换到对应分支区间；
  - 自动只展示本次 MR 涉及的仓库并展开变更文件树。
- **手动选择分支**：点击仓库右侧的 **「更换比对分支」** 图标，分别选择基准分支（如 `master` / `main`）和比较分支。
- **自查本地改动**：右键任意仓库选择 **「本地差异模式」**，即可把当前工作区未提交的改动以同样的方式展示和发起 AI 导审（右键 **「分支差异模式」** 可切回分支比对）。

> **效率小工具**（「变更文件」标题栏与右键菜单）：
> - **隐藏无差异仓库 / 只显示部分仓库**：大工作区多仓库时专注当前需求；
> - **隐藏单元测试文件**：一键过滤 `*_test.go`、`*.test.ts` 等测试文件；
> - **刷新此仓库 / 在仓库中查找 / 全部展开 / 复制相对路径或绝对路径**。

### 2. 用 AI 导审快速摸清全仓改动与影响入口

- **全仓导审**：在「变更文件」中右键仓库选择 **「AI 导审此仓库」**，或在「AI 导审」视图标题栏点击 ✨ **「AI 导审当前仓库」**。
- **单文件导审**：右键变更文件选择 **「AI 导审此文件」**，或在已打开的变更文件右上角点击 ✨ **「AI 导审当前文件」**。
- **阅读导审结果**：
  - 右侧自动并排打开导审面板，先用一句话概括本次改动目标；
  - 主列表按 **`[新增]` / `[变更]` 函数** 展示改动摘要与文件行号范围，右侧角标标明 **`影响 N 个入口`** 或 **`本身即入口`**；
  - 默认收起调用树，点击任意函数展开即可沿调用链向上看清受影响的对外入口；
  - 点击任意节点自动在左侧主编辑区定位到对应代码行，实现「右看导览、左看源码」。
- **切换模型与查日志**：在「AI 导审」标题栏点击齿轮图标 **「切换 AI 导审模型」**（或修改设置 `redline.aiReviewModel`），点击日志图标可打开「Redline AI 导审」输出频道查看实时流式进度。

### 3. 精读代码 & 追溯影响面

- **单栏完整文件 / 双栏 Diff 切换**：点击「变更文件」中的文件即可在主编辑区打开完整文件并高亮改动行；点击编辑器或视图右上角的 **「切换双栏比对」** 可随时切为左右双栏对比，点击 **「恢复单栏比对」** 返回。
- **随时查某行代码的影响面**：在已打开的变更文件内，将光标放在任意函数内，右键选择 **`Redline → 影响面`**（或命令面板执行 `Redline: 影响面`），左侧「影响面」视图会列出该函数向上追溯到的所有对外入口与调用路径，点击即可逐层跳转。

### 4. 在编辑器里直接看 MR 评论、发评论

1. **首次配置 Token**：按 `Cmd+Shift+P` 执行 **`Redline: 设置评论 Token`**，粘贴你的工蜂 Private Token（在工蜂「个人设置 → 私人令牌」生成）或 GitHub PAT（Token 安全保存在 VS Code SecretStorage 中）。
2. **查看与回复**：切换到对应 MR 分支后，「MR 评论」视图会自动拉取当前 MR 的评论列表，点击评论可跳转到对应代码行，也可直接点击回复。
3. **行内新增评论**：在已打开的变更文件中，鼠标悬停到代码行号右侧点击 `+` 号，输入评审意见并点击 **「添加评论」**，即可直接提交到对应的工蜂 / GitHub MR。

---

## 视图与常用命令速查

| 视图 / 入口 | 常用操作 |
| --- | --- |
| **变更文件** | 导入 MR、切换双栏/单栏比对、隐藏无差异仓库、隐藏单测文件、只显示部分仓库、刷新、切换本地差异模式/分支差异模式 |
| **AI 导审** | AI 导审当前仓库/文件、点击缓存记录重开右侧导审面板、重新导审、切换模型、查看 AI 导审日志、复制改动说明 |
| **影响面** | 编辑器内右键 `Redline → 影响面`，树形浏览函数调用链及受影响的对外入口 |
| **MR 评论** | 刷新评论、点击跳转代码行、行内回复评论、代码行边栏直接新增评论 |
| **命令面板 (`Cmd+Shift+P`)** | `Redline: 输入你要 review 的 mr`、`Redline: AI 导审当前仓库`、`Redline: 切换 AI 导审模型`、`Redline: 设置评论 Token` |

### 配置项

- `redline.aiReviewModel`：AI 导审默认使用的 Cursor CLI 模型 ID，默认为 `composer-2.5-fast`（也可在「切换 AI 导审模型」菜单中从当前账号可用模型里点选）。

---

## 常见问题

- **Remote-SSH 连着开发机，点击 AI 导审提示找不到本机桥接插件？**
  请确认已经在 **本机（Local）** 安装了 `redline-local-ai-0.1.2.vsix`（注意不是装在远端），并执行 `Developer: Reload Window`。
- **AI 导审里的调用链或影响面没有解析出来？**
  LSP 影响面依赖对应语言的 Language Server（如 Go 项目的 `gopls`、TS 项目的内置 TS Server）。首次打开大仓库时语言服务可能需要几秒完成初始化，待索引就绪后点击「重新导审」即可。
- **MR 评论列表为空或提示无权限？**
  请确认当前分支在工蜂 / GitHub 存在对应打开状态的 MR，且已通过 `Redline: 设置评论 Token` 配置了具备该仓库读/写权限的 Token。

---

## 开发与打包

```bash
# 安装依赖
npm install

# 类型检查与单元测试
npx tsc --noEmit
npm test

# 编译并打包主插件（生成 redline-<version>.vsix）
npm run compile
npx --yes @vscode/vsce package \
  --baseContentUrl https://git.woa.com/jianfengye/redline/-/blob/main \
  --baseImagesUrl https://git.woa.com/jianfengye/redline/-/raw/main

# 如修改了 Remote-SSH 本机桥接插件，单独打包 local-bridge
(cd local-bridge && npx --yes @vscode/vsce package \
  --out ../redline-local-ai-<version>.vsix \
  --baseContentUrl https://git.woa.com/jianfengye/redline/-/blob/main/local-bridge \
  --baseImagesUrl https://git.woa.com/jianfengye/redline/-/raw/main/local-bridge)
```

## 许可

[MIT](LICENSE)
