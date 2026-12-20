# 安装与启动（Windows）

这份文档给**人**和**AI 助手**看。照着做通常 5 分钟能跑起来。

## 1. 先确认两件事

| 依赖 | 是否必须 | 要求 |
|---|---|---|
| **Node.js** | 必须 | ≥ 22.13（推荐 24 LTS）。数据库用 Node 内置的 `node:sqlite`，**不需要安装 SQLite**，**不需要 `npm install`**，没有第三方包 |
| **ffmpeg / ffprobe** | 可选，强烈建议 | 用来生成缩略图、视频封面、探测宽高。不装也能启动，只是没有缩略图/视频封面 |

浏览器：Chrome 或 Edge 等现代浏览器即可（本机 `127.0.0.1` 访问）。

## 2. 安装 Node.js

- 下载页：<https://nodejs.org/en/download> （选 Windows Installer `.msi`，LTS 版本）
- 或者用 winget：`winget install OpenJS.NodeJS.LTS`
- 装完**新开一个命令行窗口**，验证：

```bat
node --version
node -e "require('node:sqlite'); console.log('sqlite ok')"
```

第一条要 ≥ v22.13，第二条输出 `sqlite ok`。如果报 `Cannot find module 'node:sqlite'`，说明 Node 版本太低。

## 3. 安装 ffmpeg（可选）

- Windows 简单方式：`winget install Gyan.FFmpeg`
- 或者到 <https://ffmpeg.org/download.html> 下载 Windows 构建，解压后把 `bin` 目录加入 PATH
- 验证：

```bat
ffmpeg -version
ffprobe -version
```

没装 ffmpeg 时画布台仍可运行：图片能正常查看、标注、评审；只是列表没有缩略图、视频没有封面、宽高显示 `?`。

## 4. 启动

在解压后的 `canvas-kit` 目录里：

| 方式 | 操作 |
|---|---|
| GUI | 双击 `启动画布台.vbs`（无窗口，托盘出现圆点图标；双击图标打开页面） |
| 命令行 | `node canvas.mjs open`（自动拉起托盘 + 打开浏览器） |
| 调试 | 双击 `start-canvas.bat`（带控制台，能看报错） |

默认地址：<http://127.0.0.1:8787>。端口冲突时先设环境变量：`set CANVAS_PORT=8788` 再启动。

**退出**：托盘图标右键 →「退出」；或页面右上角「退出」只停服务。

**多项目（可选）**：想用一套程序管理多个项目时，在包目录执行：

```bat
node canvas.mjs project-add <项目ID> --name "项目名" --workspace <项目目录>
```

会自动生成 `projects.json`，分配端口（从 8787 往上找空闲的）、编号前缀（`A` → `B` → …）、数据目录默认 `<项目目录>/canvas-data`，并在项目目录写 `.canvas-project` 标记、往该工作区 `AGENTS.md` 追加画布使用约定。之后托盘菜单会为每个项目提供一个打开入口；**改完在托盘菜单点「重启服务」生效**。没有 `projects.json` 时就是单项目，行为和以前完全一样。`node canvas.mjs projects` 可查看项目列表与当前目录解析结果。

## 5. 验证安装成功

```bat
node canvas.mjs paths
```

会打印「根目录 / 工作区 / 数据 / 资产 / 批注 / 数据库」路径。再看页面：

<http://127.0.0.1:8787>
→ 左侧应出现 2 张演示图（目录 `演示/场景`），顶部显示「2 项 · 1 条待处理」，标题旁有绿点（WebSocket 已连接）。

或者不开浏览器，用命令行验证：

```bat
node canvas.mjs list
node canvas.mjs pending
```

## 6. 给 AI 助手的接入步骤

1. 确认环境：`node --version`（≥22.13）、`node -e "require('node:sqlite')"`；能装就装 ffmpeg
2. 确认服务是否在跑：请求 `http://127.0.0.1:8787/api/bootstrap`，返回 200 即正常；没跑就执行 `node canvas.mjs open` 或让用户双击 `启动画布台.vbs`
3. 读 `README.md` 的「AI 助手用法」和 `AGENTS.md`，按里面的命令操作：出图 `add` 登记、看反馈 `pending`、处理完 `ack/resolve/reject`、改版必须 `--parent`、登记后 `focus <资产ID>` 让页面跳过去
4. 命令都在画布包目录下执行（`node canvas.mjs ...`）；如果画布包在工作区的 `canvas/` 子目录里，把路径换一下
5. 服务没起时 CLI 照样能读写数据库（`add` / `pending` / `resolve` 等直接操作 SQLite），只是页面提交和 `focus` 需要服务在跑
6. 多项目时 CLI 按当前目录自动认项目（`.canvas-project` 标记或 `workspace` 前缀）；匹配不到会报错，跨目录操作加 `--project <项目ID>`
7. 平台是 **Windows**；托盘启动脚本（`.vbs` / `tray.ps1`）是 Windows 专用，其他系统只能 `node server.mjs` 手动起服务

## 7. 常见问题

| 现象 | 原因 / 解决 |
|---|---|
| 双击 VBS 没反应 | 看 `data/tray.log`；确认已装 Node 且在 PATH；或在包目录执行 `node canvas.mjs open` 看报错 |
| 端口被占用（`EADDRINUSE`） | 单项目：换端口 `set CANVAS_PORT=8788` 后重新启动（页面地址也随之变）；多项目：改 `projects.json` 里该项目的 `port`（或 `project-add` 时用 `--port` 指定），再重启服务 |
| 页面没有缩略图 | 没装 ffmpeg（见第 3 节）；装完重启服务 |
| 托盘图标找不到 | 点任务栏右下角 `^` 折叠区，把圆点图标拖出来；或 设置 → 个性化 → 任务栏 → 其他系统托盘图标 → 打开「画布台」 |
| 页面一直不刷新 | 标题旁圆点应为绿色；灰色说明服务没起或正在重连，看 `data/server.log` |
| 想从空画布开始 | 先退出托盘服务，删除对应项目的 `data` 文件夹（默认项目是包里的 `data`，多项目是各自的 `canvas-data`；会删掉演示数据和你导入的图），重新启动会自动建空库 |
| 想把画布嵌入自己的工作区 | 把整个 `canvas-kit` 文件夹放到工作区里（可改名如 `canvas`），CLI 命令路径相应改成 `node canvas/canvas.mjs ...`；拖进来的图会复制进 `data/assets`，不会动你的原文件 |

## 8. 目录里都有什么

```
canvas-kit/
  server.mjs        本地 HTTP + WebSocket 服务（唯一需要常驻的进程）
  store.mjs         数据层（SQLite，每个项目一个 store 实例）
  projects.mjs      多项目注册表与项目解析
  projects.json     多项目配置（首次 project-add 时生成；本机文件，不随仓库）
  canvas.mjs        命令行入口（AI 助手主要用这个）
  public/           网页前端（index.html / app.js / style.css）
  启动画布台.vbs     托盘启动（无窗口）
  tray.ps1          托盘脚本（图标、菜单、重启、退出）
  start-canvas.bat  调试启动（带控制台）
  README.md         用户手册 + AI 用法
  INSTALL.md        本文件
  AGENTS.md         给 AI 助手的工作约定
  VERSION           版本与构建时间
  data/             数据库和媒体（演示数据；可整体删除重置）
```
