# cindy-fx-plugin

这是一个 Cindy 插件，它把本机安装的 [fx](https://github.com/vercel-labs/fx) Agent 作为执行引擎，让 Cindy 任务通过 ACP 在本机运行。

启用后，Cindy 任务由本机的 fx 二进制执行，**消耗你的 fx 供应商额度而不是 Cindy AI 额度**，并可以使用你的 fx 配置暴露的模型——Vercel AI Gateway、ChatGPT 或 Grok 订阅、Google，或者 Ollama/OpenRouter 这类 OpenAI 兼容的自定义连接。

- [仓库](https://github.com/isaced/cindy-fx-plugin)
- [发布](https://github.com/isaced/cindy-fx-plugin/releases)
- [fx 上游](https://github.com/vercel-labs/fx)
- [fx ACP 文档](https://fx.sh/docs/using-fx/acp)

本插件与 Vercel Labs 和 fx 项目没有隶属关系。

## 目录

- [前置要求](#前置要求)
- [安装](#安装)
- [工作原理](#工作原理)
- [配置](#配置)
- [已知限制](#已知限制)
- [故障排查](#故障排查)
- [开发](#开发)

## 前置要求

| 依赖 | 说明 |
|---|---|
| Cindy | ≥ 0.1.155 |
| fx | `curl -fsSL https://fx.sh/setup.sh \| bash`（会安装到 `~/.local/bin/fx`；支持 macOS/Linux，x86_64/arm64），然后在终端运行 `fx login` 完成登录 |
| Node.js | ≥ 18，仅用于运行本插件的 worker/桥接脚本（Cindy 会为其提供运行时）。fx 本身是原生二进制，不需要任何运行时 |

## 安装

1. 先安装 fx 并登录（见上表）。用 `fx status --json` 验证，其中 `auth` 不是 `"missing"`。
2. 从[发布页](https://github.com/isaced/cindy-fx-plugin/releases)下载 `fx-x.y.z.cindy` 并在 Cindy 中安装，或者从源码打包（见[开发](#开发)）。
3. 打开一次插件设置页，确认引擎显示为已安装（含 fx 路径/版本）且模型列表已加载。账号、用量与模型开关在 **Cindy → 设置 → 模型供应商 → fx** 中管理。

更新时，把新的 `.cindy` 覆盖安装旧版即可。更新后插件的 brain 可能处于离线状态直到被唤醒——如果模型列表看起来没刷新，打开一次设置页即可（见[故障排查](#故障排查)）。

> **关于插件 id：** 1.0.x 已以插件 id `fx` 发布到 Cindy 插件市场，为保持升级连续性，id 刻意保持 `fx` 不变——改名已发布插件的 id 需要服务端迁移（`plugin-id-migrations.json` 及服务端 PR）。因此本插件在官方插件仓库中的目录也叫 `fx/` 以与 id 一致（官方契约要求目录名等于 `ghost.json.id`）。

## 工作原理

插件本身不实现任何模型逻辑。它做三件事：

1. **引擎发现与状态发布**（`main.js`，浏览器沙箱中的 brain）：启动及收到 harness 刷新事件时，检测本机 fx 二进制、探测可用模型、把 fx 的模式映射为 Cindy 权限档位，并通过 `PUT /harnesses` 把引擎状态发布给 Cindy。Cindy 渲染引擎和模型列表时只读这份已发布记录，不会在展示时回调插件。
2. **ACP 字节流转发**（`fx-acp.cjs`）：每个任务先定位 `fx`，再启动 `fx acp`，在 stdin/stdout 之间逐行转发 ACP JSON-RPC 字节流。绝大多数行原样透传，只有三处窄适配：
   - 命中已知分类的错误响应会被注入 `error.data._meta.cindy` 分类元数据（`usage-limit` / `auth-required` / `overloaded`）；
   - Cindy 的 `_session/steering`（任务中途插话）会被翻译为 fx 的 steering prompt（`_meta.fx.steer`），响应再映射回 Cindy 的 steering 结果，所以 fx 支持时任务中插话可用；
   - 独立成段的 `[context] ...` 通知 chunk 会被丢弃（这些是 fx 的上下文预算通知，Cindy 不声明 `session.notices` 时它们本会以正文形式混入回复）。

   退出时序会等 stdout 排空后再退出，确保最后一条消息不丢。
3. **Node worker**（`node/worker.cjs`）：JSON-RPC 处理，包括 `detect`（通过 `fx --version` / `fx status --json` 获取二进制、版本与登录状态）、`probeModels`（启动一个一次性的 `fx acp` 会话，读取其 `configOptions` 中的模型/模式列表，并顺带从 `fx models ls --json` 尽力补上各模型的推理档位）、`accountStatus`、`usage`（由 `fx usage --json` 映射而来）以及 `echo`。

```
Cindy ──stdin/stdout──> fx-acp.cjs ──spawn──> fx acp ──> 你的 fx 供应商
```

因为 fx 在 ACP 上已经把工具调用做了展开呈现（真实的 `name`、描述性的 `title`、顶层 `rawInput`、MCP 工具的 `_meta.fx.toolCall.mcp`），桥接不需要改写工具调用——这与那些把 MCP 调用包成通用元工具的 CLI 不同。

## 配置

插件不会继承宿主的全部环境变量。fx 会读取它自己的配置目录（`~/.fx`）和其中的凭据，登录状态通常就是这样传达的。若插件环境中存在以下变量，会被采用：

| 变量 | 说明 |
|---|---|
| `FX_PATH` | fx 二进制的路径，或包含 `fx` 的目录（支持以 `~/` 开头的展开） |
| `FX_HOME` | fx 配置目录。通常由 Cindy 的 `--cindy-account-dir` 为你设置；不要把它指向你的主目录（fx 拒绝 `FX_HOME=$HOME`） |

fx 二进制定位顺序：`FX_PATH` → `PATH` → `~/.local/bin/fx`、`~/.fx/bin/fx`、`/usr/local/bin/fx`、`/opt/homebrew/bin/fx`。

账号展示刻意只显示轻量信息：`fx status --json` 不暴露邮箱/用户名，所以账号行显示的是 fx 报告的團隊、已连接供应商或鉴权来源标签。

### 模式

Cindy 在已发布的 harness 条目中只接受自己的权限档位 id（`default` / `acceptEdits` / `auto` / `plan`），所以 brain 会把 fx 的原生 ACP 模式映射过去：

| fx 模式 | 发布为 |
|---|---|
| `ask` | `default`（逐项确认） |
| `auto` | `auto`（常规操作不询问；其余操作走 fx 的自动安全审查） |
| `full-access` | —（不发布；Cindy 的菜单末尾自带「全部允许」档位） |

发布的 `defaultMode` 跟随 fx 当前的模式。在 fx 里切换模式会由 fx 本身保存到 `~/.fx/settings.json`，终端会话里同样生效。

### 模型

模型探测读取 fx `session/new` 的 `configOptions`。Cindy 接受的已发布模型上限是 200 个——超过这个数字整条发布都会被拒绝——所以探测会截断到 200 个，并把当前会话的模型排在最前。（默认 AI Gateway 配置下 fx 可能会报约 274 个模型，此时发布的是按 fx 顺序排在前 200 个的那些。）推理档位会尽力从 `fx models ls --json` 按 id 补齐，并只保留 Cindy 的档位（`minimal`…`max`）；不报档位的供应商（包括大多数自定义连接）就只是没有档位选择器。

### 用量

当 fx 报告了 Cindy 用量快照能表示的内容时，会从 `fx usage --json` 映射过来：AI Gateway 的预算窗口、Codex 的限额窗口，或 Grok 的额度窗口（外加预付 USD 额度作为余额）。不报告这些的供应商（包括大多数自定义连接）就没有用量行。探测有节流（活跃期 5 分钟、空闲期 60 分钟缓存），且从不抛错。

## 已知限制

- **同账号远程工作区不支持。** `fx acp` 没有关闭 fx 内置工具的开关，所以 fx 会读写*这台电脑*上的文件，而不是远程工作区。为此 harness 不声明 `remoteWorkspace`，如果 Cindy 传入 `--cindy-remote-workspace`，桥接会以退出码 1 失败关闭。
- **跨账号访客工作区 v1 不支持**：`--cindy-guest-workspace` 同样失败关闭。
- **fx 只提供 macOS/Linux 版本**，所以引擎只能在 fx 本身能运行的系统上运行。
- **ACP 透传：** 除[工作原理](#工作原理)中的适配（错误分类、steering 翻译、`[context]` 通知过滤）之外，消息都是原样转发，所以 `fx acp` 本身不支持的特性这里同样不支持。一个 `fx acp` 连接同一时间只服务一个会话（fx 的限制），这与一个 Cindy 任务一个进程正好对应。
- **不声明聊天渠道权限闸（permissionGate）：** 桥接不声明 Cindy 的 `permissionGate` 能力，因为 fx 在其内部直接执行内置工具，无法诚实地承诺“每个工具调用前都经宿主批准”。普通直连任务不受影响；需要该能力的受限聊天渠道轮次会提示引擎不支持。

## 故障排查

**模型列表为空。** Cindy 渲染模型列表时只读 brain 最后一次发布的状态，所以需要 brain 先被唤醒并成功发布一次。打开一次插件设置页（会唤醒 brain 去检测 fx 并发布），等几秒后再重新打开模型选择器。同时确认设置页显示引擎已安装且已登录；如果找不到 fx，请设置 `FX_PATH`（见[配置](#配置)）。

**发送消息后没有回复。** 先单独验证 fx：`fx status --json` 的 `auth` 不应是 `"missing"`，`fx ask "hi"` 应能正常回答。然后重装最新 `.cindy`（桥接/worker 入口必须与已安装版本一致）再试。如果仍然挂住，记下时间并查看对应时段的 Cindy 日志——桥接和 worker 的诊断输出走 stderr，Cindy 在主日志里只记录脱敏版本。

**显示未登录。** 在终端运行 `fx login` 登录（或者 `fx login vercel --api-key` / 设置 `AI_GATEWAY_API_KEY` 以使用 API Key），然后刷新设置页。`fx acp` 本身无法打开登录流程。

**Cindy 传入很多 MCP 工具。** fx 默认只会把客户端 MCP 工具 schema 常驻加载到 `mcp_selected_schema_bytes` 预算（64 KiB）以内；超出预算的工具仍可通过 fx 的 toolbox 搜索按需调用，不会丢失。这是 fx 正常的上下文预算行为。

## 开发

运行测试（不需要网络，也不需要 fx 额度——使用假的 `fx` 二进制，其中包含模拟 Cindy 通过 bootstrap 用 `require()` 加载入口的回归测试）：

```bash
node --test tests/
```

把发布包打包出来（`.cindy` 本质上是一个 zip，输出到 `release/`）：

```bash
./scripts/package.sh   # 输出 release/fx-<version>.cindy，版本号从 ghost.json 读取
```

发布约定：打包好的 `.cindy` **不提交到 git**（`release/` 和 `*.cindy` 已被 gitignore）。发布由 [`.github/workflows/release.yml`](.github/workflows/release.yml) 自动化：改 `ghost.json` 的 `version` → 本地用 `./scripts/package.sh` 和 `node --test tests/` 做 sanity check → 提交并推送 → 打 `v<version>` tag（必须与 `ghost.json` 一致）并推送 tag。workflow 会校验 tag 与版本号一致、重新构建、检查包内容，然后发布带 `fx-<version>.cindy` 附件的 GitHub Release（发布说明由提交记录生成）。

```
ghost.json           插件清单（id fx、harness 声明、locales、图标）
icon.png             插件图标（为本插件原创的 "fx" 字标，并非官方 fx logo）
locales/             en / zh-CN / ja / ko 的清单字符串（name、description、whenToUse、工具描述）
provisioning.json    官方仓的 provisioning 条目（fx 的 opt-in 受众）
main.js              Brain：CLI 检测、模型探测、状态发布（浏览器沙箱）
fx-acp.cjs           ACP 入口：定位 fx、启动 `fx acp`、转发字节流
fx-acp-lib.cjs       桥接辅助（fx 定位、错误分类、steering、参数解析）；无副作用
node/worker.cjs      Node worker（detect / probeModels / usage / accountStatus / echo RPC）
node/worker-lib.cjs  Worker 辅助（fx 定位、状态/用量映射、探测解析、efforts）；无副作用
settings.html/js     设置页：状态展示与手动刷新
tests/               node:test 测试集（桥接、worker RPC、用量/账号映射、bootstrap 加载、清单就绪检查）
scripts/package.sh   构建 release/fx-<version>.cindy
```

本插件已按 [makecindy/cindy-official-plugins](https://github.com/makecindy/cindy-official-plugins) 的规范准备（四语言 locale 齐全、opt-in provisioning 条目、清单契约校验通过），可作为 `fx/` 目录贡献到该仓库。提交时有两项仅适用于官方仓库的调整：复制目录时不要带本仓库的 `LICENSE`（官方版本打包会注入仓库的 Apache-2.0 `LICENSE`/`NOTICE`，且契约校验拒绝插件自带的副本），PR 的提交需要带 DCO 签名（`git commit -s`）。

## 许可证

MIT。fx 本身是独立的 Apache-2.0 项目（https://github.com/vercel-labs/fx）。
