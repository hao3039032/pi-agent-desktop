# Distro：本 fork 的发行层

本仓库是 [abcwyc/pi-agent-desktop](https://github.com/abcwyc/pi-agent-desktop) 的 fork，目标是让目标用户**装一个安装包就能用**：不需要 Node.js、npm、git，不需要跑任何脚本。所有 fork 改动集中在新文件里，对上游文件的修改只有十几行调用，方便合并上游。

## 用户得到什么

- 9 个扩展包（pi-subagents、pi-web-access、pi-model-images、read_ext、pi-omp-advisor、@codella/pi-prompt-plan、@gotgenes/pi-permission-system、@erichll/pi-auto-review、pi-permission-yolo-toggle）已预装，首次启动自动接入；Plan 工作流是纯提示词模板（`/plan [任务]`，包固定在 `0.2.2`），不是只读门禁也不是沙箱（详见下文「Plan 工作流」）；macOS 的目标架构 `ripgrep` 随包携带（服务 Pi 的 grep 搜索，无需 Homebrew），Linux 的搜索用系统的 `ripgrep`；旧沙箱插件（bubblewrap/socat）已随 Plan 扩展一起退位，仅当用户自己保留/重装旧沙箱类插件时才需自行满足那类依赖；子代理默认运行时限 60 分钟（pi-subagents 内置 30 分钟，通过 `extensions/subagent/config.json` 的 `timeoutMs: 3600000` 覆盖，并在截止前 5 分钟启用收尾检查点）；Code mode 默认常开（一次性种入 `+codemode` 到全局 `defaultTools`，仅当用户没有自己的选择；分类器/图像模型只能从 codemode 脚本调到）；MCP 不再走 pi-mcp-adapter，改用 pi 官方内置 MCP（设置 → MCP 管理 `~/.pi/agent/mcp.json`），老安装升级时自动迁移（见下）；
- 权限系统（@gotgenes/pi-permission-system 门禁 + @erichll/pi-auto-review 模型裁判），默认配置首次种入 `extensions/pi-permission-system/config.json` + `extensions/pi-auto-review/config.json`（已存在的不动；配置在 session_start 读取，改完需重载会话）：
  - **决策链**：`authorizerChain: ["yolo-session", "pi-auto-review"]`，默认先 YOLO。YOLO 由随包的 `pi-permission-yolo-toggle`（`git:github.com/hao3039032/pi-permission-yolo-toggle`，pikujs 版本的 fork）提供：它是一个名为 `yolo-session` 的 authorizer 链路，本会话 YOLO 开着时每个 ask 直接 allow（deny 硬拒不受影响；`external_directory`/`path` 面上的 allow 被有界委托降为 defer，发行配置里这两个面本就是 allow，不会问），关着时 defer 交给下一条链路；新会话默认开，`/yolo`（TUI 里还有 Ctrl+Alt+Y）按会话切换，状态写进会话条目（`pi.appendEntry`）重启不丢，`--yolo` 启动参数可强制整次运行开启。开关的默认值在 `extensions/pi-permission-yolo-toggle/config.json`（`defaultEnabled` / `statusOn` / `statusOff`），**发行版不种入这个文件**，走扩展自己的默认（开）。若用户已经安装 pikujs 原版，种子保留原版、不追加随包 fork；后装原版时只清理 seeder 自己写入的 fork 注册，不记作用户主动删除，移除原版后仍可重新种入。原版默认关，且不会套用 fork 迁移写入的 `defaultEnabled` 配置。不再用 `yoloMode: true`：@gotgenes/pi-permission-system 45 起 auto-approve 取代了 yolo，这个键「仍接受但不再读取」（启动会警告），种入配置里已删掉，老安装由 v0.8.704 迁移改到链路上（见下）。`read/grep/find/ls/path` 直接放行；关闭 YOLO 后其余 ask 由裁判模型 `lw/deepseek-v4.1-flash`（已加入 provider 模型表，使用该模型自己的 OpenAI API 与 DeepSeek thinking 兼容配置）审核，裁判不可用/失败时直接拒绝（`failureMode: deny`，fail-closed，也是包默认）。落到人工的弹窗 `promptTimeoutMs: 120000` 后无人应答即判否——子会话的弹窗没有人看得到，不设定时会把子代理挂死。`/auto-review-approve` 可精确重试非 critical 否决，`/auto-review-break-glass` 是 critical 否决的唯一人工出口。45.x 自带的 `/permission-system:auto-approve`（`--auto-approve`）是进程内、按会话、不落盘的另一个开关，发行版不用它：它排在整条 authorizer 链之后，开着也要先付裁判模型的调用。子会话不需要单独装 toggle：权限系统仅把已注册 announcement、或携带父会话标识且确实走转发的子会话 ask 交给服务它的父会话裁决（它的文档「Loading asymmetry」：链路只在我方裁决节点上生效）；只有这些请求的 `yolo-session` 链由父会话接管，不能据此推断所有后代都被覆盖。
  - **确定性硬拒**（bash 面，全锚定通配、区分大小写）：`rm` 删 POSIX `/`、`~`、Git Bash 盘符挂载 `/c` `/c/`、任意盘根 `?:\`；`mkfs*`；`dd` 写 `/dev/*` 或 `\\.\` 物理盘；`format ?:`、`Format-Volume`、`Clear-Disk`、`Remove-Partition`、`Remove-Item … ?:\`（PowerShell 不区分大小写，各列常见、全小写、全大写三种拼法）。`shellTools` 把 `powershell` 映射进 bash 执法栈（pi 的 PowerShell 工具输入参数同为 `command`）。**未覆盖的拼法落到 ask→裁判，不是放行**：绝对路径写的家目录（`rm -rf /home/<user>`、`C:\Users\<user>`，glob 写不出用户名；裁判自己的硬拒只认 `/`、`~`、`$HOME`）、其他大小写混写。
  - **子会话覆盖**（`lib/permission-system-package.ts`）：**历史记录（M4 之前）**——会话改跑 `pi --mode rpc` 子进程后，本仓库不再向子会话注入扩展，`findSecurityExtensionPaths` / `findSecurityExtensionEntries` 已无调用方（只剩测试覆盖）；上述已注册 announcement 或携带父会话标识且确实走转发的子会话 ask，才由权限系统交给服务它的父会话裁决（见上「决策链」）。以下为当时的机制：子会话默认不加载 ambient 扩展，三条创建路径各自显式带上门禁 + 裁判——Pi Web 内置子代理（`lib/subagent-runtime.ts`）与子代理会话重开（`lib/rpc-manager.ts`）把包目录作为 `additionalExtensionPaths` 注入（`noExtensions` 下只加载这些 CLI 通道路径）；pi-subagents 包用自己的加载器建子会话，前台子代理从不加载 ambient 扩展，故由 `lib/required-child-extensions.ts` 在每个非 Chat-only 会话启动时用它的宿主 API `registerRequiredChildExtensions` 登记入口文件（前台/后台/嵌套/恢复启动都会加载，`extensions: []` 也去不掉；会话销毁时注销）。用户卸载门禁后不再注入，reviewer 不会脱离 gate 单独加载；这两个安全包无视条目级资源过滤器。已知残留：用户若在 `extensions/subagent/config.json` 配了 pi-subagents 自己的 `permissions` 规则，它会在 `agentDir/extensions/pi-permission-system`（只有种入的 config，无 `package.json`）找门禁包并报错——发行版不种入该字段，默认不触发。
  - **审计**：权限审查日志在 `extensions/pi-permission-system/logs/`，裁判决策统计在 `extensions/pi-auto-review/policy-audit.sqlite`（脱敏聚合，`/auto-review-policy-audit` 查报告）。
  - **信任边界**：裁判在包根目录落在会话工作区内时拒绝加载；Windows 上应用装在用户目录下，工作区选家目录或盘根时会误中，因此服务启动时设 `PI_AUTO_REVIEW_ALLOW_UNTRUSTED_DEV=1`（`lib/distro/runtime-env.ts`，显式设 `0` 可恢复严格检查）。代价：发行配置 `path: allow` 下写操作本就不经 ask，裁判的 protected-write 硬拒够不到，agent 可以改写两份安全配置（门禁自己的 config 本就不在任何保护清单里）；要堵住得收紧 `path` 规则，这时应同时把该变量设回 `0`。
- pi-omp-advisor 的模型与设置沿用开发机：WATCHDOG.yml（首次种入，`main: false`，按需 `/advisor on`），advisor 模型 `lw/deepseek-v4.1-flash`（已加入 provider 模型表，使用该模型自己的 OpenAI API 与 DeepSeek thinking 兼容配置；已有安装不被首次种子覆盖，旧默认模型由下述发行版本迁移定点更新；已有 `WATCHDOG.yaml` 时不另种 `.yml` 文件）；
- 搜索默认使用 Exa（`provider: "exa"`）：`exaBaseUrl` 从用户保存的服务地址派生（`+ /exa`，不硬编码域名），`exaApiKey` 复用平台 Key（不是上游 Exa Key），Exa 的服务端权限/计费由网关管理，客户端不发测试网络请求。保留 Gemini grounded search 的 `searchModel: "gemini-3.8-flash"`、服务凭据及 YouTube/视频处理配置，供用户自行切回 Gemini 或处理媒体；`gemini-3.5-flash-lite` 模型仍保留，不把多模态接口替换成 DeepSeek 聊天接口。摘要和查询改写使用 `lw/deepseek-v4.1-flash`；摘要仅在相应 workflow 启用时生成，发行默认 `workflow: "none"`（不自动摘要，需要时用户自行开启 auto-summary）。`webSearch.defaults` 只在保存服务表单时补齐缺失键，已有 `web-search.json` 里用户自己的 `provider` / `workflow` 不会被表单默认值覆盖；旧发行默认切换由 v0.8.503 迁移处理；
- 首次启动弹窗填写服务地址（Base URL）和 API Key，之后在 设置 → 通用 → 服务配置 修改。地址变更只改一处，`models.json` 和 `web-search.json` 同步更新（含 Exa 地址/Key，但用户自定义或只配了单边的 Exa 成对保留，不混搭）；弹窗里的「使用国内 npm 镜像」勾选把 `registry.npmmirror.com` 写进 `settings.json` 的 `npmCommand`（插件安装走它），并镜像到进程环境 `npm_config_registry`（`npx skills add` 继承），服务启动时从 settings 恢复，用户自己设过的环境变量优先；
- Windows 自带 Git Bash（pi 的 bash 工具和 `git:` 扩展包需要）；
- 应用内安装/升级插件不再需要系统 npm。

## 布局

| 路径 | 作用 |
|---|---|
| `distro/distro.json` | 唯一配置入口：provider（LW）的模型表与会话亲和 compat（`provider.compat`，网关按稳定 `x-session-id` 识别同一会话）、Pi 扩展列表（`packages`）、仅随包安装的运行依赖（`runtimePackages`，当前为空，机制保留）、默认值、web-search 默认值、随包 JSON（`agentFiles`）、`WATCHDOG.yml` 等文本文件（`agentTextFiles`）、`app`（改名、更新指向）、`revision`（发行修订号） |
| `scripts/distro-seed.mjs` | 构建时把扩展包装进 `src-tauri/resources/pi-seed/`，并写 `manifest.json`（含 `seedVersion`）和 `bin/npm` shim。git 包去掉 peer 依赖和 `.map`/`.d.ts` 以减小体积 |
| `scripts/distro-ripgrep.mjs` | macOS 按 Rust target triple 下载固定版本的官方 ripgrep 归档，核验固定 SHA-256 与 Mach-O 架构，将 `rg` 及许可证放入 `resources/ripgrep/`；支持 Apple Silicon 和 Intel 交叉构建 |
| `scripts/distro-portable-git.mjs` | Windows 构建时下载 PortableGit（版本和 sha256 写死在脚本里），解压、裁剪文档/翻译后放进 `resources/git/`。`post-install.bat` 保留，由运行时执行 |
| `scripts/distro-build-config.mjs` | 发版时生成 `tauri.distro.conf.json`（改名、identifier、updater 指向本仓库、附加 resources），并把版本号写成 上游X.Y.Z×100+revision。`updateMirrors` 列出公共加速镜像（ghproxy 形式），会以镜像前缀形式追加到 updater 的 endpoints（直连 github.com 恒为首位，插件按序尝试），空数组则仅直连 |
| `scripts/pi-cli-release.mjs` | 发版时按 **Rust target triple** 挑上游 pi 发版的归档（darwin/linux 为 `pi-*/{arm64,x64}.tar.gz`，Windows 为 `pi-*.zip`），用该发版自己的 `SHA256SUMS` 校验后解包；包里布局不同（tar 是 `pi/pi`，zip 是扁平的 `pi.exe`），脚本统一落到 `resolvePiExecutable()` 认的文件名并导出 `PI_CLI_SOURCE` |
| `scripts/distro-reset-revision.mjs` | 合并上游后若版本变化，把 `distro.json` 的 `revision` 重置为 1（revision 按上游版本分别计数，`distro-sync.yml` 自动执行，也并入 merge commit） |
| `lib/distro/` | 运行时：PATH 注入（随包 ripgrep、npm shim、Git Bash）、首次启动种子（packages 重写、默认值、`WATCHDOG.yml`）、退役包清理与 /plan 模板冲突协调（`packages.ts`）、服务配置读写、一次性迁移（`mcp-migration.ts`、`lazy-tool-activation.ts`）与发行版本迁移登记表（`release-migrations.ts`） |
| `components/distro/` | 首次启动弹窗 + 设置里的服务配置表单 |
| `app/api/distro/` | `GET/PUT /api/distro`：服务配置状态与保存（不回传 key） |
| `deploy/litellm-passthrough/` | LW 中转的线上注册管理（`manage.mjs`：check/apply/verify/rollback，只碰 `pi-agent-desktop-releases` 一条，master key 只从容器环境读；离线测试与风险说明见该目录 README） |
| `lib/distro/subagent-tools.ts` | 随包子代理角色的工具白名单种子（见「运行时行为细节」）；`scripts/distro-subagent-tools.mjs` 是打包时的对照门禁 |
| `.github/workflows/distro-release.yml` | 发版：三平台四目标构建（macOS 双架构交叉编译）、签名、上传（fork 自有，上游的 release.yml 未动） |
| `.github/workflows/distro-sync.yml` | 每日检查上游 release，合并→跑检查→推送→触发发版 |

构建产物 `resources/pi-seed/`、`resources/git/`、`resources/ripgrep/`、`tauri.distro.conf.json` 均在 `.gitignore` 中，不进仓库。

## PATH/npm 镜像与 GitHub 加速

镜像**只有一个配置来源**：`distro/distro.json` 的 `updateMirrors`（当前自建的 `gh.hao3039032.work` 居首，其后是公共的 `gh-proxy.com`、`ghproxy.cn`；自建镜像是 `deploy/gh-mirror-worker/` 的 Cloudflare Worker，只放行本仓库，部署与维护见该目录 README）。同一条列表供给两条链路，所以清单和安装包不会各自漂移；`scripts/distro-build-config.mjs` 校验它（重复、超过 3 个、非法 host 都直接让发版失败），服务端与原生安装器各自用同一套规则再校验一次。

- **检查更新**（`lib/app-updates.ts` + `lib/update-mirrors-server.ts`）：先直连 `api.github.com`，再试 github.com 的 release 重定向探测，都失败才按序试镜像的 API 透传。服务端在**运行时**读 `distro/distro.json`（发行版把它拷到 server 根目录；源码树读 `distro/distro.json`），`PI_UPDATE_MIRRORS` 环境变量优先，**设为空字符串即禁用镜像**（与未设置不同）——这个变量**只影响服务端这一次检查**，安装器用的是构建期编译进去的列表。整次检查共享一个总时限，不是每个源各等一个超时。镜像返回 404、403 或 HTML 只说明该源不可用，换下一个；只有直连 `api.github.com` 的 404 才是"确实没有发布"。
- **安装包下载**（`src-tauri/src/update_install.rs`）：原生命令 `install_available_update` 复用 tauri-plugin-updater 的 `Update::download`，**自动线路**下先直连清单里给的 github.com 资产 URL，**传输失败**才换成镜像前缀 URL 重试**同一个 Update**（同一个签名、同一个版本）。清单获取也是逐源独立尝试：某个镜像回了 HTML 或坏 JSON 只算这个源不可用，不会像插件的多 endpoint 循环那样直接中断。每次下载都会走插件自己的 minisign 校验；`distro-build-config.mjs` 把同一份 `updateMirrors` 写进构建环境（`PI_AGENT_DESKTOP_UPDATE_MIRRORS`），本地构建没有该变量，因此只用直连。
- **用户可选下载线路**（设置 → 通用 → 版本与更新）：更新卡内的 AppSelect 列出 `自动`（默认，即上面的直连优先 + 失败回退）、`GitHub 直连`（仅直连）、每个已配置镜像 host，以及本发行版自己的 `LW 中转`。选项来自原生命令 `list_update_sources`（`update_install.rs`，读自己编译的白名单；无 updater key 的构建返回空列表，选择器隐藏），前端不自行拼凑域名。`lw` 条目带一个非敏感的 `available`（本次启动是否具备读取凭据的本地通道）；**保存的 Key 是否真的可用**另由 `GET /api/desktop/update-availability`（`lib/distro/update-proxy.ts` 的 `readUpdateAvailability`，与凭据通道同一套校验，只回原因、不回 Key 与地址）判断：不可用时该选项 disabled 并显示具体原因（未配置 / 地址不符 / 非字面量 Key / 配置不可读），已选 `lw` 时**保留该选择**、显示原因、不向 shell 发一次已知会失败的检查，也绝不回退到镜像/直连（只有请求失败、读不到状态时才照旧交给 shell 判定）。**手动线路的语义是"仅走所选"**：清单获取和安装包下载都只走该源，不会先慢直连，也绝不悄悄换源；失败后用户可改线路重试。选择持久化在 `APP_PREF_KEYS.updateDownloadSource`（localStorage，不存在即自动）。**范围**：桌面版里应用的更新检查与安装都按所选线路走原生命令，卡片上的当前版本、最新版本、链接与结论全部来自该线路（链接是固定的 release 列表或原生报告的那个版本对应的 tag）；**只有**网页里或没有 updater key 的构建才回退去读服务端的周期发布信息（那时没有原生命令，也不提供安装按钮）。前端只提交一个由 shell 白名单给出的线路 id（`auto`/`direct`/`mirror:<host>`/`lw`），不能提交任意 URL、镜像 host、Key、签名或目标；shell 对未知 id 以 `source` 类失败拒绝，绝不静默回退。已保存的线路在新构建中不存在时，UI 回退为自动并显示提示（不把未知 id 发给 shell）。切换线路会立即作废旧请求（单调请求号 + 卸载清理），并清空上一线路的结论与错误；下载/安装期间选择器 disabled，`onBusyChange` 仍由升级进度驱动不变。
- **信任边界要说清**：`latest.json` 清单**本身没有签名**。所以清单里的资产 URL 在发出任何请求之前会被严格校验（https、`github.com`、本仓库、tag 必须等于 `v<声明版本>`、单一文件名、无端口/凭据/查询/片段/编码路径分隔符）；镜像只能对**通过校验的**那个 URL 加前缀。真正的信任来自下载字节的 minisign 校验和版本比对。
- **版本绑定的实际强度**：插件在签名带版本且与清单不一致时无论开关如何都会拒绝；`requireSignedVersion` 当前**未开启**，因此签名不带版本的旧式产物不会被这条单独挡住（上游据此修复过绕过，配置说明见插件 `config.rs`）。当前的发布链路由 tauri-action 签名，产物带版本。
- **失败语义**：只有传输类失败（连不上、超时、非 2xx）才会换下一个源（且仅自动线路会换；手动线路没有下一个源，直接报告本次尝试的 host）。签名、平台缺失、安装失败是**对这次更新本身的判定**，立即中止：不换源重试，也不提供绕过校验的手动安装入口。手动线路不能绕过任何校验：资产 URL 仍先过 `canonical_asset_error`，镜像仍只能对通过校验的 URL 加前缀，自动线路的量级/时限/重试预算不变。清单读不出（HTML/坏 JSON）单独作为"读不到更新信息"上报，不谎报成网络故障或本地安装失败。前端只被动接收进度和结果，除上述白名单线路 id 外不能传下载地址、镜像表、签名或目标。
- **镜像能做什么、不能做什么**：它能拖慢或拒绝更新，也能把清单指向别处——但别处同样过上面的 URL 校验和字节验签，所以改不了最终装进去的东西。一个镜像返回坏字节会让这次更新以验签失败终止（可用性代价，采用 fail-closed）。镜像确实会看到本机 IP 与 `User-Agent`（含应用版本）。
- 镜像域名只接受纯 `host[:port]`（端口 1–65535），因此配置项不可能变成任意 URL 的开放转发。公共镜像会失效，所以是"列表 + 失败回退"而不是单点；本项目没有验证过任何第三方镜像的实际可用性。

### LW 线路（自有中转，`lw`）

本发行版自带一条不依赖本机访问 GitHub 的更新线路：网关（`https://ai-new-api.91prize.com`）把 `/pi-agent-desktop` 前缀转发到本仓库的 `releases`，客户端只需要能连上网关。

- **单一配置源**：`distro.json` 的 `updateProxy`（`serviceOrigin` + `pathPrefix`）是唯一来源。`scripts/distro-build-config.mjs` 严格校验它（https、无端口/凭据/查询/片段、origin 不带路径、prefix 恰好一个路径段），并把 `origin + prefix` 通过 `PI_AGENT_DESKTOP_UPDATE_PROXY` 编译进 `src-tauri/src/update_proxy.rs`；运行时不读任何 URL 文件、环境变量或页面输入，只再校验一次编译进来的值。转发目标是 `https://github.com/hao3039032/pi-agent-desktop/releases`（`app.repository`），线上注册见 `deploy/litellm-passthrough/`。
- **两个 URL，没有第三种形状**：清单是 `<base>/latest/download/latest.json`，资产是 `<base>/download/v<版本>/<文件名>`。资产 URL **仍然先**通过 `canonical_asset_error`（https、github.com、本仓库、tag 必须等于声明版本、单一文件名、无端口/凭据/查询/片段/编码分隔符），再从固定的 `/releases` 前缀映射过去；不做正则替换，也不接受任意前缀。
- **网关权限**：有效 LW Key 之外，LiteLLM 还要求 Key 或所属团队的 `allowed_passthrough_routes` 包含 `/pi-agent-desktop`。线上沿用 Exa 的团队授权范围，保留 `/exa` 后追加该前缀；新团队需单独授权。桌面的本地配置检查不验证这项远程权限，缺少授权仍会收到 `auth` 类 403。当前部署版本的管理 API 对权限修改有 Enterprise 限制，本次经操作者明确授权仅事务修改了对应数据库路由列表；配置备份、缓存生效与验收记录见 `deploy/litellm-passthrough/README.md`，端点管理脚本不自动修改团队权限。
- **凭据只在 LW 请求上**：保存的 LW Key 由捆绑服务进程读取（见下），只作为 `Authorization: Bearer` 加到发往网关 origin 的请求上；直连 github.com 和公共镜像的请求从不带它。LW 请求禁用客户端重定向（`configure_client` + `redirect::Policy::none()`）：GitHub → CDN 的跳转由网关服务端完成。
- **凭据通道**（`GET /api/desktop/update-credentials`，`lib/distro/update-proxy.ts`）：Rust 每次启动生成一个新的内部随机 token，只通过进程环境交给捆绑 Node，**不经 IPC/前端/日志**；Node 在 `instrumentation-node.ts` 最早处把它从 `process.env` 移除（agent/MCP/终端子进程不可能继承）并存进 server-only `globalThis`（容忍 HMR）。路由要求 `isLocalRequest` + 旧 desktop token + 新内部 token 三者同时成立：LAN/relay、普通浏览器、以及"只拿到 desktop token 的 WebView"都被拒；`proxy.ts` 只对这一个精确 GET、且内部 token 正确时豁免浏览器密码，不放开 `/api/desktop`。内部 token 缺失即 fail closed（开发服务器没有 bypass）。Rust 只用**本次启动可信 URL 的端口**构造固定 `http://127.0.0.1:<port>` 请求：禁代理、禁重定向、10s 超时、有界 body；失败按 credentials/auth 分类，不谎称网络不可达。
- **服务端只承认字面量 Key 与官方 origin**：`models.json` 里 `lw` provider 的 `baseUrl` 去掉 `/v1` 后必须严格等于 `updateProxy.serviceOrigin`（http、端口、凭据、查询、片段、额外路径都不接受），`apiKey` 必须是字面量（`$ENV`、`!command` 明确拒绝，不求值也不发送）。错误只返回机器可读原因与固定句子，不带坏 JSON 的内容。**不声称**这条通道能抵御同权限的任意本地代码：它防的是浏览器页面、LAN/relay 客户端以及"页面能读到的 desktop token"。
- **原生检查**：`check_available_update(source)` 与 `install_available_update(source)` 共用线路解析、凭据获取、清单与版本判定。插件 `check()` 把"清单不是更新"和 `204 No Content` 都压成 `None`，所以 shell 用 `version_comparator` 记下清单真正声明的版本再自己比较：有清单但版本不更高 = 已是最新（带版本）；只有受信任的 github.com 端点的 204 才算"没有更新"，镜像/LW 的 204 只是死候选。检查**只返回展示状态**（状态、当前/最新版本、读取来源 host），不返回下载 URL、Key 或可安装对象；不下载资产，也不借助另一个 GitHub API 取摘要。安装前重新读凭据与清单（不沿用页面那次检查的结果），签名失败、版本绑定不一致、平台缺失都 fail closed，不提供绕过验签的入口。
- **错误分类**：`auth` 只对 LW 线路的 401/403（网关拒绝该 Key）成立；下载路径的错误状态从 `Error::Network` 文本里恢复并有测试，检查失败时额外探测一次真实状态，绝不把"Key 被拒"写成"网络不可达"。`credentials` 表示本地配置/通道问题（未配置、地址不符、非字面量 Key、通道缺失）。这两类都不换源重试。
- **设置页状态**：桌面版在切换线路以及保存 LW 服务配置（`lib/distro/service-config-events.ts` 的进程内通知）时重新执行原生检查；一次检查的请求号单调递增，迟到的旧结果不会覆盖新结果。

## 音视频读取（read_ext）

- LW 随包的 Astra 改为 `gpt-6.3-astra`（Responses，105 万上下文），首选模型仍为 `glm-5.4`。升级按既有模型合并规则补齐新版，不删除旧安装已保存的 `gpt-6-astra` 或修改用户的首选项。
- 仅在缺失时创建 `~/.pi/agent/read_ext.json`，和插件安装助手一样为 `*/gpt-6.3-astra` 开启音频及本地视频抽帧。这不是白名单；其他模型沿用插件默认值。媒体会发送给当前模型服务。完整音频直接读取，视频抽帧和音频剪辑使用随包的 FFmpeg、FFprobe，无需另行安装。仍可在配置中用 `localVideo.ffmpegPath` 和 `localVideo.ffprobePath` 指定其他版本。
- 完整种子构建按目标架构下载 [Shaka Project 的 FFmpeg 和 FFprobe n8.1.2-2](https://github.com/shaka-project/static-ffmpeg-binaries/releases/tag/n8.1.2-2)，逐文件验 SHA-256，在构建机用实际二进制验证 Opus 编码和 `fd:` 读取。两个程序与 GPLv3 许可、源码及构建说明一起安装在 `resources/pi-seed/ffmpeg/`，只对桌面服务及子进程前置 PATH，不修改系统。升级时同步更新 `scripts/distro-ffmpeg.mjs` 的固定哈希、`distro/ffmpeg/SOURCES.txt` 和发版说明。
- 私有仓库无需公开。`distro.json` 的 `readExtCommit` 固定完整提交；更新时只改这个 SHA，保留包身份。发行包只取该提交的 `package.json` 和 `src/`，不取 Git 历史、测试或安装脚本。**公开安装包的使用者能看到这些运行时代码**，运行时不需要仓库权限。
- 本地 `npm run distro:seed` 使用 Git 的 HTTPS 凭据，或用 `PI_READ_EXT_DIR` 指向已有的 Git 仓库（需包含指定提交，不读取未提交改动）。普通 CI 用 `npm run distro:seed -- --public-only` 测试公开包，不接触密钥；正式发布和 Mac 测试构建必须能读取私有包。

## 运行时行为细节

- **扩展与随包依赖分离**：`packages` 才会写入用户的 Pi `settings.json.packages`；`runtimePackages` 只参与构建安装与版本清单（当前发行版没有这类依赖，机制保留），绝不能作为 Pi 扩展加载，两组包都保留在 `pi-seed/`，manifest 分列记录。v0.8.203/204 曾把 Sandbox Runtime 放进扩展列表，导致会话启动时 `Failed to load extension …/sandbox-runtime`、pi 退出 code 1。启动协调（`lib/distro/packages.ts`）会移除 runtime 包与**已退役包**对应的随包路径注册（支持旧安装路径、重复项、对象项、Windows 分隔符以及状态文件丢失，按精确的 `/pi-seed/<相对路径>` 识别而不是只看状态记录），不删除磁盘文件，也不碰用户自己添加的 npm/git 源或独立本地路径。`lib/distro/seed.test.mjs` 使用真实 SDK 加载器验证修复前失败、迁移后扩展正常加载；发布及 Mac 测试工作流必须先 `distro:seed` 再 `desktop:verify`，否则验证根本不包含随包扩展集。
- **种子**：服务启动时（`instrumentation-node.ts` → `initDistro()`）检测 `resources/pi-seed/manifest.json`，把用户 `settings.json` 的 packages 指向包内副本。匹配规则见 `lib/distro/packages.ts`：npm/git 源忽略版本号，本地路径按 `/pi-seed/<相对路径>` 识别（换安装目录也能跟上）；用户手动删掉的包不会自动加回来（记录在 `~/.pi/agent/desktop-distro.json`）；**从发行包里移除的包**会把指向包内副本的条目剪掉（不留悬空路径），且不当作「用户删过」记仇，将来重新捆绑时会重新种入。**已有安装的去重识别是按包身份**：同一 npm 包的任何版本变体、同一 git 仓库的已知源形式（带 ref、https 变体等）都算「已装」，不会追加第二份；指向其他本地路径的独立安装没有可靠的包身份可认（`packageKey` 对本地路径返回 null），不做去重保证。`agentFiles` 只在目标文件不存在时写入（`legacyAgentFiles` 机制保留，供下一个需要同样守卫的包使用，当前未使用）。imagegen 的配置 `pi-model-images.json` 同样只在缺失时从已配置的服务地址（`+ /v1`）和 key 种入，已存在的不动，后续地址变更由服务表单同步。
- **一次性迁移（Code mode 常开，revision 9）**：`settings.json` 没有 `defaultTools` 键时种入 `["+codemode"]`（`lib/distro/seed.ts`，记录在 `migrations.defaultTools`，在 SettingsManager flush 之后写入，避免内存快照覆盖）。用户自己选过工具列表（键存在）则完全不动；之后在 GUI 里切回「automatic」会删键，迁移不重跑，不会覆盖用户选择。
- **一次性迁移（子代理工具清单）**：pi-subagents 的 `tools` 是**替换式白名单**（`+name`/`-name` 只在 Pi 的 `defaultTools` 里有效），所以父会话的 `+codemode` 不会给任何随包子代理角色 Code mode。`distro.json` 的 `subagentTools` 列出 7 个原生角色（worker/delegate/scout/reviewer/oracle/researcher/evidence-auditor）的完整工具清单，`lib/distro/subagent-tools.ts` 一次性写入 `settings.json` 的 `subagents.agentOverrides.<role>.tools`（`seed.ts` 在 SettingsManager flush 之后、用 `updateGlobalSettings` 的锁写）。已有 `tools` 键（含空数组）的角色原样保留、`disabled: true` 的角色保持禁用且不写清单、其余字段（`model`/`thinking`/`output`…）与其他 `subagents` 键不动；`subagents` 或 `agentOverrides` 本身不是对象（手写成别的形状）时原样保留并记日志，不猜不重建。完成标记是 `desktop-distro.json` 的 `migrations.subagentTools`：写入成功**且没有无法读取的条目**才标记；坏/被锁的 `settings.json`、以及 `subagents`/`agentOverrides` 不是对象的情况都不标记，下次启动重试（修好文件即可，已写入的有效角色是幂等的）；用户之后自己删掉的工具不会复活。外部 CLI 适配器（claude-code / codex-exec / cursor-agent 及其 writer）不在清单里——它们的工具属于那个程序。**打包门禁**：`scripts/distro-seed.mjs` 用 `scripts/distro-subagent-tools.mjs` 对照 **staged** 包（`pi-seed/<pi-subagents 路径>/agents/*.md`，即安装包里真正带的那份，不是开发机上已安装的副本）并拒绝：包里有而清单缺的角色、会被清单删掉的工具、以及未审阅的额外授权（`REVIEWED_EXTRAS` 目前只有 `codemode`）。新增上游工具必须 review 后同步，不能静默丢。**验证需新启动**：`agentOverrides` 只在子会话**创建时**生效，已在运行或由快照恢复（recovery descriptor 固定了 agent/model/tools/ceiling）的子任务不会收到这次变更。
- **一次性迁移（工具懒加载，v0.7.402，当前上游版本周期内的 revision 2）**：pi-subagents 与 pi-web-access 默认 `toolActivation: "auto"`，而 auto 只在「模型 `compat` 声明支持中途加工具」时才用加载器；本发行版的 LW provider 默认走 `openai-completions`、各模型 `compat` 里没有 `supportsMidConvoToolChanges` 一类声明，auto 因此在它们身上退化成 eager：**首个请求**就声明 `subagent`/`bg_wait`/`subagent_supervisor`/`contact_supervisor` 与四个 web 工具（八个 tool schema，此后每个请求都要付），而多数会话根本用不到。`lib/distro/lazy-tool-activation.ts` 把已存在的 `<agentDir>/web-search.json` 与 `<agentDir>/extensions/subagent/config.json` 补上 `toolActivation: "dynamic"`：新会话只声明 `web_enable` / `subagents_enable`，模型调用加载器后真工具**在下一个 model request 生效**——那一次请求的工具列表变了，整段对话重发、丢掉缓存前缀（一次 prompt cache miss）。auto 在 compat 没有声明「支持中途改工具」的模型上选择 eager，正是为了省掉这一次 miss；`dynamic` 让所有模型都走加载器并付这一次 miss，换来此前每个请求不再背那八个 schema。pi-subagents 在 `dynamic` 下还会给**已恢复的老会话**补一次 `subagents_enable`，代价同样是那一次 tool-list 变化（cache miss）。把生效推到「下一个**用户**提示」的只有「把工具交给另一个 agent SDK 的 bridge」那一类 provider（pi-subagents 文档如此描述，并建议这类用户用 `--exclude-tools subagents_enable` 让 `subagent` 一开始就可用）；本发行版的 `lw` provider 不是 bridge，不属于此类。**这是一次性种子，不是会反复回来的默认值**，两个守卫各管一段：`migrations.toolActivation` 管所有情形——跑过就不再执行，所以用户**删掉键**回到扩展自己的 `auto` 会一直保持；值检查只管**用户显式写下的值**（特意选的 `eager`、将来新增的取值），即使 `desktop-distro.json` 损坏丢了标记也不会被改回。删掉的键与「从没种过」在文件层面无法区分，所以标记丢失（`seed.ts` 的 `readState` 返回 null）等同一次全新种子，与 `mcpAdapter` / `defaultTools` 迁移同一语义。新装用户的 pi-subagents 配置由 `distro.json` 的 `agentFiles` 在文件缺失时写入同一个键；`web-search.json` **不种裸文件**——pi-web-access 按 `<agentDir>/web-search.json`（存在才用）→ `~/.pi/web-search.json`（legacy）→ 兜底 的顺序解析，种一个裸文件会把只有 legacy 配置的用户静默切到 agent 目录、丢掉他们的 provider/apiKey。判别词是**没有用户动作时我们不写任何东西**：「用户主动保存服务表单」有权创建并写入这个文件，「启动即静默种入」无权。改由服务表单在**首次创建**该文件时写入这个键，因此用户**把整个 `web-search.json` 删掉**后，下次保存服务配置会当作首次创建重建并写回该键——删文件等价于「重置」，是他自己的动作，不是默认值反复回灌。反过来，从没保存过服务表单的机器（首启弹窗点了 “Later”）上 `<agentDir>/web-search.json` 不存在，pi-web-access 保持扩展自己的 `auto`（即这些机器上仍然是 eager）。该键**刻意不放在 `webSearch.defaults` 里**：那批键在每次服务配置保存时都会被合并进 `web-search.json`，会把用户删掉的键又加回来。`toolActivation` 在 pi-subagents 的 fail-closed 键表里（`src/extension/config.js` 的 `FAIL_CLOSED_CONFIG_KEYS`，与发行版早已种入的 `checkpointBeforeDeadlineMs` 同一份列表）：该文件里任何校验错误都会让扩展整体不加载，而不是回落默认值——所以它不是新增的失效类别。**pi-subagents 这一半已随 0.91 终结（v0.9.501）**：该版本删除了 `toolActivation`（连同 `subagents_enable` 加载器：九个 subagent 工具从一开始就声明，罕用工具经 Pi 的 tool search 加载），并且**配置里仍设置该键就整体拒绝加载**（`toolActivation` / `toolDescriptionMode` / `waitTool` 三者同列）。因此 `distro.json` 的 `agentFiles` 不再种入该键，`LAZY_TOOL_ACTIVATION_FILES` 只剩 `web-search.json`，老安装文件里由本种子或 `agentFiles` 写入的键由 v0.9.501 发布迁移删除（见下）。注意这与上面「用户显式写下的值不改写」的规则不冲突：扩展已经没有这个设置了，任何取值都同样被拒绝，没有可保留的用户选择。`subagentTools` 覆盖表对 0.91 内置角色的 `tools` 列表比对通过（`scripts/distro-subagent-tools.mjs`，角色列表未变），无需调整。
- **Plan 工作流（提示词模板，revision 16）**：发行包用 `npm:@codella/pi-prompt-plan@0.2.2`（版本固定）提供 `/plan [任务]`：pi 的真实资源加载器从包的 `pi.prompts` 清单发现 `prompts/plan.md`，`get_commands` 以 `source: "prompt"` 上报，`$ARGUMENTS` 在提示词进入 agent 之前展开（`lib/distro/plan-package.test.mjs` 用真实加载器 + 免费 faux 模型验证发现/上报/展开）。**它只是提示词纪律，不是强制只读门禁，也不是沙箱**：模型是否遵守「批准前只读」取决于模型本身；发行版不提供旧 pi-plan-vanguard 的 `/plan tools`/`/plan settings` 工作流，也不再用 `@anthropic-ai/sandbox-runtime` 包一层进程沙箱。真正的强制边界仍然是随包的安全扩展（@gotgenes/pi-permission-system 门禁 + @erichll/pi-auto-review 裁判，见上），**不能把提示词式 Plan 称为等价的 Plan 审批边界**。
  - **退役清理**：从旧版升级时，启动协调把指向包内 pi-plan-vanguard / sandbox-runtime 副本的注册剪掉（识别规则见上），不删磁盘文件；用户自己装的 pi-plan-vanguard（任何 npm/git 源形式）保留不动，他留下的 `pi-plan-vanguard.json` 配置和历史迁移回执也原样保留，种子只是不再写它。
  - **同名 /plan 冲突**：pi 先分发扩展命令、再展开提示词模板，所以用户自装的 pi-plan-vanguard 还在时它的 `/plan` 扩展命令会盖住模板。这种情况下种子不自动追加新模板，只在启动日志里提示冲突（卸载旧包后可种入）；识别依据是包身份（同一仓库的任何源形式），**不靠工具/命令名猜**。用户把旧包装在独立本地路径（自己的 checkout）时无法可靠判定——那需要扫描/执行不可信代码，明确不这么做；那种机器上两份 /plan 并存时扩展命令优先，模板静默不可用，需用户自行处理。
  - **不反复加回**：模板被种入后用户删掉它，按「用户删过的包不自动加回」记入状态，重启不会反复种回；反之卸载旧 Plan 扩展后模板自动种入一次，之后同样尊重用户去留。用户自己装过任何版本的 `@codella/pi-prompt-plan`（同一 npm 包的版本变体）时，他的选择优先，不叠加第二份；改用其他 plan 包/模板不在检测范围内，不做去重承诺。
- **按发行版本的一次性迁移**：`lib/distro/release-migrations.ts` 按 semver 排序执行随当前发行版携带的登记项，逐版记录 `desktop-distro.json.releaseMigrations["<版本>"] = true`，而不是只记一个最高版本。跳过多个版本升级会依次补跑缺少的记录；采用此机制的版本回退时保留未知的新版本记录（更早、尚未接入机制的旧应用可能丢弃这个新字段）；没有配置调整的发行版不必登记空迁移。迁移在首次种子及 provider 模型刷新之后运行，不依赖 `seedVersion` 是否变化。成功后不再覆盖用户的后续修改；失败不记录完成、停止后续版本迁移，下次启动重试。每一步必须幂等，允许中途失败后重跑；多个文件并非整体事务。已发布登记项不可改名或复用，新调整登记到新的发行版本。
  - **v0.8.210**（v0.8.209 的 Exa 方案在发布前取消，未正式发布）：全局 `WATCHDOG.yml` / `.yaml` 中 advisor 的精确旧值 `lw/gemini-3.8-flash` 改为 DeepSeek；保留开关、工具、上下文大小、注释和格式。只接受能验证全部语义变化的普通块式 YAML，复杂/损坏 YAML 保持原样并报告失败，不标记完成。
  - 权限裁判旧 Gemini 模型、搜索摘要和查询改写的旧 Gemini 值改为 DeepSeek（缺少摘要/改写键时补上）；显式 `current` 或其他自定义模型不动。搜索 provider、searchModel、音视频配置及凭据不动；旧默认的 `provider: "gemini"` + `searchModel: "gemini-3.8-flash"` 保持不变。不创建或迁移 legacy `~/.pi/web-search.json`，不扫描项目配置。
  - 从已有 `models.json` 的 LW provider 删除 `gemini-3.8-flash`，保留 Lite、自定义模型、其他 provider 和凭据；全局默认恰为 `lw/gemini-3.8-flash` 时同步改成 DeepSeek，避免悬空默认值；不改 `enabledModels`。损坏文件和读写错误均保留失败标记为空，修复后可重试。无法区分用户刻意选中的旧默认值与一直沿用默认值，这些精确匹配项都会迁移。
  - **v0.8.215**：给**已存在**的 `<agentDir>/web-search.json` 补齐缺失的 Exa 备用连接（`exaBaseUrl` = LW 服务地址 + `/exa`、`exaApiKey` = 平台 Key），仅在 `models.json` 有 LW 凭据且归属可判定时写入（`lib/distro/exa-fallback.ts`，与服务表单同一条派生/归属规则）。不创建 `web-search.json`（避免遮蔽 legacy `~/.pi/web-search.json`，与 toolActivation 种子同一条判别词）；已显式自定义或只配了单边的 Exa 配置成对保留，不用平台 Key 混搭发往自定义 host；未配置 LW 凭据直接跳过；坏 JSON/IO 失败不标记完成，下次启动重试。补齐的只是连接，`provider`/`workflow` 及媒体、摘要等偏好一律不动；默认 provider 的后续切换由 v0.8.503 单独迁移。
  - **v0.8.402**：给已配置的 LW provider 补上会话亲和 compat（`sendSessionAffinityHeaders: true` + `sessionAffinityFormat: "openrouter"`，`lib/distro/session-affinity-migration.ts`）：网关（LiteLLM）按 OpenRouter 风格的 `x-session-id` 识别同一会话，才能把整段对话路由到同一上游、命中 prompt cache；pi 1.5.2 在 anthropic-messages / openai-completions / openai-responses 路径都会发送（`openrouter` 只是 header 格式名，不是改发 OpenRouter；`cacheRetention: "none"` 时不经此配置发送）。只补缺失键：用户显式写下的值（如 `false`、别的格式）保留并在日志报告，模型级 compat 覆盖一律不动；服务未配置（`models.json` 无 LW provider）时也记完成收据，由服务表单创建 provider 时补上（`lib/distro/service-config.ts`）与 seedVersion 刷新（`lib/distro/seed.ts`）走同一条 `mergeDistroProviderCompat` 只补缺失合并；坏 JSON/IO 失败不标记完成，下次启动重试。
  - **v0.8.502**：LW provider 默认协议从 `anthropic-messages` 切到 `openai-completions`，聊天 provider 的 `baseUrl` 补 `/v1`（`lib/distro/openai-completions-migration.ts`）。用户填写的服务根地址保持不变，web-search、Exa 和 imagegen 仍使用根地址，不会变成 `…/v1/exa` 或重复 `/v1`；服务表单、seedVersion 刷新和迁移共用同一对地址转换函数。`glm-5.3` / `glm-5.3-flash` 补齐 pi 内置 zai 定义的七项 compat 与完整 `thinkingLevelMap`；`claude-opus-5-5` 显式保留 `anthropic-messages` 及无 `/v1` 的模型级地址；两个 GPT-6 模型显式使用 `openai-responses` + `/v1`；新增 `gemini-4-argon`（沿用本地目录的推理、上下文、输出与价格定义，使用 `google-generative-ai` + `/v1beta`）。已有自定义模型、API Key、其他 provider 和会话亲和 compat 保留；未配置服务时迁移为空操作，坏 JSON/IO 失败不记完成，下次启动重试。
  - **v0.8.503**：搜索默认 provider 改为 Exa（`lib/distro/exa-default-migration.ts`）。已有 `<agentDir>/web-search.json` 仅在精确匹配旧发行默认（`provider: "gemini"` + 原 `searchModel`，且无冲突的 `searchProvider`）时迁移；自定义 provider、模型或路由不动。已有完整 Exa 连接直接复用（包括用户自己的连接），完全缺失时按 LW 服务根地址和平台 Key 派生；只有单边配置、无可用凭据时保留 Gemini，不把搜索切成不可用状态。`searchModel`、Gemini 凭据、workflow、摘要和媒体配置保留，方便用户自行切回；不创建 agent-dir 文件遮蔽 legacy 配置，坏 JSON/IO 失败不记完成。
  - **v0.8.704**：YOLO 从 `yoloMode` 搬到 `yolo-session` 链路（`lib/distro/yolo-toggle-migration.ts`，随包权限系统升到 45.x）。已有 `extensions/pi-permission-system/config.json` 时：`authorizerChain` 前面补上 `yolo-session`（已在链里的保持用户排的顺序；没有链的写成 `["yolo-session"]`），删掉不再读取的 `yoloMode`；并把该安装原本的 YOLO 状态写进 `extensions/pi-permission-yolo-toggle/config.json`（**先写这个再改权限配置**，写失败重试或收据丢失重跑时读到的是记录下来的状态，而不是把已删掉 `yoloMode` 误读成「关」）：`yoloMode: true` → `defaultEnabled: true`，`false` 或从未有过 → `defaultEnabled: false`（升级不会让没开过 YOLO 的安装悄悄变成全自动放行）。已有 toggle 文件先按扩展自身的严格 JSON 校验，显式 `defaultEnabled` 保留，合法对象缺该键时补旧状态，字段类型错误则失败且两文件不动；权限配置支持 JSONC，定点编辑保留注释和 deny 规则。只有本次 `agentFiles` 实际新建的权限配置且无 toggle 文件时才视为全新安装（toggle 走扩展默认），不以文件内容猜测来源；预先存在的文件即使与新种子逐字段相同，以及旧安装已有 `yolo-session` 链但无 toggle 文件，也写 `defaultEnabled: false`，不让此前未生效的链随升级自动放行。种子在 0.8.704 还没有成功收据时先摘除自己注册的 bundled toggle，仅迁移成功后才重新注册，避免无效配置回落到 fork 的默认放行；收据已存在时不再摘除/重加，只把条目来源指向当前包内路径（对象的过滤器与未知字段原样保留），普通启动不重写包列表。摘除前先把用户**整条**条目（含过滤器与未知字段）、原位置和原 `managed` 路径记进 `desktop-distro.json` 的 `pendingYoloToggle`（在 settings flush **之前**写；写不进去就直接中止，条目留在 settings 里），下次启动据此恢复同一对象；迁移成功并重新注册后清除该记录，失败则保留记录、下次重试。临时摘除不记作用户删除。坏 JSONC / `authorizerChain` 不是数组、相关重复键或无效 toggle 时该步失败、不写任何文件、下次启动重试；不扫描项目配置。
  - **v0.9.501**：pi-subagents 0.91 删除了 `toolActivation`（及 `toolDescriptionMode`、`waitTool`），配置里仍设置就整体拒绝加载。`lib/distro/subagent-setting-removal.ts` 从 `<agentDir>/extensions/subagent/config.json` 删掉这三个键（本发行版只种过 `toolActivation: "dynamic"`，另两个是用户手设的同失效类别），其余键原样保留；文件缺失不创建，坏 JSON 不改写并记为 invalid（不视为失败，收据照记，下次启动也不会再碰）。幂等，重跑安全；按安装记一次收据（`releaseMigrations["0.9.501"]`）。
- **默认模型**：发行版默认 `lw/glm-5.4`（`provider.defaultModel`，revision 3 起由 `glm-5.3` 改来）。它只在「保存服务配置时用户还没有默认 provider」的那一刻写入全局默认（`lib/distro/service-config.ts`），所以改这个值只影响新装用户；已有安装自己沿用或选定的默认不动，升级时不被改写。
- **升级**：`seedVersion` 变化时会用 distro.json 里的模型表刷新 LW provider 的模型列表与协议（保留用户的服务根地址和 apiKey；`models.json` 的聊天地址统一带 `/v1`，模型条目里指向默认服务地址的绝对 baseUrl 会改写成用户配置的地址，如 `…/v1beta`），并以同一条 `mergeDistroProviderCompat` 只补缺失地合入 `provider.compat` 会话亲和默认值（已有显式值不动），并重写包路径。`seedVersion` 是对**整份 distro.json** 加包清单取的哈希（`scripts/distro-seed.mjs`），所以只改模型表也会让已有安装在升级后自动补上新模型（`mergeDistroModels` 按 id 换成发行版定义、其余模型原样保留；如 revision 3 加入 `glm-5.4`、`gemini-4-neon`），无需另写发行版本迁移。反过来，从模型表里撤掉的模型（revision 3 撤掉 `gemini-4-argon`）**不会**从已有安装的 `models.json` 里删除，只是不再被刷新覆盖——要让老安装也删掉，得像 v0.8.210 那样另写迁移。
- **一次性迁移（pi-mcp-adapter → 官方 MCP）**：`lib/distro/mcp-migration.ts`，每个 agent 目录至多跑一次（记录在 `desktop-distro.json` 的 `migrations.mcpAdapter`）：
  1. 删除 `packages` 里手写形式的 pi-mcp-adapter 条目（`npm:pi-mcp-adapter` / 带版本号；包内路径形式由种子剪除逻辑处理）；
  2. 移除 `extensions` 里的 `-builtin:mcp`（adapter 首次启动写入的内置 MCP 关闭标记），恢复官方 MCP；
  3. 把只有 adapter 会读的服务器定义合并进 `~/.pi/agent/mcp.json`（已有同名条目优先，不删任何东西）：`~/.pi/agent/mcp-adapter.json`、`~/.config/mcp/mcp.json`、`~/.agents/mcp.json`、`~/.agents/mcp/mcp.json`。字段转换：`disabled` → `enabled:false`、`requestTimeoutMs`（毫秒）→ `timeout`（秒）、`directTools:true`/`"search"`/名单 → `exposure:"direct"`/`"deferred"`/`toolExposure`、`excludeTools` → `toolExposure{hidden}`、`oauth.redirectUri` → `oauth.callbackUrl`；`type:"sse"` 条目跳过；adapter 专属调优（lifecycle、approveTools、scriptMode 等）无对应项丢弃。OAuth 登录态存在系统钥匙串里迁不走，涉及的服务器需要重新 `/mcp login <server>` 一次。
- **PATH**：macOS 前置 `resources/ripgrep`（`rg` 服务 Pi 的 grep 工具，不依赖用户 Homebrew 的 PATH）；npm shim（`pi-seed/bin`）只有在系统没有 npm 时才追加；Git Bash（`resources/git/bin`）在 Windows 上且系统没有 Git for Windows 时前置。旧版为 srt 前置的 `pi-seed/npm/node_modules/.bin` 注入已随 Plan 沙箱一起移除，升级机器上残留的该目录不会再进 PATH。
- **shellPath 钉入**：pi 解析 bash 走 `where.exe` 扫 PATH，而 `where` 不会在首个命中处短路——公司机器 PATH 里一条失效的网络映射盘就能烧穿它 5 秒的超时，误报 No bash shell found。因此在 Windows 上且系统没有 Git for Windows 时，还会把 `settings.json` 的 `shellPath` 直接钉到捆绑 bash（`lib/distro/shell-path.ts`，pi 的最高优先级解析，纯 existsSync，不经过 PATH）。归属记录在 `desktop-distro.json` 的 `managedShellPath`：应用换目录安装时自动改指、捆绑 git 不存在时自动摘除，用户自己设的路径永不覆盖。
- **PortableGit**：`post-install.bat` 在用户机器上首次启动时静默执行一次（脚本自删）。
- **安全**：`models.json`、`web-search.json`、`desktop-distro.json` 以 `0600` 权限原子写入；`/api/distro` 的 GET 不返回 key。

## 发版流程

1. 改动 distro 层（模型表、扩展包列表、PortableGit 版本等）后：把 `distro/distro.json` 的 `revision` +1。只改**种子内容**（例如 `subagentTools`）时不必为了迁移本身 +1：`seedVersion` 是对整份 `distro.json` 取的哈希，变化后已有安装在下次启动就会跑那次一次性迁移；`revision` 只在要发布一个重建版本时 +1。`revision` 按上游版本分别计数：合并上游后版本变了就重置为 1（`distro-sync.yml` 自动执行 `scripts/distro-reset-revision.mjs` 并并入 merge commit），所以 0.4.805 之后同步到 0.5.2，下一个版本是 0.5.201 而不是 0.5.206；上游版本不变时才需要手动 +1。手动 `git merge <上游tag>` 解冲突后自己跑一次 `node scripts/distro-reset-revision.mjs`（默认以 HEAD^1 为合并前基线）并把改动并入 merge commit。上游 `X.Y.0` 版本用 prerelease 后缀编码：`X.Y.0-rev.R`（如 0.6.0 → 0.6.0-rev.1），因为 `X.Y.(0×100+R)` 会撞上上游自己的 patch 号；后缀按 semver 排序，升级链依然单调（0.5.209 < 0.6.0-rev.1 < … < 0.6.0-rev.99 < 0.6.101），Tauri 更新器默认就是纯 semver 比较；
2. 手动触发 `distro-release.yml`，或等 `distro-sync.yml` 在上游发新 release 后自动触发。正式发行的 pi CLI 下载地址按 `package.json` 中精确固定的 `@earendil-works/pi-coding-agent` 版本选取（`releases/download/v<版本>`），不使用下载脚本默认的 `latest`；归档仍按目标架构挑选，并核对同一发版的 `SHA256SUMS`。本次上游 0.9.1 + revision 3 对应 LW **0.9.103**，SDK 与随包 CLI 均指定 **1.9.1**；
3. 全部目标构建成功后 draft 自动转正；部分失败保持 draft，会在 job summary 里报警，不要手工发布。

### v0.9.103 发布内容

- LW 随包目录用 GPT-6.3 Astra 替换 GPT-6 Astra，保留用户已有模型与默认选择。
- 预装 read_ext，提供音频读取、视频抽帧与对齐音轨。FFmpeg、FFprobe 按目标架构随包安装，无需配置系统 PATH。媒体处理与服务边界见上文「音视频读取」。
- 包含上次未发布的 v0.9.102 改动。

### v0.9.102 改动（发布任务已取消）

- 文件变更列表先展示轻量元数据，不读取全部历史快照或生成完整 diff；优先补齐最新有变更轮次的行数，历史卡片进入可视区后再统计，点击文件才加载详情。
- 统计与详情计算移入有界 worker 池，保留 CRLF/EOF 比较语义、缓存、取消及复杂度限制；详情优先，避免长会话或大文件占用服务端主线程。
- 桌面本地服务意外退出后有限退避重启，保持原端口并验证新实例身份后恢复页面；正常退出、安装更新与恢复流程串行化，Windows 安装器启动失败后仍可恢复服务。不会自动重发运行中的任务。
- 本地 Linux 测试、浏览器回归与打包服务/worker 检查通过；Windows/MSVC 构建和实际安装仍以发布工作流及后续实机验证为准，未声称此前 Windows 故障的根因已确定。

## macOS Runner 选择与容量不足

`distro-release.yml` 的手动触发界面提供两个独立的 choice 参数；省略参数的自动触发仍使用 `macos-26`：

| 参数 | 默认 | 可选 Runner |
|---|---|---|
| `macos_arm64_runner`（Apple Silicon 包） | `macos-26` | `macos-26`、`macos-15` |
| `macos_x64_runner`（Intel 包） | `macos-26` | `macos-26`、`macos-15` |

`macos-15` 显式选择预装的 `/Applications/Xcode_26.3.app`；不存在就失败，不回退到旧 Xcode。所有 Mac 构建仍要求 **macOS SDK ≥ 26**，不因 Runner 系统版本或 CPU 架构降低门槛，以保留新版 AppKit 窗口控件。此选择不改变安装包的最低运行系统版本。

Intel 包一律在 ARM Runner 上交叉编译并换入 x64 Node（原生 `*-intel` Runner 选项已移除：hdiutil/bundle_dmg 在 Intel 跑机上挂死，且镜像正被淘汰；v0.7.705 的 Intel 包即由 macos-26 交叉编译产出）。该路径保留随包运行时架构校验、`desktop:verify`、签名及全部平台成功才发布的门槛。新增 Runner 的实际可用性须由对应 CI 构建验证，本地工作流测试不等同于 Mac 打包通过。

遇到 `The job was not acquired by Runner of type hosted` 时，可新建一次运行选择备用镜像，例如：

```bash
gh workflow run distro-release.yml --ref main -f macos_arm64_runner=macos-15 -f macos_x64_runner=macos-15
```

工作流修改须先推送到所选分支。旧运行的 **Re-run** 沿用旧提交和输入，不能切换 Runner；需要新的 workflow dispatch。若旧运行仍排队，先确认是否取消它，否则发布工作流的 concurrency 队列会让新运行继续等待。候选列表不是自动抢占/故障转移；不同 ARM 镜像仍可能同时缺资源。保持 `max-parallel: 1`，避免各目标覆盖同一个 `latest.json`；不完整的 draft 不得手动转正。

## macOS 双架构（Intel 支持）

随包的 pi CLI 与 Node 运行时一样按 **target triple** 选：`scripts/pi-cli-release.mjs` 用 `matrix.target`（`aarch64-apple-darwin` / `x86_64-apple-darwin`）查上游发版归档，而不是 runner 的架构——Intel 包正是跑在 Apple Silicon runner 上。这一步曾经按 `matrix.platform` 写死一个上游从未发布的 `pi-macos-x64.zip`，两个 macOS 目标都在下载处 404，等于近几版没有 mac 安装包；现在下载的名字只来自脚本里的映射表（Map，`constructor`/`__proto__` 不是 triple），`SHA256SUMS` 里查不到该名字就直接失败（上游改名不会被静默当成空归档），并校验整个归档的 sha256 后才解包（自写的 tar.gz/zip 读取器遇到 PAX/GNU 扩展头、越界长度、路径逃逸、symlink 直接拒绝）。

**随包的 pi 是整个发行目录，不只是一个可执行文件**：归档里 darwin/linux 还带 `pi/photon_rs_bg.wasm`、`pi/theme/`（Windows zip 是扁平的 `pi.exe`+`theme/`）。`scripts/pi-cli-release.mjs` 导出 `PI_CLI_SOURCE`（可执行文件）与 `PI_CLI_DISTRIBUTION_DIR`（解包出来的发行目录），`scripts/prepare-desktop.mjs` 通过 `scripts/pi-cli-distribution.mjs` 把整个目录树拷进 `src-tauri/resources/pi/` 并写 `pi-distribution.json` 清单；只给 `PI_CLI_SOURCE`（单可执行文件）仍是明确支持的旧输入，清单里记 `complete: false`（本地开发树用；发版工作流 `PI_DESKTOP_REQUIRE_PI=1` 下直接拒绝，`scripts/verify-packaged-frontend.mjs` 还会断言 `complete: true`）。清单核对不在 `desktop:verify`，在 `scripts/verify-packaged-frontend.mjs`：按清单逐个核对最终 resources，缺一个文件就不放行。可执行文件名与权限按 **target** 而非 host 判断（交叉构建不用 host 平台的 `pi.exe`）。

默认在 Apple Silicon runner 上用 Rust 交叉编译 `x86_64-apple-darwin`（也可选择 Intel runner 原生构建）；交叉构建还需要处理随包分发的 Node 运行时：`scripts/prepare-desktop.mjs` 默认复制构建机正在运行的 `process.execPath`，交叉构建时由工作流从 nodejs.org 下载同版本 `darwin-x64` Node，并通过两个环境变量交给打包脚本：

- `PI_DESKTOP_TARGET_TRIPLE`：本次构建的目标（如 `x86_64-apple-darwin`），不设则取构建机自身的平台/架构；
- `PI_DESKTOP_NODE_BINARY`：要打包的 Node 二进制路径，替代 `process.execPath`。

打包末尾有 Mach-O 架构校验：darwin 目标的随包 Node 若不含目标 cpu type（x86_64 / arm64），构建直接失败，不会把 ARM 包静默发给 Intel 机器（否则到目标机上启动 server 就报 `Bad CPU type in executable`）。node-pty 预编译两种架构本就随包携带，Code mode 沙箱是 WebAssembly，均与架构无关。`mac-build-test.yml` 的 `target` 输入可选架构，用于给 Intel 机器手出测试安装包；ARM runner 自带 Rosetta，`desktop:verify` 能在构建时验证 x64 包。

## 一次性设置

- Secrets（Settings → Secrets and variables → Actions）：
  - `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` / `TAURI_UPDATER_PUBLIC_KEY`：`npm exec tauri signer generate` 生成，公钥由 workflow 注入；
  - `READ_EXT_DEPLOY_KEY`：单独为 `hao3039032/read_ext` 生成的 SSH 部署密钥。将公钥添加到该私有仓库的 Deploy keys（**不勾选写权限**），私钥保存为桌面仓库的此 Actions Secret。仅供 `actions/checkout` 拉取插件，关闭凭据持久化，不复用个人 SSH 密钥。
  - `DISTRO_SYNC_TOKEN`：fine-grained token（仅本仓库，Contents + Workflows 读写）。上游每次发版都改 workflow 文件，`GITHUB_TOKEN` 推不上去。缺它时 sync 会报错退出，手动发版不受影响。
- `pi-agent-desktop-package.json` 提交的是上游版本号；distro 版本号只在 CI 检出里改写，避免合并冲突。

## 已知限制

- v0.8.704 的 YOLO 迁移若在保存恢复记录时失败，会保留原有包注册；`initDistro()` 沿用“初始化失败不阻止应用启动”的策略。此时若 toggle 配置也无效，扩展可能回退到默认开启。此异常组合已明确接受为本次发行的已知风险，不代表所有初始化失败路径都能 fail-closed；应修复配置文件与目录的写入权限后重启。
- macOS 未做签名/公证（与上游相同），首次打开需要 系统设置 → 隐私与安全性 → 仍要打开；
- Windows 未做 Authenticode 签名，SmartScreen 可能提示一次「更多信息 → 仍要运行」；
- 上游的 `release.yml`、`component-updates.yml` 仍在仓库里但不会自动跑；合并上游时若它们改动了 `tauri.conf.json` 的 resources 列表，`distro-build-config.mjs` 会读取最新列表再附加 distro 资源。
