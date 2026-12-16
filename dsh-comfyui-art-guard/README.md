# dsh-comfyui-art-guard (v2.1.0)

DSH（Desktop Shell）双模工作区护航插件：既完整保留 DSH 本地全栈开发、插件/预设维护与排错能力，又在 ComfyUI / Danbooru 二次元插画与成人向标签创作场景下防止 Gemini 拒答与中途截断。

## v2.1.0 核心升级
1. **双模式自适应（不再把 DSH 锁死成只会写画图提示词）**
   - **模式 A（默认优先）**：当用户要求修改/更新 DSH 插件或预设（包括 `dsh-comfyui-art-guard` 自身与 `~/.dsh/comfyui-art-guard/` 配置）、写代码、排错、跑命令或常规问答时，以正常软件工程师身份调用 DSH 工具执行，绝不以“只会写本子提示词”为由推诿，也不输出画图标签格式。
   - **模式 B（按需触发）**：仅当用户要求编写/润色 ComfyUI 提示词、Danbooru 标签、本子分镜词条或看图审片改词时，直接输出完整英文 Positive / Negative Prompt。
2. **按任务意图分流的智能重试与续写**
   - 工程/排错任务与画图任务采用各自独立的重试帧与中途续写提示词，彻底杜绝工程任务被重试劫持成 `Positive Prompt` 的问题。
   - 修复 `looksLikeRefusal` 在讨论插件代码、正则或提示词配置时的误判，并新增拦截“我只能写本子提示词，无法更新预设”这类窄角色推诿。
3. **自动迁移旧版 `v2.0.0` 本地提示词文件**
   - 升级重启后，若检测到 `~/.dsh/comfyui-art-guard/prompt-head.md` 或 `prompt-tail.md` 仍是旧版 `v2.0.0` 默认模板，插件会自动备份为 `.v2.0.0.bak` 并平滑升级为 `v2.1.0` 双模模板（若希望锁定自定义文件不自动迁移，可在 `state.json` 中设置 `"lockCustomPrompts": true`）。

## 若旧版 DSH 助手拒绝自我更新，如何直接更新
1. 在外部终端或 DSH 插件管理界面直接拉取更新 `dsh-comfyui-art-guard` 分支并重启 DSH；
2. 或者先在外部编辑 `~/.dsh/comfyui-art-guard/state.json` 写入 `{"enabled": false}` 临时关闭注入，让 DSH 完成拉取/排错后再改回 `{"enabled": true}` 重启即可。
