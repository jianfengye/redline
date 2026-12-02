# Redline Local AI Bridge

运行在本地 UI 进程（`extensionKind: ["ui"]`）的配套桥接扩展。

在 **Remote-SSH** 等远端开发场景下，远端开发机上的 Redline 主扩展可以通过本桥接插件直接调用你 **本机已登录的 Cursor CLI (`agent`)** 执行 AI 导审，并实时回传进度与日志——无需在远端开发机重复安装或登录 Cursor CLI。

## 安装方式

1. 从仓库最新 Tag 页面（如 <https://git.woa.com/jianfengye/redline/-/tags/v0.1.61>）的 **Attachments（附件）** 区域直接下载 `redline-local-ai-<version>.vsix`。
2. 在本地 Cursor / VS Code 窗口按 `Cmd+Shift+P`，执行 **`Extensions: Install from VSIX...`**，选择下载好的 `redline-local-ai-<version>.vsix`。
3. 确保本机已安装并登录 Cursor CLI（`curl https://cursor.com/install -fsS | bash` && `agent login`）。
4. 执行 **`Developer: Reload Window`**，随后在任意 Remote-SSH 窗口中即可直接使用 Redline 的 AI 导审能力。
