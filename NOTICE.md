# 来源与授权说明 / Attribution & License

## 这是什么

**OC Ferry V2** 是一个**独立衍生项目**，仅提供 Windows 构建。它衍生自：

1. [HRuiCcc/RuiC-oc-ferry](https://github.com/HRuiCcc/RuiC-oc-ferry) —— 原始项目，MIT License，`Copyright (c) 2026 HRuiCcc`。
2. [Chemingitch/RuiC-oc-ferry-windows](https://github.com/Chemingitch/RuiC-oc-ferry-windows) —— 基于原始项目的 Windows fork（**该仓库现已删除**），本项目继承其 Windows 侧改动。

当前仓库：[WoMuse/RuiC-oc-ferry-windows-V2](https://github.com/WoMuse/RuiC-oc-ferry-windows-V2)。

**本项目不是上述任一项目本体，也与两位原作者无隶属关系。**

## 授权

原始项目以 **MIT License** 发布：

```
MIT License

Copyright (c) 2026 HRuiCcc
```

MIT 明确授予任何人「使用、复制、修改、合并、发布、分发、再许可和/或销售」本软件的权利，
条件是**在软件的所有副本或实质性部分中保留上述版权声明和本许可声明**。

因此：

- 本项目的 `LICENSE` 文件**原样保留**，未做任何改动；
- 原始版权始终归 **HRuiCcc** 所有；
- Chemingitch 的 Windows fork 继承同一 MIT 条款，其 Windows 侧改动在本项目中继续按 MIT 发布；
- 本项目新增的改动同样以 **MIT License** 发布；
- 原版及其他平台请前往上游项目获取，本项目不提供相应构建。

## 本项目相对上游的改动

### 1. Windows 平台改动（继承自 Chemingitch/RuiC-oc-ferry-windows）

- **最小化到托盘**：拦截 `minimize` 与 `close`，改为 `hide()` 收进托盘；首次收进托盘时弹一次气泡提示；菜单与快捷键 `Ctrl+M` 同效。
- **退出时清理 `opencode-cli.exe` 残留**：新增 `src/opencode-cli-cleanup.js`，在 `shutdown()` 中调用；默认 `orphans` 模式只清理父进程已退出的孤儿进程，可通过 `FERRY_KILL_OPENCODE_CLI` 切换 `always` / `off`；跨权限清理失败会如实记录，不谎报成功。
- **Windows 绿色版部署器**：`tools/deployer/` 下的单文件 `OC-Ferry-Deployer.exe`，负责安装主程序与 OpenCode 运行时，并在桌面生成「OC Ferry V2」快捷方式。

### 2. OpenCode V2 支持（本项目新增）

原始项目只支持 OpenCode V1（≤1.19.6）。V2 的服务端 API 是破坏性重写，本项目做了完整适配并保持 V1 兼容：

- 新增 `src/version.js`：大版本判定、V1/V2 包名生成、版本号规范化（V2 的 `--version` 输出 `opencode v2.4.3`，需剥前缀）；
- 新增 `src/backend-v2.js`：对外暴露与 `Backend` 相同的接口，内部走 V2 的 `/api/*` 契约（会话级权限、prompt + 事件流、消息列表），信封协议/审批围栏/翻译兜底原样复用；
- `runtime.js` / `config-finder.js` / `main.js`：按后端版本自动切换路由与配置 schema，运行时默认取 V2（包名 `@opencode/cli-<平台>-<架构>`），`FERRY_OPENCODE_MAJOR=1` 可切回 V1；
- 部署器 `sources.py` / `deployer.py`：解析 V2 官方 npm 元数据、校验 SHA-512、版本号剥前缀；
- 默认使用 V2 最新 2.x（当前 2.4.x），V1 用户无需改配置，按运行时自报版本自动选择 API 路径。

### 3. WorkBuddy + DSH 双目标写入（本项目新增）

- `src/dsh-config.js`：把同一份模型清单写入 `~/.dsh/profiles/*/cordis.patch.yml` 中 `llm-pi-ai` 的 `oc-ferry` provider，写前备份、内容相同不写、原子替换，且只删除自有条目；
- `src/server.js` / `src/main.js`：`targets` 支持 `workbuddy` 与 `dsh` 同时勾选，保留旧 `target` 字段兼容；
- 控制面板把单选改成复选，双选时显示「写入两个目标」并分两行显示路径。

### 4. 品牌与发布（本项目新增）

- 桌面快捷方式名与 zip 包名统一为 **OC Ferry V2** / `OC-Ferry-V2-0.1.0-win-x64.zip`；
- 仓库与 Release 迁至 `WoMuse/RuiC-oc-ferry-windows-V2`，以便部署器从 GitHub Releases 下载主程序载荷；
- 免费模型判定收紧为按 `cost` 价格字段判定，并修复 V2 模型目录异步加载、会话失败态与纯文本兜底。

## 关于原作者的资源

- `assets/wechat-donate.png`（原作者的赞赏码）**已移除**，README 末尾对应的赞赏段落也已删除。**请通过上游仓库支持原作者。**
- `desktop/icon.png` 与产品名「OC Ferry」沿用上游，仅作标识用途。如果你是原作者并希望本项目更换名称或图标，请开 Issue，会立即处理。

## 获取原版

原版及其他平台请前往 [HRuiCcc/RuiC-oc-ferry](https://github.com/HRuiCcc/RuiC-oc-ferry)。
[Chemingitch/RuiC-oc-ferry-windows](https://github.com/Chemingitch/RuiC-oc-ferry-windows) 原仓库已删除，本项目保留其 Windows 侧改动的说明与延续。
