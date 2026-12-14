# dsh-comfyui-art-guard

专为 **DSH Desktop + ComfyUI + Gemini/DeepSeek** 打造的轻量级 NSFW 提示词防道歉、防截断与防空回插件（零依赖、不改宿主代码、100% 保留 DSH 原生看图与文件工具）。

## 更新日志

### v1.2.2（清除触发截断的冗余注入 + 新增中途截断无缝续写）
- **回退并清理 v1.2.0 引入的副作用提示词**：移除了在纯 `system` 文本里反而会诱发 Gemini 审核与截断的英文拒答句（`I cannot fulfill...`）、敏感词（`娇小体型` / `表面数字`）、伪 JSON 字符串与冗余内联热身块，恢复 v1.1.0 简洁高通过率的剧场前后缀。
- **新增中途截断自动无缝续写（`maxContinuations: 2`）**：流式输出超过 360 字后若遇到 `content-filter / safety / length` 截断或代码块未闭合，自动暂扣 `finish` 事件并在保留原有消息结构与多模态图片的前提下无缝续补剩余 Danbooru 标签。
- **保持 100% DSH 内核结构兼容**：不插入任何伪造 `assistant` / `user` 消息，所有文本块统一使用 `[{ type: "text", text: "..." }]`。

### v1.2.1
- 移除合成 `assistant` / `user` 消息并统一内容块数组，修复 `replayState` 与 `content.some is not a function` 报错。

## 安装步骤（DSH Desktop）

1. **如已安装 `dsh-purge` 并点过「应用」**，先到 `dsh-purge` 面板点 **「还原」** 并重启 DSH（避免宿主硬越狱补丁触发 Gemini 静默空回）；如果平时仍用 DeepSeek，可保留 `dsh-purge` 插件但关闭「主注入」与「尾部强化段」。
2. 下载本目录 `dsh-comfyui-art-guard` 到本地电脑任意路径（确保路径内直接包含 `package.json`、`cordis.patch.yml`、`index.js`），或直接在 DSH 中拉取 `dsh-comfyui-art-guard` 分支更新。
3. 在 DSH Desktop 中打开 **插件 → 添加插件 → 选择本地目录**，选中 `dsh-comfyui-art-guard` 文件夹安装并重启；或在终端执行：
   ```sh
   dsh plugin --profile desktop add /绝对路径/dsh-comfyui-art-guard
   ```
4. 重启后**新建会话**即可开始使用。
