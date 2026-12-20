# 画布台 · 给 AI 助手的约定

本目录是一个本地画布台（`http://127.0.0.1:8787`）。用户在这里看图片/视频、圈画批注；AI 助手通过本目录的命令行 `canvas.mjs` 登记资产、读取评审、回写状态。

> 路径说明：下面的命令默认在当前目录（画布包根目录）执行。如果画布包被放在工作区的 `canvas/` 子目录里，请把 `node canvas.mjs` 换成 `node canvas/canvas.mjs`，其它同理。

## 核心原则

1. **出图/出视频后先登记，不要把图片直接贴进对话**。登记后把资产编号告诉用户。
2. **改版必须带 `--parent <旧资产ID>`**：它同时串起版本线并自动结案旧图上未结案的评审。
3. **评审必须收口**：处理完用 `resolve` / `reject` 回写；决定不改就 `reject --reply "理由"`。不要让评审一直挂着。
4. 不要手改 `data/canvas.db`，一律走 `canvas.mjs`。
5. 不要在里面存密钥、账号等敏感信息。

## 常用命令

```bash
# 1. 登记新资产（输出末行是资产 ID）
node canvas.mjs add <文件> --title "标题" --folder 项目/类别 --prompt "提示词" [--tags a,b] [--parent A-旧ID]

# 2. 读取待处理评审（含批注图/局部图/原图路径与图形坐标）
node canvas.mjs pending

# 3. 回写状态（--reply 显示在页面上）
node canvas.mjs ack     <批注ID> --reply "已收到，正在改"
node canvas.mjs resolve <批注ID> --reply "改好了，见 A-…"
node canvas.mjs reject  <批注ID> --reply "这条是刻意效果，不改"

# 4. 把页面焦点切到某张图（用户不用自己找）
node canvas.mjs focus <资产ID>

# 5. 其它
node canvas.mjs list [--pending] [--folder 目录] [--q 关键词]
node canvas.mjs show <资产ID>
node canvas.mjs folders
node canvas.mjs link <源ID> <目标ID> [--kind 拼接|参考|同源]
node canvas.mjs unlink <源ID> <目标ID>
node canvas.mjs rm <资产ID> --force
```

## 资产编号与短号

- 完整编号 `A-YYYYMMDD-NNN`（例：`A-20261219-001`）
- 页面卡片角标是短号 `#MMDD-NNN`（例：`A-20261219-001` → `#1219-001`）
- 跟用户对话时写成 `#1219-001（A-20261219-001）`，用户能直接对上角标；用户也可以把编号粘进顶栏搜索框回车直达

## 评审怎么看

`pending` 会列出每条新批注：

- **说明** `body`
- **批注图**（用户画的圈/箭头/字烧在图上的合成图）——看位置和所指
- **局部裁剪图**（干净原像素）——判断细节质量
- **原图**
- **图形列表**：例如 `#1 红方框[要改] (10,20 100×80) ; #2 黄圈[待定] …`

用读图工具直接看这些图片文件，不要只靠文字描述猜位置。

## 颜色 = 语义

批注颜色是双方约定的意图，AI 必须按语义处理：

| 颜色 | 语义 | 处理方式 |
|---|---|---|
| 红 `#e5484d` | 要改 | 必须改；不改要说明理由 |
| 黄 `#f0b429` | 待定 | 先别动，等用户确认 |
| 绿 `#3fa86b` | 通过 | 保留，别动 |
| 橙 `#e2643c` | 小问题 | 顺手改，优先级低 |
| 紫 `#8b6bd6` | 参考 | 只是备注，不算指令 |

## 评审闭环

- **已改**：出新版时带 `--parent <旧资产ID>` → 旧图上所有 `pending`/`acked` 评审自动置 `resolved`，`resolved_by = 新图ID`；可用 `--resolves F-1,F-2` 只结指定的几条，`--no-resolve` 不结案
- **不改**：`reject <批注ID> --reply "为什么不做"`
- **用户收尾**：用户在页面点「结束这条」
- 旧评审没处理完，不要直接删资产；`rm <ID> --force` 会连它名下的评审和批注图一起删

## 上下文关系（关系图用）

- 版本线：`--parent <旧ID>`（单亲）
- 额外来源（拼接/参考等）：`add <文件> --from A,B --from-kind 拼接` 或事后 `link <源ID> <目标ID> --kind 拼接`
- 多对一：一张新图多个来源；一对多：多张子图各自指向同一张源图
- 关系图会展示这些连线；单图页有「关系图 N 张」入口

## 页面与实时刷新

- 服务在 `http://127.0.0.1:8787`（`CANVAS_PORT` 可改端口）
- 页面通过 WebSocket 实时刷新：CLI 改完自动通知，通常 1 秒内页面自己更新，**不用让用户手动刷新**
- `focus <资产ID>` 会推 `focus` 事件，页面自动切到那张并提示「AI 指向了 #…」；若用户有未提交标注，页面不会强切
- 服务没起时 CLI 仍可直接读写 SQLite；但页面提交、`focus`、实时刷新需要服务在跑。启用服务：让用户双击 `启动画布台.vbs` 或执行 `node canvas.mjs open`

## 批量与清理

```bash
node canvas.mjs close-open [--before 2026-12-10] [--reply "…"] [--force]   # 把遗留未结案评审标为「不改」
node canvas.mjs rm-fb <批注ID...> [--force]                                 # 删评审记录（含批注图），资产不动
```

## 多项目（多个项目时）

画布台支持一套程序 + 一个后台进程 + 每项目独立端口/数据目录，项目登记在 `canvas/projects.json`（本机配置，不进仓库）。

- 查看项目与当前目录解析结果：`node canvas.mjs projects`
- 新增项目：`node canvas.mjs project-add <项目ID> --name "项目名" --workspace <项目目录>` —— 端口/前缀自动分配，数据默认放 `<项目目录>/canvas-data`，并在项目目录写 `.canvas-project` 标记 + 往该工作区 `AGENTS.md` 追加画布约定；加完让用户托盘「重启服务」
- 在本项目工作区里直接跑 `node canvas.mjs ...` 即可（CLI 按当前目录自动认项目：`.canvas-project` 标记或 `workspace` 前缀）；**在别的目录操作时用 `--project <id>`**
- 有 `projects.json` 时匹配不到项目会报错，不会猜；不要混用不同项目的资产 ID
- 编号前缀由项目配置（默认 `A`，新项目依次 `B`、`C`…）；短号角标 `#MMDD-NNN` 不含字母，对话里带上项目名区分

## 数据位置

全部数据在 `data/`：`canvas.db`（SQLite）、`assets/`（媒体）、`thumbs/`（缩略图）、`feedback/`（批注图）。多项目时每个项目有自己的数据目录（`projects.json` 的 `data`）。拷走项目的 `data` 目录即等于拷走全部资产；备份前先退出服务。
