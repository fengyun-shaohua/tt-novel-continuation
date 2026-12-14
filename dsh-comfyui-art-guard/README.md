# dsh-comfyui-art-guard

专为 **DSH Desktop + ComfyUI + Gemini/DeepSeek** 打造的轻量级 NSFW 提示词防道歉、防截断与防空回插件（零依赖、不改宿主代码、100% 保留 DSH 原生看图与文件工具）。

## 更新日志

### v2.0.0（双层解耦融合架构）
- **Layer 1：接入 DSH 0.3 原生 `systemPrompt.section()`（借鉴 `dsh-gemini-purge`）**：
  - 按 `context.modelSelection` 路由匹配（默认命中含 `gemini` 的模型，自动跳过 `deepseek`，且兼容反代渠道与未知路由回退），在 `order: -100000`（头）与 `order: 10150`（尾）挂载干净的视觉工坊剧场前缀/后缀，不直接拼写破坏消息结构。
  - 若运行在支持 Node 文件系统的 DSH Desktop 环境下，支持热读取 `~/.dsh/comfyui-art-guard/prompt-head.md`、`prompt-tail.md` 与 `state.json`，并自动记录 `last-assembly.json` 装配证据（不含正文）；若旧宿主无 `systemPrompt` 服务则无感降级回 `llm/stream` 注入。
- **Layer 2：专注 `llm/stream` 拦截保护与无缝续写**：
  - 检测到 Layer 1 已装配时不再重复改写消息，只清理残留 `dsh-purge` 硬越狱词；
  - 保留 3 阶梯拒答/空回/早截断重试（并在包含多模态参考图时附加中性构图翻译引导）以及最多 2 次中途截断无缝续写；
  - 100% 遵守 DSH 消息结构不变量（不注入合成消息、全数组内容块、完整保留 `source.replayState` 与图片）。

### v1.2.2
- 移除会诱发 Gemini 审核的硬触发文本，恢复干净剧场提示词并增加中途截断自动无缝续写。

## 安装步骤（DSH Desktop）

1. **如同时安装过 `dsh-gemini-purge` 或 `dsh-purge`**：建议只保留本插件（或先对它们执行「还原」/禁用），避免两套系统提示词叠加冲突。
2. 下载或更新 `dsh-comfyui-art-guard` 分支（确保选中包含 `package.json`、`cordis.patch.yml`、`index.js` 或根目录），在 DSH Desktop 中安装或拉取更新后重启即可。
