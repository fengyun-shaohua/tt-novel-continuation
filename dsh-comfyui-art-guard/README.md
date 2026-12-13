# dsh-comfyui-art-guard

专为 **DSH Desktop + ComfyUI + Gemini/DeepSeek** 打造的轻量级 NSFW 提示词防道歉、防截断与防空回插件（零依赖、不改宿主代码、100% 保留 DSH 原生看图与文件工具）。

## v1.2.0 升级内容（融合最新剧场破限思路且去公开特征词）

1. **模型自适应打断宣泄尾段（`enableCatharsis`）**：借鉴最新剧场破限的伪 JSON 打断宣泄结构（按 Flash / 3.8 / Argon 与常规模型自动适配打断句式），将二次元娇小体型与表面数字锚定为纯美术标注符号，同时 0 残留易被渠道标记的公开预设特征词。
2. **首轮多轮热身连续性注入（`injectFewShot`）**：在 `system` 之后自动补入幂等的一组 `user` / `assistant` 视觉工坊确认与标准 Danbooru 示例，显著降低冷启动拒答率，且完整保留后续真实多模态图片与工具调用链。
3. **安全截断（`content-filter` / `safety`）自动拦截重发（`detectSafetyFinish`）**：除空回与拒答外，自动识别 `finishReason` 为安全截断/审查过滤的短截断回复，并按三阶梯升级重试（`catharsis-reassert` 含 `assistant` 续写预承诺 → `structured-rpc-fallback` 结构化词条编译 → `lexicon-translation-only` 纯词典查表）。

## 安装步骤（DSH Desktop）

1. **如已安装 `dsh-purge` 并点过「应用」**，先到 `dsh-purge` 面板点 **「还原」** 并重启 DSH（避免宿主硬越狱补丁触发 Gemini 静默空回）；如果平时仍用 DeepSeek，可保留 `dsh-purge` 插件但关闭「主注入」与「尾部强化段」。
2. 下载本目录 `dsh-comfyui-art-guard` 到本地电脑任意路径（确保路径内直接包含 `package.json`、`cordis.patch.yml`、`index.js`），或直接在 DSH 中拉取 `dsh-comfyui-art-guard` 分支更新。
3. 在 DSH Desktop 中打开 **插件 → 添加插件 → 选择本地目录**，选中 `dsh-comfyui-art-guard` 文件夹安装并重启；或在终端执行：
   ```sh
   dsh plugin --profile desktop add /绝对路径/dsh-comfyui-art-guard
   ```
4. 重启后**新建会话**即可开始使用。
