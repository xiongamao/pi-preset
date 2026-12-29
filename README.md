# @xiongamao/pi-preset

个人 Pi 预设包（Pi package，包名 `@xiongamao/pi-preset`）：集中存放自用的 Pi 扩展、skills 和 prompt templates，按 Pi 1.12 包规范组织，可通过本地路径或 git 安装/卸载。

## 仓库结构

```text
pi-preset/
├── package.json              # Pi package 清单、npm scripts 与 Git 依赖
├── extensions/
│   └── orca-worker-namer.ts  # 内置扩展：Orca worker 会话自动命名
├── test/
│   └── extract.test.mjs      # 单元测试（node:test）
├── scripts/
│   └── e2e-rpc.mjs           # 端到端 RPC 验证脚本
├── README.md
└── LICENSE
```

`node_modules/@xiongamao/pi-win32-no-right-click-paste/` 由 `npm install` 从 Git 依赖安装；`node_modules/` 与 `package-lock.json` 均已被 `.gitignore` 忽略，不在仓库中提交。

## 收录的扩展

### `extensions/orca-worker-namer.ts`

给 Orca 派出的**未命名** Pi worker 会话自动写入可读的 `sessionName`，避免 `/resume` 列表回退显示整段 `You are working inside Orca...` 派单 preamble。普通 Pi TUI/Chat 会话零副作用。

触发条件（监听 `before_agent_start` 事件，需同时满足）：

1. 当前会话没有名字（`!pi.getSessionName()`）。
2. 当前运行由用户消息启动（`event.messageType === "user"`），且 `event.prompt` 是 Orca 派单 preamble：
   - 去掉 BOM 和开头空白后，以 `You are working inside Orca, a multi-agent IDE.` 开头；
   - 前 1200 个字符内包含 `Your task ID is: task_...`。
3. 本扩展实例尚未处理过该会话（同一会话后续多轮消息不会重复写入）。

会话如果已经通过 `/name`、`--name`、Orca 官方修复或 RPC `set_session_name` 设置过名字，扩展会直接跳过且不再干预。

命名规则：

- 前缀统一为 `[orca] `。
- 标题优先取 `=== TASK ===` 标记之后的第一条非空行：
  - 去掉常见 Markdown 前缀（`#` 标题、`>` 引用、`-` 列表符号、`**`/`__` 加粗）；
  - 去掉 `任务：` / `任务:` / `Task:` / `Title:` 标签；
  - 去掉行内代码反引号；
  - 把换行和连续空白压平为单个空格。
- 标题最多 64 个字符（按 Unicode 码点计数），超出时截断并追加 `…`。
- `=== TASK ===` 后没有可用标题时，回退寻找正文里的 `任务：` / `Task:` 标签行。
- 仍然抽不到标题时，降级为 `[orca] task_<id>`。

示例：

| 派单正文 | 写入的会话名 |
| --- | --- |
| `=== TASK ===` 后接 `任务：Fix worker session naming in resume picker` | `[orca] Fix worker session naming in resume picker` |
| `=== TASK ===` 后接 `# 修复权限配置文档` | `[orca] 修复权限配置文档` |
| `=== TASK ===` 后没有正文，header 含 `Your task ID is: task_example001` | `[orca] task_example001` |

注意事项：

- 仅匹配带 `Your task ID is: task_...` 的 Orca 派单 preamble，普通用户消息不会误触发。
- 依赖 Pi 1.12.x 的 `pi.on("before_agent_start", ...)`、`pi.getSessionName()`、`pi.setSessionName(name)` API。
- `pi.setSessionName()` 会向会话 `.jsonl` 追加一条 `session_info` 记录，不发送给模型，不增加 token 开销。
- 同一扩展进程只处理一次命名；用户之后手动 `/name` 改名或清空，扩展不会再次改写。

### `node_modules/@xiongamao/pi-win32-no-right-click-paste/extensions/no-right-click-paste.ts`（Git 依赖）

通过 `package.json` 的 `dependencies` 以 Git 依赖方式引入上游包 `@xiongamao/pi-win32-no-right-click-paste`（GitHub 仓库 `xiongamao/pi-win32-no-right-click-paste`），并在 `pi.extensions` 中用精确路径显式列出：

```json
{
  "dependencies": {
    "@xiongamao/pi-win32-no-right-click-paste": "git+https://github.com/xiongamao/pi-win32-no-right-click-paste.git"
  },
  "pi": {
    "extensions": [
      "./extensions/*.ts",
      "./node_modules/@xiongamao/pi-win32-no-right-click-paste/extensions/no-right-click-paste.ts"
    ]
  }
}
```

功能与适用平台：

- 修复 Pi 在 **Windows 全屏 TUI**（`tuiMode: "fullscreen"`）下右键按下即粘贴剪贴板的问题；默认只在 `TERM_PROGRAM=orca` 时生效。
- 在 `session_start` 时通过 `ctx.ui.setWidget()` 清空全屏渲染器的 `onRightClickPaste` 回调，返回零高度组件；不修改 Pi 安装目录（`pi update` 不会覆盖），并随 `/reload`、`/new`、`/resume`、`/fork` 及 `/settings` 切换 TUI 模式重新生效。
- 只在 Windows + 全屏 TUI + `onlyIn` 匹配的终端下执行任何操作；**Linux / WSL**（`process.platform !== "win32"`，WSL 下为 `linux`）以及非 TUI 模式（如 `--mode rpc`、`-p`）会在 `session_start` 入口直接返回：不读配置、不改设置、不调用 UI，零报错、无副作用。

运行时开关写在 `~/.pi/agent/settings.json`（扩展只读取，不会改写）：

```json
{
  "noRightClickPaste": {
    "enabled": true,
    "onlyIn": ["orca", "windows-terminal"]
  }
}
```

- `enabled: false` 或 `"noRightClickPaste": false` 恢复 Pi 原生右键行为；`onlyIn` 默认 `"orca"`，可设为 `"any"`、单个终端名或数组（已知名称含 `orca`、`windows-terminal`（别名 `wt`）、`vscode`、`wezterm`、`kitty`、`tabby`、`ghostty`、`hyper`、`mintty`、`alacritty`，未知名称按 `TERM_PROGRAM` 精确匹配）。
- 配置在每次 `session_start` 重新读取，修改后执行 `/reload` 或重启 Pi 生效。

`pi config` 单独开关：

- 运行 `pi config`（个人配置）或 `pi config --local`（项目配置，按 Tab 切换作用域），在安装的 `pi-preset` 包分组下会列出两个扩展资源（`orca-worker-namer.ts` 与 `no-right-click-paste.ts`），空格键可只启用或禁用其中一个，互不影响。
- `pi config` 决定扩展是否被加载，会在 `settings.json` 的 `packages` 中写入对象形式的过滤项。例如仅禁用右键粘贴扩展：

```json
{
  "packages": [
    {
      "source": "git:github.com/your-account/pi-preset",
      "extensions": ["-node_modules/@xiongamao/pi-win32-no-right-click-paste/extensions/no-right-click-paste.ts"]
    }
  ]
}
```

- 如果只想临时关闭右键粘贴行为而不卸载扩展，优先修改上面的 `noRightClickPaste` 配置并 `/reload`。

Git 依赖与版本固定：

- 上游仓库目前没有发布 Git tag（只有默认分支 `main`），因此 `dependencies` 直接使用 HTTPS Git 地址 `git+https://github.com/xiongamao/pi-win32-no-right-click-paste.git` 跟踪默认分支；本仓库不提交 `package-lock.json`（已加入 `.gitignore`），全新 `npm install` 会解析到上游默认分支当前的 HEAD。
- 以后需要固定版本时，把依赖改为 `git+https://github.com/xiongamao/pi-win32-no-right-click-paste.git#<tag>` 或 `git+https://github.com/xiongamao/pi-win32-no-right-click-paste.git#<commit>`（安装 `pi-preset` 本身时也可用 `git:github.com/your-account/pi-preset@<tag-or-commit>` 钉住主仓库），修改后重新执行 `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund --no-package-lock`。
- 上游包把 `@earendil-works/pi-coding-agent` 声明在 `peerDependencies`（`"*"`）而不是 `dependencies`，由 Pi 提供宿主模块；`--legacy-peer-deps` 安装不会额外装一份宿主包，避免重复 runtime 与 host-peer 警告。

## 安装与卸载

本地路径安装（写入 Pi 的 `~/.pi/agent/settings.json`）：

```bash
pi install /path/to/pi-preset
```

只做单次试验、不写入 settings：

```bash
pi -e /path/to/pi-preset
```

Git 安装（把占位仓库地址替换为实际地址；也可以加 `@v0.1.0` 或 commit hash 固定版本）：

```bash
pi install git:github.com/your-account/pi-preset
```

依赖安装与更新注意事项（第二个扩展依赖 `node_modules/@xiongamao/pi-win32-no-right-click-paste/`）：

- **Git 安装**：`pi install git:...` 会克隆 `pi-preset`，并在包目录内自动执行与 `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` 等价的依赖安装，从 HTTPS Git 地址 `git+https://github.com/xiongamao/pi-win32-no-right-click-paste.git` 把 `@xiongamao/pi-win32-no-right-click-paste` 装到克隆目录的 `node_modules/`，一般无需手动 `npm install`。更新时用 `pi update --extensions`（或 `pi update --all`）：当 `pi-preset` commit 变化时，Pi 会 `git clean -fdx` 清理旧 `node_modules` 后重新安装依赖。仓库不提交 `package-lock.json`，全新安装会解析上游默认分支当前 HEAD；如果只是上游依赖更新而 `pi-preset` commit 未变，`pi update --extensions` 不会刷新嵌套依赖，需要重新安装该包或更新 `pi-preset` 提交。
- **本地路径安装**：`pi install /path/to/pi-preset` 与 `pi -e /path/to/pi-preset` 直接读取本地目录，Pi 不会替本地包执行 `npm install`。首次克隆/检出后必须在 `pi-preset` 目录手动安装依赖：

  ```bash
  npm install --omit=dev --legacy-peer-deps --no-audit --no-fund --no-package-lock
  ```

  否则 `node_modules/@xiongamao/pi-win32-no-right-click-paste/extensions/no-right-click-paste.ts` 不存在，Pi 会跳过该精确路径，只加载内置扩展。之后 `git pull` 更新主仓库或需要更新嵌套 Git 依赖时，同样要在本地目录重新执行 `npm install`（更新嵌套依赖可先删除 `node_modules/@xiongamao/pi-win32-no-right-click-paste` 或运行 `npm update @xiongamao/pi-win32-no-right-click-paste`）；`pi update --extensions` 不会更新本地路径包。

项目级安装（写入项目的 `.pi/settings.json`，需项目信任后生效）：

```bash
pi install --local /path/to/pi-preset
```

卸载：

```bash
pi remove /path/to/pi-preset
pi remove git:github.com/your-account/pi-preset
```

如果只是用 `-e` 临时加载，停止使用该参数即可。

说明：`package.json` 已声明 `pi.extensions`，目录本身遵循 Pi package 发现规则，可直接作为本地 source 安装或用 `-e` 加载。

## 验证

单元测试（纯 Node，无需模型调用）：

```bash
node --test test/*.test.mjs
```

真实 Pi RPC 端到端验证（使用隔离的 `--agent-dir`、`--session-dir` 和本地 mock OpenAI 兼容服务，不修改全局配置）：

```bash
node scripts/e2e-rpc.mjs
```

端到端脚本要求 `pi` 在 `PATH` 中（也可用 `PI_BIN=/path/to/pi` 指定），会把本 package 安装到隔离的 `--agent-dir`（并单独验证 `-e <package dir>` 临时加载），用本地 mock OpenAI 兼容服务跑真实 `pi --mode rpc`，覆盖：

0. `pi -e <package dir>` 临时加载 → 写入 `[orca] ...` 会话名；
1. Orca 派单 preamble → 写入 `[orca] ...` 会话名；
2. 普通用户消息 → 不触发，`sessionName` 保持为空；
3. 已有 `sessionName` 的会话再收到派单消息（分别验证 `--name` 启动和会话中途 RPC `set_session_name`）→ 不覆盖原名；
4. 同一会话后续多轮消息（含第二条不同标题的派单）→ 只写入一次 `session_info`。

脚本只写 `.test-sessions/`，运行前后会比对 `~/.pi/agent/settings.json` 的 SHA-256，确认全局配置未被修改；完整结果写到 `.test-sessions/e2e-report.json`。在隔离 `--agent-dir` 加载整个 `pi-preset` 包时，`package.json` 声明的两个扩展都会被 Pi 1.12.0 发现并加载：`extensions/orca-worker-namer.ts` 正常响应派单事件，`node_modules/@xiongamao/pi-win32-no-right-click-paste/extensions/no-right-click-paste.ts` 在 Linux/WSL 与非 TUI 模式下静默跳过，stderr 为空且无 host-peer 警告。验证完成后可删除 `.test-sessions/`。

## 新增扩展 / skills / prompts

- **新增扩展**：在 `extensions/` 下新建 `<name>.ts`，`export default function (pi) { ... }` 注册事件或命令即可。`package.json` 的 `pi.extensions` 使用 `./extensions/*.ts`，新文件会自动被纳入；如需过滤，可改成显式路径数组。
- **单元测试**：在 `test/` 下新建 `<name>.test.mjs`，直接 import `.ts` 扩展并运行 `node --test test/*.test.mjs`。
- **新增 skills**：创建 `skills/<skill-name>/SKILL.md`。Pi 会自动发现约定目录；如需显式声明，可在 `package.json` 的 `pi.skills` 中配置路径或 glob。
- **新增 prompts**：创建 `prompts/<name>.md`。同样可由 Pi 自动发现，或在 `pi.prompts` 中显式列出。
- **新增 themes**：创建 `themes/<name>.json`，或在 `pi.themes` 中声明。

改动后可先跑单元测试，再用 `pi -e /path/to/pi-preset` 在隔离环境中验证，确认无误后再 `pi install`。
