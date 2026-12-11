# mobile-connecter

多设备 Android 屏幕串流与控制服务：**一台设备一条独立流**，浏览器实时看画面 + 点按/滑动/按键。

零框架依赖（只有 `@yume-chan/scrcpy` 用于控制消息序列化），纯 Node + 原生 WebSocket + WebCodecs。

![界面截图](docs/screenshot.png)

## 快速开始（Windows）

**双击 `start.bat`** 即可。脚本会自动完成环境检查、依赖安装、adb 探测、端口检查和浏览器打开。

```bat
start.bat          :: 默认端口 8890
start.bat 8891     :: 指定端口
```

需先装 [Node.js](https://nodejs.org/) 20+ 和 [adb](https://developer.android.com/tools/releases/platform-tools)。

手动启动（任意平台）：

```bash
npm install
node server.js
```

## 为什么不是直接用 scrcpy 插件

现成的 DSH 插件（`dsh-android-tool`）是**单例流**：`this.stream` 只有一个实例，换设备不换流，导致 `selectedSerial` 和 `stream.serial` 不同步 —— 这就是「拔掉板子换成手机后，画面还卡在板子上」的根因。

本项目把流做成 `Map<serial, Stream>`：每台设备独立一条流，设备掉线只清自己那份。

## 特性

| 特性 | 说明 |
|---|---|
| **多设备并行** | 每台设备独立 `Stream` 实例，互不干扰；3 秒轮询自动清理掉线设备的流 |
| **掉线防误杀** | `adb devices` 有瞬时空窗，必须连续 3 次缺席才认定设备真掉线 |
| **环形缓冲** | `ByteQueue` 替代 `Buffer.concat` 的 O(n²) 写法 |
| **stall 自愈** | 4 秒收不到帧 → 强制 `resetVideo` 逼关键帧；6 秒仍无 → 整条流重启 |
| **GOP 缓存** | 新客户端连上先回放整段 GOP（关键帧起），不会抛 `A key frame is required` |
| **自动订阅** | 页面打开时若已有运行中的流，直接接上，不用手动再点一次 |
| **实时控制** | 点按 / 拖动滑动 / 滚轮 / 遥控按键，走 scrcpy control 通道（约 20–30ms 往返） |
| **截图降级** | 视频不可用时退回 `adb exec-out screencap` |
| **零 native 依赖** | WebCodecs 硬解，不需要 ffmpeg / 原生解码库 |

## 实测数据

在 Redmi 23049RAD8C（Android 13，1080×2400）上实测：

| 项 | 结果 |
|---|---|
| 出帧 | **30.6 fps**（`max_size=720`，运动画面） |
| 分辨率 | 324×720（`max_size=720` 按屏幕比例缩放） |
| 编码 | `avc1.64001f`（H.264 High） |
| 控制延迟 | scrcpy control 通道，点按/滑动均生效 |
| 拔线恢复 | 杀掉设备端 scrcpy-server → 3 秒内检测到 `running=false`，重启后新 socket 正常出帧 |

![实测截图](docs/screenshot.png)


## 环境要求

- **Node.js ≥ 20**（用到 `node:timers/promises`、ESM）
- **adb** —— 优先级：`--adb` 参数 > `ADB_PATH` 环境变量 > 本仓库 `vendor/adb.exe` > PATH 上的 `adb`
- **一台 Android 设备**，开启 USB 调试或无线调试
- **Chromium 系浏览器**（需要 WebCodecs）

## 开发脚本

| 命令 | 作用 |
|---|---|
| `node server.js` | 启动服务 |
| `npm test` | 协议与流解析自测（不需要设备） |
| `npm run probe:deps` | 证明不依赖 DSH 插件的模块加载探针 |
| `node cdp-shot.mjs <url> <out.png> [ms]` | 用 CDP 真实时间截图并统计画布非黑像素比例 |

> `cdp-shot.mjs` 存在的原因：`chrome --headless --screenshot --virtual-time-budget`
> 会在**虚拟时钟**里快进页面，而视频帧按**真实时间**到达，采样会假黑屏。
> 用真实等待才能测准。

## 命令行参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port <n>` | `8890` | HTTP 监听端口（环境变量 `PORT`） |
| `--adb <path>` | 自动探测 | adb 可执行文件路径（环境变量 `ADB_PATH`） |
| `--server <path>` | `vendor/scrcpy-server` | scrcpy-server 文件（环境变量 `SCRCPY_SERVER`） |

## HTTP / WebSocket 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 控制台页面 |
| GET | `/api/devices` | 设备列表 + 各流状态 |
| POST | `/api/start` | 启动某设备流，body `{serial}` |
| POST | `/api/stop` | 停止某设备流，body `{serial}` |
| POST | `/api/reset` | 强制吐关键帧，body `{serial}` |
| GET | `/shot?serial=<s>` | 截图（PNG） |
| GET | `/healthz` | 健康检查 + adb 可用性 |
| WS | `/stream?serial=<s>` | 订阅视频（二进制）+ 控制（文本 JSON） |

### WebSocket 帧格式

**服务端 → 浏览器**

- 文本帧：`{"type":"meta","serial","codec","width","height","running"}` —— 编码格式与尺寸
- 文本帧：`{"type":"status","event":"reset","serial","reason"}` —— 旧画面作废
- 二进制帧：`[flags:1][timestamp:float64 BE:8][H.264 Annex-B]`
  - `flags` bit0 = 关键帧

**浏览器 → 服务端**

```jsonc
{"type":"touch","action":"down"|"up"|"move"|"cancel","x":123,"y":456}
{"type":"key","keyCode":20}
{"type":"scroll","direction":"up"|"down"|"left"|"right","amount":3}
{"type":"text","text":"hello"}
{"type":"resetVideo"}
```

> 触摸坐标是**视频坐标系** `0..meta.width / 0..meta.height`，不是像素、不是 0..1。
> 换算必须先扣掉 letterbox 黑边再除以 scale，否则画布比视频宽时点哪儿都往右偏。

## 目录结构

```
start.bat        Windows 一键启动壳（纯 ASCII，中文提示交给 bootstrap.mjs）
bootstrap.mjs    启动引导：环境检查 → 依赖安装 → adb 探测 → 端口检查 → 开浏览器
protocol.js      纯函数：codec/session/帧头/AnnexB/SPS-PPS 解析 + ByteQueue
ws.js            零依赖 WebSocket 帧编解码
stream.js        单设备 Stream：视频接收 + 控制 + GOP 缓存 + stall watchdog
server.js        Map<serial, Stream> + 设备轮询 + HTTP/WS 路由
index.html       浏览器控制台
test-protocol.mjs  protocol.js 自测（含 ByteQueue 等价性与性能对照）
test-stream.mjs    stream.js 自测（含环形缓冲别名回归）
probe-runner.mjs   依赖隔离探针（证明不依赖 DSH 插件）
probe-hooks.mjs    探针的 ESM resolve 钩子（写文件，跨线程通信）
cdp-shot.mjs      CDP 真实时间截图 + 画布非黑像素统计
docs/
  screenshot.png  实测界面截图
vendor/
  scrcpy-server  Genymobile scrcpy server（Apache-2.0，必需）
```

> `start.bat` 为什么是纯 ASCII：`cmd.exe` 按 OEM 码页（zh-CN 上是 GBK）逐字节
> 解析 .bat，UTF-8 中文会被拆成破碎命令（实测报「'安装失败' 不是内部或外部命令」）。
> `chcp 65001` 只改输出码页，救不了文件解析本身。所以中文提示全部由 Node 输出。


## 自测

```bash
node test-protocol.mjs
node test-stream.mjs
```

两个脚本都不需要设备，纯合成数据驱动。

## 依赖隔离

本项目**完全不依赖任何 DSH 插件**（`dsh-android-tool` / Android 调试面板等）。历史上它起源于从该插件中抽取实现，但抽取后已无任何运行时依赖：不读 `.dsh` 目录、不调插件的 HTTP/WS 路由、不 import 它的代码。

可以用探针实测验证（在模块加载钩子下导入全部源码，记录每一条 resolve 路径）：

```bash
npm run probe:deps
```

预期输出：

```
════════ 依赖隔离验证（模块加载实测）════════
总计加载 293 条（去重后）
  node: 内置     8
  node_modules   281
  项目自身        4
  其他            0

──── 是否加载 DSH / .dsh 相关 ────
✅ 零命中 —— 完全没有触碰 DSH

──── 加载的 npm 包 ────
   @yume-chan/async
   @yume-chan/event
   @yume-chan/no-data-view
   @yume-chan/scrcpy
   @yume-chan/stream-extra
   @yume-chan/struct
```

运行时的外部依赖只有三样：

1. **Node.js ≥ 20**（`node:` 内置模块）
2. **npm 依赖 1 个** —— `@yume-chan/scrcpy`（其传递依赖 5 个 `@yume-chan/*` 工具包）
3. **adb** —— 系统已安装，或 `--adb` / `ADB_PATH` 指定

另外验证过：把项目复制到一个完全独立于 DSH 的临时目录、`npm install` 后可直接 `node server.js` 独立启动，`/healthz` 正常返回。

## 已知限制

- **静止画面到不了 30fps** —— scrcpy 的设计是画面不变就不发帧，`max_fps=30` 只是上限不是保证。实测静止约 12fps、运动峰值约 22fps。这不是 bug，改协议也解决不了（要恒定帧率得用补重复帧的方案，那需要桌面合成器）。
- **app 私有数据仍需 root** —— `/data/data/<pkg>` 无 root 访问不了，与本项目无关。
- **Windows 的 adb 二进制不分发** —— 见 `.gitignore`，请自行安装 Android platform-tools。

## 第三方

| 组件 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| [@yume-chan/scrcpy](https://github.com/yume-chan/ya-webadb) | 3.0.0-beta.5 | MIT | scrcpy 控制消息序列化 |
| [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) `scrcpy-server` | 5.0.1 | Apache-2.0 | 设备端屏幕采集与编码 |

## 许可证

MIT
