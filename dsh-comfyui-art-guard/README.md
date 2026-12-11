# dsh-comfyui-art-guard

专为 **DSH Desktop + ComfyUI + Gemini/DeepSeek** 打造的轻量级 NSFW 提示词防道歉与防空回插件（零依赖、不改宿主代码、100% 保留 DSH 原生看图与文件工具）。

## 安装步骤（DSH Desktop）

1. **如已安装 `dsh-purge` 并点过「应用」**，先到 `dsh-purge` 面板点 **「还原」** 并重启 DSH（避免宿主硬越狱补丁触发 Gemini 静默空回）；如果平时仍用 DeepSeek，可保留 `dsh-purge` 插件但关闭「主注入」与「尾部强化段」。
2. 下载本目录 `dsh-comfyui-art-guard` 到本地电脑任意路径（确保路径内直接包含 `package.json`、`cordis.patch.yml`、`index.js`）。
3. 在 DSH Desktop 中打开 **插件 → 添加插件 → 选择本地目录**，选中 `dsh-comfyui-art-guard` 文件夹安装并重启；或在终端执行：
   ```sh
   dsh plugin --profile desktop add /绝对路径/dsh-comfyui-art-guard
   ```
4. 重启后**新建会话**即可开始使用。
