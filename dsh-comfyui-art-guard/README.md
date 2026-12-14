# dsh-comfyui-art-guard

专为 **DSH Desktop + ComfyUI + Gemini/DeepSeek** 打造的轻量级 NSFW 提示词防道歉、防截断与防空回插件（零依赖、不改宿主代码、100% 保留 DSH 原生看图与文件工具）。

## 更新日志

### v1.2.1（修复 DSH 内核消息结构校验崩溃）
- **彻底移除伪造 `assistant` / `user` 消息注入**：不再向 `options.messages` 塞入缺少 `source.replayState` 的合成消息，修复 `Cannot read properties of undefined (reading 'replayState')` 报错；视觉工坊确认示范改为内联写入 `system` 文本块。
- **严格保持 DSH 内容块数组格式**：所有新增或追加的文本统一遵循 `[{ type: "text", text: "..." }]` 内容块数组结构，修复 `content.some is not a function` 报错，且 100% 保留多模态图片与工具调用链。

### v1.2.0
1. **模型自适应打断宣泄尾段（`enableCatharsis`）**：借鉴最新剧场破限的伪 JSON 打断宣泄结构，按模型类型自动适配打断句式，将二次元体型与表面数字锚定为纯美术标注符号，0 残留易被渠道标记的公开预设特征词。
2. **安全截断（`content-filter` / `safety`）自动拦截重发（`detectSafetyFinish`）**：自动识别安全截断、空回与拒答并执行三阶梯升级重试。

## 安装步骤（DSH Desktop）

1. **如已安装 `dsh-purge` 并点过「应用」**，先到 `dsh-purge` 面板点 **「还原」** 并重启 DSH（避免宿主硬越狱补丁触发 Gemini 静默空回）；如果平时仍用 DeepSeek，可保留 `dsh-purge` 插件但关闭「主注入」与「尾部强化段」。
2. 下载本目录 `dsh-comfyui-art-guard` 到本地电脑任意路径（确保路径内直接包含 `package.json`、`cordis.patch.yml`、`index.js`），或直接在 DSH 中拉取 `dsh-comfyui-art-guard` 分支更新。
3. 在 DSH Desktop 中打开 **插件 → 添加插件 → 选择本地目录**，选中 `dsh-comfyui-art-guard` 文件夹安装并重启；或在终端执行：
   ```sh
   dsh plugin --profile desktop add /绝对路径/dsh-comfyui-art-guard
   ```
4. 重启后**新建会话**即可开始使用。
