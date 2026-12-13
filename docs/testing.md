# 测试

## Fixture 与常用选择器速查

Docling mock 固定数据经 `tests/helpers/mock-docling.js` 的 `defaultDocument` / `byPage` 按页注入；代表性内容均自 fixture 文件与 `web/` DOM 实测核对。

| Fixture | 用途与代表性内容（实测） |
| --- | --- |
| `docling/default-page.json` | 默认页 / 旧版块基线：title「Sample A · Inflight Service Manual (fixture)」+ 2 段（其一无 prov）+ furniture 页脚 |
| `docling/page-3.json` | 富结构页：小节「Cabin equipment checks」、无序/有序列表各 2 项、4×3 表格（表头 Item/Qty/Location）、8×8 PNG data URI 图片、无 prov 段落、furniture 页脚 |
| `docling/layout-page.json` | 区域树页（顶层 `readeva_layout`：regions/cells/itemClusters）：8 区域 title 0.98 → text 0.94/0.91 → table 0.96 → picture 0.88 → page_footer 0.93 → 低置信 text 0.31（r6 丢弃）→ picture 0.9 |
| `docling/layout-degraded-page.json` | 同 layout-page 主体 + picture 0.72/0.66 两个降级区域（region-tree 第 3 页） |
| `docling/linkage-page.json` | 双向联动页（Issue #4）：title + 5 段落，末段为 `BOTTOMLEFT` 坐标系 bbox 样例 |
| `docling/broken-positions-page.json` | 无效位置页：零尺寸 bbox 段落 + 无 prov 段落 |
| `docling/word-boundary-page.json` | 整词边界页（Issue #55）：「The reader's well-known "drag" handles don't slip…」 |
| `dict/ecdict-fixture.csv` | 11 行 = 表头 + 10 词条：cabin / pressure / identity / 重复行 Identity / 词组 cabin pressure / NASA / `-gate` / `'hood` / 尾空格 revision / verify（构建去重、归一化与词组用例真源） |
| `sample-a.pdf`（8 页）· `sample-b.pdf`（4 页） | `npm run fixtures`（pdf-lib）生成的带文字层多页 PDF；sample-b 兼作失败重试行为脚本页 |

高频稳定选择器：书库 `#library-tbody tr`、`#import-input`；阅读器 `#viewer[data-zoom]`、`#page-input` / `#page-next` / `#zoom-in`；解析面板 `#parse-content`（`.parse-block[data-block-id=…]`、`.parse-region[data-region-id=…]`（`.region-label`）、`.parse-text-unit[data-text-unit-id=…]`）与原页覆盖框 `.page-region-box[data-region-id=…]` / `.page-block-box[data-block-id=…]`（`.hot` / `.active`）；内联状态 `#parse-state .parse-entry[data-page-status=…]`（`.parse-entry-badge` / `.parse-entry-retry` / `.parse-entry-reparse`）；查询浮层 `#query-popover`（`#qp-result .translation-text` / `#qp-status` / `#qp-source` / `#qp-save` / `#qp-save-status`）与整词选择 `.q-word.q-selected`；保存产物 `.block-translation[data-block-id=…][data-source-kind=…]`、`.word-note`；批量与状态 `#parse-batch-status` / `#batch-reparse-all` / `#batch-retry-failed`、`#bundle-status` / `#bundle-dialog`、`.parse-legacy-hint`。

## 测试边界

按父规格 Testing Decisions：**浏览器完整操作流程为主要测试边界**；日常自动化使用固定数据，不依赖外部服务；外部能力（Docling）通过固定结果和真实接入两层验证。

端到端测试使用 Playwright（Chromium 无头模式，Windows 本机可运行），测试自行以**生产同一入口**（`server/index.js`，临时数据目录）启动独立服务进程，并在用例中真实重启服务。日常自动化的 Docling 依赖由 `tests/helpers/mock-docling.js` 提供：实现 docling-serve 兼容线协议（异步提交/状态轮询/结果获取）的 HTTP mock，返回固定 DoclingDocument JSON（`tests/fixtures/docling/`），验证对外行为及保存成果，不依赖真实外部服务。

## 阅读器测试底座（Issue #70）

面向阅读器前端与全栈 E2E 的轻量编写底座：内联解析页构造器 + 共享 Harness + 显式等待/计数契约。**后续新增阅读器 E2E 优先采用底座；存量 spec 按触碰时增量接入，不做批量迁移**。契约验证见 `tests/e2e/reader-harness.spec.js`；迁移示例见 `tests/e2e/word-notes.spec.js`（Issue #70 起，7 例断言语义不变）。

### 内联解析页构造器 `tests/helpers/parsed-page-builder.js`

`makeParsedPage({ blocks, regions? })` 在用例旁声明块与区域关系，输出既有解析 mock（`mock-docling` 的 `byPage`）可直接消费的 DoclingDocument JSON；相同声明重复解析身份不变（parseId 只由 blocks 决定）：

```js
const doc = makeParsedPage({
  blocks: [
    { type: 'heading', text: 'Page title' },                          // 自动补齐编号与默认坐标
    { type: 'paragraph', text: 'Body text here' },                    // 确定性默认坐标（A4 点距堆叠）
    { type: 'paragraph', text: 'No position', position: null },       // 显式无坐标（缺失位置样例）
  ],
  regions: [{ label: 'title', blocks: [0] }, { label: 'text', blocks: [1, 2] }], // 声明顺序 = 区域编号与阅读顺序
});
```

- 块声明数组顺序即阅读顺序；区域归属由 `regions[].blocks` 下标直接表达；区域/单元编号（`r<n>`/`t<n>`）由声明顺序确定性生成。
- 省略 `regions` 输出无 `readeva_layout` 的旧版块列表形态；不支持的结构（列表/表格/图片/furniture）按触碰时增量扩展，不预建通用框架。
- 输出边界契约（阅读顺序、区域归属、默认坐标、显式无坐标）由 `reader-harness.spec.js` 经真实解析链路验证。

### 共享 Harness `tests/helpers/reader-harness.js`

`createReaderHarness(options)` 组合既有工具（`service.js` / `mock-docling` / `mock-minimax` / `buildDictionary`），封装导入、整本预解析与清理，替代各 spec 复制的启停样板：

```js
const harness = createReaderHarness({
  pages: { 1: makeParsedPage({ /* ... */ }), 3: 'tests/fixtures/docling/word-boundary-page.json' },
  preparse: 'all',        // 默认整本预解析（阅读期无后台补全干扰）；页码数组或 null 跳过
  dictionary: true,       // fixture ECDICT 词典 → READEVA_ECDICT_DIR
  minimax: { translate }, // 透传翻译 mock 选项；env 透传服务进程环境变量
});
await harness.start();    // beforeAll；导入 + 预解析完成即就绪
await harness.close();    // afterAll；幂等；部分启动失败后调用只清理已创建资源
```

- **生命周期契约**：隔离沿用既有方式（独立服务进程 + 临时数据目录 + port 0）；`close()` 幂等；关闭后资源以公开可观察效果验证（端点不可达、临时目录移除）。
- **Escape hatch**：`harness.service / docling / minimax / docId / dictDir / base` 原始句柄直通，测试可随时直接使用 Playwright 能力、mock 行为注入（`setBehavior` / `setDelay` / `setFailPages`）与服务端真值 fetch。
- **交互原语（真实用户输入事件）**：`openReader(page, { to?, ready? })`（打开 + 归位目标页 + 解析就绪 + 内容就绪）、`gotoPage`、`clickWord`、`dragWordTo`（跨词拖选）、`saveFromPopover`（保存释义/译文）、`deleteNote`；查询辅助 `wordRect` / `anchorIdOf` / `notesAfterAnchor` / `fetchWordNotes`（服务端真值）。交互原语**不隐式等待全页异步任务**。

### 稳定定位契约（阅读器复杂节点）

普通控件优先按角色、名称、标签定位（如 `getByRole('button', { name: '删除' })`、`getByLabel('页码')`）；阅读器复杂节点**复用以下既有稳定 ID 与语义 data-* 属性**，登记为维护契约（样式类名调整不应破坏这些属性；调整属性需同步本表与底座）：

| 节点 | 稳定标识 |
| --- | --- |
| 页面/导航 | `#viewer[data-page]`、`#page-input`（aria-label「页码」） |
| 解析面板 | `#parse-content`、`#parse-state`、`#parse-blocks`、`.parse-entry[data-page-status]`、`.parse-entry-retry`、`.parse-entry-reparse` |
| 区域树 | `.parse-region[data-region-id][data-region-label][data-has-position]`、`.parse-text-unit[data-text-unit-id][data-region-id]`、`.parse-block[data-block-id]`、`.region-label`（本地化显示文本；原始类别用 `data-region-label`） |
| 原页覆盖层 | `.page-region-box` / `.page-text-box` / `.page-block-box`（`.hot` 悬浮、`.active` 选中） |
| 整词选择 | `.q-word`（词 span，`word-selection` 引擎实现契约）、`.q-word.q-selected` |
| 查询浮层 | `#query-popover`、`#qp-kind` / `#qp-source` / `#qp-save` / `#qp-save-status` / `#qp-status` / `#qp-retry` / `#qp-result` / `#qp-note` |
| 结果卡 | `.block-translation[data-translation-state][data-source-kind][data-block-id\|data-region-id]`、`.word-note[data-note-id]` |
| 组件事件 | `pdf-rendered`、`parse-blocks-changed`、`word-selection-query`（`web/` 模块间 CustomEvent） |

### 显式等待与请求计数观察契约

依赖布局的操作（如在结果卡渲染后拖选取坐标）前，**显式调用结果完成等待**；避免以 mock 文本前缀（如 `【译】`）判断完成：

- `harness.expectCardDone(card)`：译文卡应用完成状态 `data-translation-state="done"`（done 卡经原子替换，即正文就位）；`error` 态同属性，由用例自行断言。
- `harness.expectPopoverResult(page)`：查询浮层结果就绪（浮层可见且结果区已渲染）。
- `harness.expectRequestCount(getCount, { from, delta })`：结果完成后验证请求计数恰为 `from + delta`（轮询至达标或超时，请求尚未发生时不会误判）。
- `harness.expectNoFurtherRequests(getCount, { from, windowMs = 1500 })`：**具名静默窗口**——在指定窗口（默认 1500ms，可显式指定）内持续检查计数保持 `from`，窗口内出现追加调用即失败；**结论仅限该窗口**，不宣称未来永远没有追加请求。调用前应先完成结果等待并核对计数（进入时计数不符立即失败）。

## 用例与验收标准映射

### 书库与原页阅读（Issue #2）

文件：`tests/e2e/library.spec.js`（串行执行，状态按顺序流转）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | Windows 启动浏览器应用与独立服务，可重复启动并有说明 | 测试每次运行以 `node server/index.js` 启动服务并等待 `listening on` 输出；启动/配置说明见 README「快速开始」与 [configuration.md](configuration.md)；`npm test` 即可重复验证 |
| 2 | 导入多份有文字层 PDF，保存副本，内容摘要身份，同内容不重复 | 「导入多份 PDF 后书库列出」+「相同内容不同文件名不会产生重复身份」：导入后列表 2 行；改名重导后仍 2 行且提示「已存在」；身份列为 SHA-256 前缀 |
| 3 | 书库可列出及再次打开，原页保留原始排版 | 「书库可再次打开文档，原页按原始排版渲染」：书库行点「打开」；PDF.js canvas 渲染完成且像素断言存在大量文字像素（非空白），页数与 PDF 内容一致（8 页） |
| 4 | 翻页、页码跳转、缩放；自动保存并恢复上次阅读页 | 「支持翻页、页码跳转和缩放」（下一页 ×2、跳页到 5、放大 120%/还原 100%）+「阅读位置变化后自动持久保存」（轮询服务端进度直至 `6:1.2`）+「重启服务后新浏览器会话恢复」（杀掉服务进程、同数据目录重启、全新浏览器上下文打开恢复第 6 页与 120%） |
| 5 | 浏览器测试验证导入、再次打开、阅读操作与重启恢复 | 全部用例在真实浏览器中通过 UI 操作（文件选择、按钮点击、输入跳页）完成，无内部函数调用 |

### 页解析与结构化内容（Issue #3）

| 文件 | 覆盖 |
| --- | --- |
| `tests/e2e/parse-api.spec.js`（服务级，mock Docling） | 解析请求 202 → 状态流转 succeeded（含 parseId）；结果按阅读顺序：标题/小节/无序与有序列表/表格（列头+数据行）/图片（data URI 资源）/缺位置段落（bbox null）齐备，页眉页脚（furniture）跳过；**单页字节流上传校验**（mock 收到的上传字节 sha256 = pdf-lib 抽取的单页字节，filename `page-3.pdf`，契约不依赖共享文件路径）；**重启服务后同 parseId 恢复且解析服务零新增请求**；已完成页重复请求 `{ reused: true }` 不重新解析；失败 → 状态 `failed` 带原因 → 重试成功；不同页解析独立（按页保存）；非法页码/未知文档 400/404 |
| `tests/e2e/parse-panel.spec.js`（浏览器级，mock Docling） | 原页先渲染（`data-page` 先就绪）解析不等阅读；面板状态可见（内容列表内联状态条目：未开始/排队中/解析中/已完成）；右侧按阅读顺序渲染标题/段落/列表（ul+ol）/表格（th+td）/图片（img naturalWidth>0），缺位置块照常展示（`data-has-position=false`），页眉页脚不出现；翻页按页解析（mock 收到 `page-1.pdf`、`page-3.pdf`）；回到已解析页与重开文档直接取回（转换请求数不变）；**重启服务后新会话恢复内容且不重新解析**；解析失败状态+原因内联可见（状态徽标 + 失败原因 + 重试按钮）、重试后恢复 |
| `tests/e2e/parse-unconfigured.spec.js` | 未配置解析服务降级：`/api/parse/service` `{configured:false}`、解析请求 503、状态 idle、结果 404；浏览器打开阅读不受影响，面板提示「解析服务未配置」 |

### 阅读器区域树与双层定位（Issue #35）

文件：`tests/e2e/region-tree.spec.js`（串行，mock Docling 固定结果；固定数据 `layout-page.json` 模拟真实服务扩展输出 `readeva_layout`——Heron 原始区域（含低置信度被丢弃区域）、提取阶段行级单元（含孤儿单元）、表格 table_cells（含 BOTTOMLEFT bbox 与无 bbox 单元）、furniture 页脚；第 2 页用旧版固定数据 `default-page.json` 代表旧解析成果）。服务同时接 mock MiniMax 与固定 ECDICT 词典，验证翻译/查词入口。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 正文及表格区域逐行展示提取阶段文字单元；区域独立节点 + 简洁类别 + 置信度在详情；未归属垫后；阅读顺序 | 「区域树按阅读顺序组织」：区域顺序 r0标题→r1/r2段落→r3表格→r4图片→r6被丢弃预测；区域头不含正文文字（文字只在单元出现一次）；详情默认收起，展开含类别/置信度/原始框；正文 2 行单元、表格 4 格单元（Beta 缺位置标记）；未归属组为最后一个分组；旧版块列表不重复渲染（`.parse-block` 计数 0） |
| 2 | furniture 默认折叠，展开后可查看与定位 | 「furniture 默认折叠」：折叠态区域/文字不可见；展开后页脚区域（页脚类别）+ 行级文字可见，点击页脚单元 → 原页文字框选中进入视口；再点收起 |
| 3 | 原页双层框、命中文字优先、区域边框/区域节点定位区域、选中强化高亮 | 「原页双层框」：区域框（蓝）与文字框（琥珀）类名/颜色区分；点击文字框 → 文字单元选中且区域不选中（`.page-region-box.active` 计数 0）；区域框顶部未被文字覆盖的条带点击 → 区域整体选中（选中态独占）；右侧区域节点点击 → 区域框选中进入视口 |
| 4 | 悬浮仅高亮，点击才滚动另一侧 | 「悬浮仅高亮」：悬浮区域节点/文字框 → 仅 `.hot` 双向高亮，两侧均不滚动；点击文字单元 → 原页滚动至对应文字框且进入视口 |
| 5 | 缩放与翻页后位置及对象对应正确 | 「缩放后重算」：100%/120% 下区域框=原始 bbox×缩放、文字框=行 bbox×缩放（±2px）；BOTTOMLEFT 表格单元格按页面点高度翻转（t=536.89 → top=305）；缩放重建后框数量不变、悬浮继续可用。翻页用例：「翻页到旧版解析成果」旧版块框联动 + 返回后区域树恢复 |
| 6 | 缺失位置 | 「缺失位置」：无 bbox 单元照常展示无覆盖框，悬浮静默（无提示/无高亮），点击 toast「没有可用位置」约 3s 自动消失，状态保持已完成；同区域有效单元定位不受影响 |
| 7 | 重启恢复 | 「重启服务后区域树恢复」：同数据目录重启，parseId/updatedAt 不变（零重新解析），新会话重开区域树/单元/双层框完整恢复 |
| 8 | 旧解析成果继续可读，提示可重新解析 | 「翻页到旧版解析成果」：`.parse-legacy-hint` 可见（含「重新解析」文案）、块列表照常展示、旧版单层块框联动可用 |
| 9 | 查词与翻译入口可用 | 「区域翻译入口与选文/查词」：区域节点翻译按钮 → 译文卡片紧跟对应区域；跨行选中两个文字单元 → 工具条翻译 → 选文卡片；双击 furniture 页脚词条 → ECDICT 命中卡片 |

服务级补充（`parse-api.spec.js`）：布局数据随解析持久保存——parseId 仍只由 blocks 决定；regions 顺序/置信度/分层/原始框与 prov 框分离；行级单元归属与 bbox（含 BOTTOMLEFT 与缺位置）；落盘记录含 layout；旧版解析结果 layout 为 null。真实 Docling 验证扩展（`verify-real-docling.mjs`）：逐页校验原始区域（类别/置信度/非退化 bbox）、原始框与后处理 prov 框分离、表格区域行级单元覆盖全部网格单元格文字、坐标归属（单元 bbox 与区域 bbox 相交比例）证据记录，重启后布局数据恢复，浏览器区域树/双层框渲染与悬浮高亮。

### 原页与内容块双向联动（Issue #4）

文件：`tests/e2e/linkage.spec.js`（串行，mock Docling 固定结果；固定数据 `linkage-page.json` 含 TOPLEFT 全块定位与一个 `BOTTOMLEFT` 坐标系样例，`broken-positions-page.json` 含零尺寸无效 bbox 与缺位置样例）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 原页区域与右侧内容块支持双向悬浮高亮 | 「双向悬浮高亮」：每个带 bbox 的块有覆盖框（6/6）；悬浮右侧块 → 原页覆盖框 `.hot`，悬浮覆盖框 → 右侧块 `.hot`，移开/切换目标后高亮清除 |
| 2 | 主动选择定位可找到另一侧对应内容 | 「主动定位」：缩小视口并放大到 120% 后点击右侧底部块 → 原页覆盖框 `.active` 且进入视口（此前不可见）；滚动右侧到底后点击覆盖框 → 右侧块进入视口，选中态独占 |
| 3 | 正确处理页面缩放下的有效位置 | 「缩放后覆盖层按当前缩放重算」：120%/100%/83.3% 三档断言覆盖框渲染位置 = bbox（PDF 点坐标）× 当前缩放（±2px）；`BOTTOMLEFT` 样例按页面点高度翻转后仍准；重建不丢框、悬浮继续可用 |
| 4 | 缺失或无效位置仍展示内容；悬浮失败静默，主动定位失败可提示 | 「缺失/无效位置」：零尺寸 bbox（`data-has-position=true`）与缺位置（`false`）块均照常展示且无覆盖框；悬浮静默（自身与原页均不高亮、无提示）；点击 → toast「没有可用位置」且状态仍「已完成」、无错误、无选中残留，提示约 3s 自动消失；同页有效块定位不受影响 |
| 5 | 浏览器测试覆盖双向联动、缩放及无可用位置场景 | 上述用例均为真实浏览器操作（hover/click/缩放按钮/跳页），另覆盖「翻页后覆盖层按新页 bbox 重建并继续联动」 |
| 6 | （审查 B1 回归）画布宽于可视区时主动定位仍可达 | 「画布宽于可视区」：窄视口（700px）+ 放大到 144% 使画布溢出 → 滚到最右后点击左侧内容块 → 原页覆盖框进入视口（此前完全在视口外）；反向点击覆盖框 → 右侧块进入视口 |

### 按阅读位置的解析调度（Issue #5）

服务接口测试 `tests/e2e/parse-scheduler.spec.js`（串行；每用例独立服务进程与 mock，队列内存态隔离后顺序断言才确定；`READEVA_PARSE_CONCURRENCY=1` + 高轮询频率保证确定性）：

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 当前页及后续页优先 | 「阅读位置更新：当前页立即解析，后续页优先排队，前置页降级」：`PUT reading-position {page:3}` 后第 3 页 running、4-8 按 queuePosition 0-4 排队、1-2 降级到队尾（仍 queued，闲置补全覆盖）；mock 实际提交顺序为 page-3 → page-4 → page-5，前置页尚未开始 |
| 2 | 跳页后更新未开始任务优先级 | 「跳页后重排未开始任务」：第 2 页运行中跳到第 6 页 → 队列重排为 [6,7,8,1,3,4,5]（运行中页不取消不重复入队），转换提交顺序 page-2 → 6 → 7 → 8 → 1 → 3 → 4 → 5 |
| 3 | 闲置时解析其他未解析页；已完成结果直接复用 | 「闲置补全」：上报阅读位置后无需其他请求，整本 8 页全部 succeeded（每页有 parseId）；已完成页 POST 解析 → `reused:true` 且转换请求数不变 |
| 4 | 失败页可显式重试，其他页面继续处理 | 「失败页不阻塞队列」（mock 按页失败注入 page-4）：其余 7 页全部完成，失败页状态 failed 带原因、结果 404、不自动重试；「失败页显式重试」：解除注入后 POST 重试 → 202 running → succeeded，仅新增 1 次转换，其他页结果不受影响 |
| 5 | 服务接口测试覆盖 | 以上用例全部走服务 HTTP 接口（import/reading-position/parse/status/progress/result），断言基于 mock 记录的真实提交顺序 |

补充用例：「显式解析请求优先于队列」（并发占满时 202 queued 且置于队首，完成后先解析显式页）；「显式请求置顶不被随后的阅读位置重排降级（pinned）」（置顶页重排后仍在队首：队列 [5,8,2,3,4,6,7]，提交顺序 page-1 → 5 → 8 → 2 → …）；**并发调度**：「并发 2：两页同时转换」（PUT 响应快照即见 p1/p2 双 running、其余排队，扫全后每页恰好一次转换，兼验开局双槽同步填充）、「并发 2 跳页插队」（置顶页先于阅读顺序 3/4/5/7/8，staggered 不预留空槽）、「并发上限钳制」（0/非法值回落 1、配置 3 → 三页同时 running）、「扫全节流」（固定间隔覆盖动态 pacing：开局填充后生效，显式请求不受限）、「动态 pacing：背景派发间隔随最近转换耗时缩放」（慢页相 p3→p4 间隔 > 150ms，setConvertDelay 切快页后收敛至慢相的一半以下——阈值为相对倍数，CI 负载下不飘；两相开局均双槽同步）；**pacing 按文档分桶**（固定 800ms 间隔 + 快页 + 并发 2：B 的首页先于 A 的第一个被间隔约束的背景页派发、B 的背景页间隔 ≈ B 自己的 800ms——A 的间隔不挡 B）、**当前页豁免 pacing**（固定 1200ms 间隔 + 跳页：当前页在下一槽释放时立即派发，间隔 < 900ms，不被 1200ms 背景间隔拖住）、**不节流档**（`READEVA_PARSE_SWEEP_PACING_FACTOR=0`：并发 2 下第 3→4 次提交间隔 < 150ms，无 pacing 等待）；「单页解析请求不触发整本调度」（Issue #3 行为保持）；「进度快照基于持久化记录：重启服务后进度不丢、已完成页不重新解析」；「阅读位置与进度接口的参数校验与降级」（非法页 400、未知文档 404）；「未配置解析服务：阅读位置更新降级不调度，进度接口仍可用」。

B1 规模回归：「B1 规模回归：进度/重排接口走轻量状态索引，不逐轮全量读盘」——导入 210 页 PDF，直接落盘 210 条 ~600KB 成功记录（含 base64 图片资源，等价真实单页记录体积）；首次调用建立轻量状态索引后，连续 3 次 `GET /parse/progress` 与 1 次 `PUT reading-position` 各自耗时 < 250ms（退回全量读盘会退化到数百 ms/轮，审核官实测 ~0.3s/139MB），且不触发任何新增解析。

浏览器级用例 `tests/e2e/parse-inline-status.spec.js`（mock Docling，Issue #5 收敛轮后的验收契约）：**单页解析状态内联在内容列表**（状态徽标 + 「第 N 页」说明，进行中/排队中带状态标记；失败条目带「解析失败」徽标 + 失败原因 + 显式重试按钮，就地重试后恢复）；**整体进度为面板头部一处静态文本**（如「解析 12/215 · 失败 1」，失败只计数不列页码）——事件（派发/完成/失败/重试/翻页）时取一次快照更新，阅读视图打开期间另以固定 8s 间隔慢刷新（离开阅读视图即停止，无每秒轮询）：用例断言空闲 3s 内无整本进度请求、12s 内恰一次慢刷新且间隔落在 5–10s、返回书库后不再出现整本进度请求；**独立进度区彻底移除**（无 `#parse-progress` 容器、无逐页页码芯片）；闲置补全后台完成且整本每页恰好一次转换（转换请求数不变），已完成页直接复用不重新解析；「事件驱动自愈」——删除已解析页落盘记录模拟「队列丢失 + 记录缺失」状态后，面板自动重报阅读位置，该页重新入队解析并回到 8/8。

既有浏览器用例适配（调度交付后的行为变化，意图不变）：`parse-panel.spec.js` 的「跳页到第 3 页」改为断言 page-3.pdf 确实被请求（整本调度会补全其他页，提交顺序断言移至 parse-scheduler.spec.js）；「回到已解析页与重开文档」先等待后台补全完成再断言复用；「解析失败状态与原因可见，重试后恢复」改用未解析的 sample-b（行为脚本第 1 次成功、其后失败）。收敛轮内，原「面板状态徽标/错误区/独立重试按钮」断言统一改为内容列表内联状态条目断言（`#parse-state .parse-entry[data-page-status=…]` + `.parse-entry-badge` + `.parse-entry-retry`），`linkage.spec.js` 的「悬浮静默」断言同步改为内联状态条目语义。

## 客户端退出与重连恢复（Issue #6）

服务接口测试 `tests/e2e/client-session.spec.js`（串行；每用例独立服务进程与 mock；小宽限期 `READEVA_CLIENT_GRACE_MS` + 串行并发保证确定性；**到期处置只观察只读 session 端点，进度轮询会刷新 lastSeen 从而取消到期**）：

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 浏览器关闭后独立本地服务继续运行 | 「验收 1」：最后一次客户端请求（`PUT reading-position`）后不再发送任何请求，mock 记录服务自主派发完全部 8 页并落盘（默认宽限期 5 分钟在用例时长内不触发） |
| 2 | 宽限期到期：完成已开始页并持久保存，清除尚未开始的任务 | 「验收 2」：宽限期 800ms + 拉长转换（约 1s/页）→ 到期后运行中的第 1 页继续跑完（结果可取回、parseId 合法），2-8 被清除（idle、永不派发、`convertCalls==1`）；**幂等**：再次越过宽限期后已完成保留、清除保持清除、零新增派发、已完成页 POST 仍 `reused:true` |
| 3 | 宽限时间可配置；短暂断线按宽限规则处理 | 「验收 3」：宽限期 3000ms 内「断线」间隙队列照常推进（`convertCalls` 增至 2）且会话未过期；宽限内回来重新上报 → 队列不受影响直接继续，整本 8/8、每页恰好一次转换 |
| 4 | 重连取回已完成成果，并按当前阅读位置重新调度未完成页 | 「验收 4」：到期清除后重连（上报阅读位置到第 3 页）→ 已完成第 1 页复用（parseId/blocks 前后一致、零新增转换），未完成页按「当前页 → 后续页 → 前置页」重新调度（提交顺序 `page-1 → 3 → 4 → … → 8 → 2`），整本 8/8 |
| 5 | 使用可控解析响应验证退出/失联/宽限/排队清除/运行中页完成及重连恢复 | 全部用例基于 mock 可控延迟（`convertDelayMs`）与真实提交顺序断言；浏览器级端到端（`client-session-browser.spec.js`）：真实浏览器打开文档 → `page.close()` 关闭浏览器页面 → 服务继续运行（运行中页跨 1.5s 宽限期完成落盘）→ 宽限期到期清除未开始任务（零新增派发）→ 新页面重连取回成果（parseId 不变）并按阅读位置重新调度，全程 4 页各一次转换 |

补充用例：
- 「默认宽限期 300000ms」：不配置 `READEVA_CLIENT_GRACE_MS` 时 session 端点报告 5 分钟默认值且不误判到期（隐藏标签节流取舍：页面内定时器节流约 1 次/分钟，默认 5 分钟 ≈ 5 个节流心跳余量；既有会话用例全部显式配置短宽限期，不受影响）。
- 「会话端点只读观察」：`GET /api/documents/:id/session` 返回 `{ lastSeen, graceMs, expired }`，宽限期可配置（graceMs=1000），**观察期持续轮询 session 不刷新 lastSeen、到期照常发生**；未知文档 404；未配置解析服务时 `{ supported:false }` 降级。
- **跨文档取任务轮转**：「round-robin 并发 1」两文档（8 页 + 4 页）严格交替派发（`A1,B1,A2,B2,…,B4,A5…A8`，按单页字节 sha256 映射断言）；「round-robin 并发 2」A 未排空前 B 已开始（`B1` 先于 `A8`），12 页各一次转换。
- **状态索引**：解析落盘写 `index.json`（条目含页文件 mtime/size 快照，与页记录一致）；重启后冷启动经索引取状态（进度/parseId 与重启前一致，结果接口完整）；**失效回退**：外部删除页记录 → 状态回到未开始（索引不覆盖文件存在性）；外部替换页记录 → 状态反映新内容（索引防过期）。

### 选词查词与 ECDICT 离线词典（Issue #7）

文件：`tests/e2e/dictionary.spec.js`（串行；按父规格使用**固定 ECDICT 结果**：构建脚本从小型固定 CSV `tests/fixtures/dict/ecdict-fixture.csv` 生成临时词典目录，服务以 `READEVA_ECDICT_DIR` 指向它，**不依赖真实数据文件**；真实数据由 Hans 下载构建后人工验收）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 在右侧解析原文选词可主动查询 ECDICT 英汉词条 | 「双击选词 → 查词 → 卡片展示」：真实浏览器双击选中段落中的词 → 工具条浮现 → 点「查词」主动发起 → 服务端命中固定词条，卡片展示词条、音标、中英释义、考试标签芯片（高考/六级/考研/雅思）、柯林斯星级/牛津核心、词形变化与来源许可脚注；服务级覆盖大小写/首尾标点/空白归一、词组（含空格键）、大写词原始词形（NASA）、撇号/连字符词条（`'hood`/`-gate`）均命中 |
| 2 | 查询结果展示词典提供的释义等可用信息，无词条时明确反馈 | 命中卡片展示释义等全部字段（服务级断言完整字段：phonetic/translation/definition/pos/collins/oxford/tag/bnc/frq/exchange）；「未收录词条」：查询不存在的词 → 卡片明确反馈「词典未收录「document」」；服务级 404 `{error:"entry not found"}`；非法参数（缺 word/仅空白/超长）400 |
| 3 | 词典数据准备后断网仍可查询，保留所需许可声明 | 「解析服务不可用仍可查词」：关闭 Docling mock 后查词仍命中（查询为服务端纯本地文件操作，不访问网络；构建产物不含网络资源 audio/detail）；许可声明保留在构建产物 manifest（MIT 许可全文 + 数据来源）与结果卡片脚注（ECDICT · MIT License），并由构建脚本用例断言 |
| 4 | 首版不维护查词历史 | 查词后断言浏览器 localStorage 无任何词典/历史键；服务端无查词存储（无历史文件，仅只读查询） |
| 5 | 浏览器流程验证选词、离线命中及无词条情况；依赖和数据下载由 Hans 执行，提供命令 | 选词、命中、未收录、词典未准备均为真实浏览器操作；数据准备命令在 [configuration.md「词典数据准备」](configuration.md#词典数据准备ecdict离线查词) 与构建脚本用例中固化。**Issue #55 起交互改为整词选择 + 查询浮层**（见 Issue #55 节）：单击整词打开浮层、关闭按钮/Escape 关闭清除；未收录/词典未准备改为自动回退 LLM 并标注来源（浏览器用例配 mock MiniMax） |

补充用例：「构建脚本」（固定 CSV → 键去重/字节序排序/许可声明落盘/索引与词条文件一一对应；缺文件报错）；「词典数据未准备」服务级 503（显式空目录，不依赖真实数据是否已构建）；「离线查询」用独立服务+关闭 mock 证明不依赖解析服务。`GET /api/dictionary/lookup` 端点保留（服务级用例继续覆盖归一化/归因/未收录语义）；`web/dictionary.js` 组件由 `web/word-selection.js` + `web/selection-query.js` 取代。

### 选文与内容块翻译（Issue #8）

文件：`tests/e2e/translation-api.spec.js`（服务级）+ `tests/e2e/translation-browser.spec.js`（浏览器级）。按父规格，日常自动化使用**固定 mock MiniMax 翻译响应**（`tests/helpers/mock-minimax.js` 实现 MiniMax 中国站 OpenAI 兼容线协议 `POST /v1/chat/completions` 的 HTTP mock，返回确定性固定译文，可运行时注入失败/延迟并检查调用记录；服务以 `READEVA_MINIMAX_BASE_URL` 指向 mock，密钥用测试值），**不依赖真实外部服务/密钥**；真实接入验证见下节。**Issue #55 起选文的主动翻译改为查询浮层临时预览（不落盘）**：浏览器用例中存量选文译文改由服务端 API 预置（POST /translations），覆盖其恢复/复用/删除契约；新建选文查询走 Issue #55 浮层（见下节）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 用户可在右侧主动翻译选文或整个内容块，默认中文 | 浏览器：块「翻译」按钮点击 → 译文渲染在对应块旁（标注来源「内容块」/「选文」、目标语言「→ 中文」、引擎 MiniMax-M3.1-Flash）；选文经工具条「翻译」→ 译文在包含选文的块旁；服务级：POST `{kind:'block'}`/`{kind:'selection'}` → 201，译文字段齐备（默认 `targetLanguage: 'zh'`），列表/表格按块结构提取源文本、图片块 400 |
| 2 | 服务端调用 MiniMax 中国站 MiniMax-M3.1-Flash，密钥用指定环境变量，客户端不接收密钥 | mock 收到 `model=MiniMax-M3.1-Flash` + `Authorization: Bearer` 形态 + 待翻译文本；`/api/translate/service` 暴露 `{configured, model, defaultTargetLanguage}` 且不含密钥；翻译响应不含密钥值；未配置（显式置空 `MINIMAX_API_KEY`，兼容本机已设真实密钥的环境）→ 503 `{error:'translation service not configured'}` + 浏览器失败提示「翻译服务未配置…MINIMAX_API_KEY」 |
| 3 | 译文绑定文档、页解析身份、来源及目标语言，显示在对应内容旁 | 译文记录绑定 documentId/parseId/page/sourceKind/blockId/sourceKey/targetLanguage（块 `block:<id>`；选文 `selection:<sha256>`，空白差异归一后同一键）；跨语言共存（同块 zh/en 各自保存与复用）；浏览器断言译文元素紧跟来源块（块后/包含选文的块后），错误 parseId/跨页/未解析页 409 |
| 4 | 翻译完成自动保存，重新打开恢复，已有对应译文直接复用 | 落盘 `translations/<docId>/<parseId>.json`；重启服务后 GET 恢复全部译文且解析/翻译零调用；重复请求 200 `{reused:true}` 零上游调用；浏览器：重复点击直接展示已有译文零调用、重开文档恢复 + 「已有译文」chip（`data-reused=true`）、重启服务后新会话恢复；在途去重（并发同键仅一次上游调用） |
| 5 | 请求中与失败状态可见，失败不写入成功译文 | 浏览器：mock 延迟下请求中元素可见（「翻译中…」）→ 完成替换；mock 失败 → 错误元素可见（含原因）→ 重开文档无残留（服务端零写入）→ 恢复后重试成功；服务级：失败 502 明确反馈、GET 不含该来源、重试 201；解析替换防污染：慢翻译在途 → 外部删记录+换 DoclingDocument 重解析 → 新 parseId，旧响应 409 `page parse replaced during translation`，新解析零写入（无新译文文件） |
| 6 | 模拟翻译响应测试保存与复用；真实 MiniMax 接入验证 | 模拟层：上全部用例基于 mock 固定译文与可控失败/延迟；真实层：`node scripts/verify-real-minimax.mjs`（中国站 `api.minimax.cn` + MiniMax-M3.1-Flash 真实调用，指定 PDF 代表页，块+选文真实译文、复用与重启恢复、浏览器真实链路截图留档，退出杀树自证端口释放），结果记录见 PR |

补充用例：「参数校验」（缺 parseId/非法来源/空选文/超长选文/块不存在/缺块 id/非法语言码 400，未知文档 404，非法页码 400）、「目标语言绑定」、「列表/表格/图片块的源文本提取语义」、「删除译文」（服务级：块/选文删除 200 `{deleted:true}` 后 GET 不再返回、删除后可重新翻译、未知来源 404、parseId 不一致 409 与 POST 同语义、非法参数 400、**重启后仍不返回**（删除落盘）；浏览器级：**多译文映射**——同块块译文与选文译文按来源顺序排列且每卡片含原文预览（前 60 字符 + …，title 完整悬浮）与来源标注（内容块/选文）；**删除按钮**——点击就地消失、重开不恢复、删除零翻译调用）。既有 88 用例全量回归（Issue #8 新增按钮/译文元素不改变既有块结构与联动行为）。

### 重新解析与安全替换（Issue #9）

文件：`tests/e2e/reparse-api.spec.js`（服务级）+ `tests/e2e/reparse-browser.spec.js`（浏览器级）。全部使用固定 mock Docling 结果与固定 mock MiniMax 翻译响应，不依赖真实外部服务。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 用户可请求重新解析指定页，首版每页仅保留当前解析结果 | 服务级：`POST …/reparse` 对已完成页 202 + `reparse:true`（进行中 200 幂等、未解析页等同显式解析 `reparse:false`、未配置 503、未知文档 404/非法页 400）；调度沿用 #5：running/queued 带 `reparse` 标记、并发占满时置顶排队（`queuePosition:0`，三页各恰好一次转换，并发未被绕过）；浏览器级：状态条目「重新解析」按钮 → 「正在重新解析…」可见（转换放慢下捕获） |
| 2 | 新解析成功后整体替换该页解析并清除其绑定旧译文 | 服务级：不同文档重解析 → 新 parseId；结果接口返回新解析内容；**translations/<docId>/ 下只剩新 parseId 的文件**（旧文件真删、目录级断言）；旧 parseId 的翻译请求 409；新 parseId 可重新翻译；清除是持久行为（重启服务后旧文件仍不存在、新译文恢复、零解析调用）；相同内容重解析（parseId 不变）时绑定译文保留（身份不变则译文仍有效）；浏览器级：新内容替换（旧标题消失/新标题与表格出现）→ 旧译文卡片消失（`.block-translation` 0，服务端 GET 同步为空）→ 重新翻译 → 卡片文本与 `translations/<docId>/<新parseId>.json` 条目一致（展示与落盘一致） |
| 3 | 重新解析失败保留原解析及译文 | 服务级：mock 按页失败注入 → 状态端点 `failed` + `reparseFailed:true` + 保留的原 parseId + 失败原因；结果/译文接口、落盘页记录（仍 succeeded）、译文文件全部不变；解除注入后重试重新解析 → 成功替换并清除旧译文；浏览器级：失败条目可见（原因 + 「已保留原解析与译文」+ 就地「重试重新解析」），失败期间旧内容与旧译文卡片保留，重试成功后替换并清空 |
| 4 | 旧解析对应的翻译响应即使延迟返回也不会写入新解析 | 服务级：慢翻译在途（确认已到达上游）→ 重新解析替换 → 迟到响应 409 `page parse replaced during translation`、新旧 parseId 均无译文文件（零写入）、上游调用计数 +1；**写入顺序**：替换前已入链的旧译文保存先执行（201）→ 替换完成后旧文件被整体清除（无残留孤儿文件） |
| 5 | 浏览器展示与保存结果一致 | 浏览器级全部为真实 UI 操作（按钮点击/翻页/翻译按钮）：重解析后译文空态与服务端 GET 一致、重新翻译后卡片与落盘文件一致、失败保留态的界面（内容/卡片）与接口数据一致 |

### 成果包导出、导入与冲突处理（Issue #10）

文件：`tests/e2e/bundle-api.spec.js`（服务级）+ `tests/e2e/bundle-browser.spec.js`（浏览器级）。全部使用固定 mock Docling 结果与固定 mock MiniMax 翻译响应，不依赖真实外部服务。确定性设计：书库视图不触发解析调度，冲突状态（删页记录）在书库操作期间稳定；往复恢复用第二份独立服务（全部页预解析，打开后零调度）承载导入。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 导出包含当前页解析、相关资源、绑定译文、阅读位置、PDF 内容身份及格式版本，默认不包含 PDF | 服务级：`GET …/bundle` 附件下载；`kind`/`formatVersion`/`exportedAt`/`document.sha256`/`readingPosition` 齐备；仅已成功页进入包；页解析 blocks 与结果接口一致、图片 data URI 资源随包；绑定译文按页记录 parseId 携带；包内无 `%PDF-` 字节特征。浏览器级：书库行「导出成果包」→ 真实附件下载（`.readeva.json`）+ 状态行汇总（页数/译文条数/位置）；阅读视图工具条不含 bundle 入口（纯阅读控制） |
| 2 | 导出获得关联一致的快照，后台解析或翻译写入不产生错配成果 | 服务级：translations 目录残留文件（#9 残留模拟）不进包（按页记录 parseId 取译文，不扫目录）；慢翻译在途 + 重新解析替换并发期间导出——页记录 parseId 与其绑定译文同源（每条 `translations[].parseId === 页 parseId`）；防污染 409 后平息快照零旧译文 |
| 3 | 导入校验成果包结构与原 PDF 内容身份，错误匹配不写入成果 | 服务级：结构无效 10 类（缺/高版本、kind、身份字段、页 parseId 不一致、译文 id/parseId 不一致、重复页、页码越界、非 JSON）→ 400 且零写入（结果/译文/位置前后一致）；错误 PDF（包 A 导入文档 B）→ 409 identity-mismatch 且文档 B 解析/译文/位置全部不变；未知文档 404、非法模式 400。浏览器级：身份不符 → 对话框错误提示（仅可关闭）+ 零写入；kind 不符 → 「成果包格式无效」提示 + 零写入 |
| 4 | 显示冲突页数，提供覆盖已有页面、仅导入缺失页面、取消导入三种选择 | 服务级：inspect 返回 `{conflictPages, missingPages}` 且零写入（页记录/位置文件字节级不变）；仅补缺只写缺失页（已有页本地独有译文不触碰）；覆盖整体替换（本地独有译文被清除、译文集合与包内一致）。浏览器级：对话框展示冲突页数 → 取消/仅补缺/覆盖三按钮逐一操作，状态行汇总（写入页数/覆盖/补缺/译文条数/位置恢复），面板就地刷新 |
| 5 | 以页面解析和绑定译文为整体导入，恢复相关资源与阅读位置 | 服务级：清空解析/译文/位置后覆盖导入 → 页记录（同 parseId）、图片 data URI 资源、绑定译文集合、阅读位置全部恢复；空书库迁移往返（第二服务导入改名同内容 PDF + 成果包 → 全部恢复；重复仅补缺零写入 `readingPosition:null`）。浏览器级：独立书库行 UI 导入覆盖 → 状态行汇总 + 书库「上次阅读」列同步 → 全新会话重开恢复到导出时刻页码与缩放、解析内容与「已有译文」直接取回（零新增转换） |
| 6 | 并发保存一致性 | 服务级：导入与在途翻译并发（同 parseId）→ 译文串行链合并写入（迟到响应 201、落盘文件合法 JSON、包内译文与在途译文共存、无丢失更新）；慢翻译 + 重解析替换并发期间的导出快照关联一致 |

### 确认删除书库文档及其成果（Issue #11）

文件：`tests/e2e/delete-api.spec.js`（服务级）+ `tests/e2e/delete-browser.spec.js`（浏览器级）。服务级使用固定 mock Docling/MiniMax；导入源文件为书库外临时副本（验证「删除书库副本、源文件不受影响」语义）；运行中迟到场景由 mock 延迟（`setConvertDelay`/`setDelay`）与失败注入（`setFailPages`）制造确定性时序，用 mock 的转换提交/结果取回计数作完成信号。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 删除前要求确认，取消时保留文档与成果 | 浏览器级：书库行「删除」→ 确认对话框展示文档名、删除范围（副本/解析/译文/阅读位置）与「源文件不受影响」；取消 → 对话框关闭、**零 DELETE 请求**（请求跟踪断言）、书库行仍在、服务端列表与磁盘副本不变。服务级等价：删除未知文档 404 零写入（documents.json 与成果目录字节级不变） |
| 2 | 确认后删除书库 PDF 副本、解析、译文及阅读位置，保留导入源文件 | 服务级：`DELETE` 200 → 逐项落盘核对：`library/<id>.pdf`、`parses/<id>/`（页记录+index.json）、`translations/<id>/`、`progress/<id>.json`、documents.json 条目全部消失；书库列表只剩其他文档（内存同步）；其他文档成果与词典目录（非文档级）不受影响；导入源文件字节级保留。浏览器级：确认 → 行移除、状态行「已删除」、端点 404、磁盘副本与元数据条目移除 |
| 3 | 移除未开始任务，运行中解析/翻译返回后不重建被删除成果 | 服务级：并发 2 下页 1/2 运行中、页 3 排队 → 删除 → 运行中页（一成一败两条路径）完成后 parses 目录不重建、结果 404；页 3 从未提交转换（请求数停在基线）；慢翻译在途删除 → 迟到响应 404、translations 目录不重建 |
| 4 | 删除后重新打开书库及重启不恢复 | 服务级：同数据目录重启 → 列表不含已删文档、元数据端点 404、磁盘成果不回来；未删文档成果照常保留；同内容重新导入为全新空文档（无残留解析/译文/位置——孤儿落盘文件不存在）。浏览器级：全新会话重开书库仍无该文档 |
| 5 | 端点与成果包联动 | 服务级：删除后 18 个文档级端点逐一 404（元数据/副本/进度 GET+PUT/整本进度/会话/解析请求/状态/结果/重解析/阅读优先级/译文 GET+POST+DELETE/成果包导出/校验/导入/重复删除）；成果包导出/校验/导入 404（与 #10 联动） |

### 阅读器图片、翻译与成果生命周期（Issue #36）

新增/扩展文件：`tests/e2e/region-tree.spec.js`（图片区域 + 区域翻译 + 重启恢复扩展）、`tests/e2e/translation-api.spec.js`（区域来源扩展）、`tests/e2e/batch-api.spec.js`、`tests/e2e/batch-browser.spec.js`、`tests/e2e/bundle-api.spec.js`（区域译文往返扩展）、`tests/fixtures/docling/layout-page.json`（图片区域图注单元）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 图片区域显示原页裁剪图，可展开图中文字，支持查词与双向定位 | 浏览器（region-tree.spec）：图片区域裁剪图（`img.parse-image`，data URI）随区域展示；图中文字默认折叠（`data-collapsed=true`，单元在 DOM 但不可见，原页图注覆盖框照常渲染）；展开后点击文字单元 → 原页对应文字框选中；双击图中文字 → 工具条查词 → ECDICT 命中；折叠回后点击原页图注框 → 自动展开该层并定位；区域头提供区域翻译入口。「无映射图片区域（矢量图情形）」：无 image block/内嵌裁剪的区域（r7）由服务端按区域原始框生成原页裁剪并展示（naturalWidth/Height ≈ bbox×2.0），无占位降级 |
| 2 | 保留选词查词与跨行选文翻译，增加整个区域翻译；区域原文保留行边界，译文位于全部原文之后 | 浏览器：区域头「翻译」→ 区域译文卡片紧跟区域节点（全部原文之后），来源标注「区域」，原文预览 title 保留换行连接的两行原文；复用（再次点击零新卡片）；跨行选文翻译（既有能力）与查词（既有能力）照常；服务级（translation-api.spec）：区域源文本 = 行级单元按顺序换行连接（mock 收到逐行文本）；跨区域键隔离 |
| 3 | 区域译文严格绑定解析身份及区域，对应译文复用，延迟旧响应不得写入新解析 | 服务级：区域译文 entry 绑定 parseId/regionId/sourceKey=`region:<id>`；重复请求 200 reused 零上游调用；未知区域/无文字区域/无布局数据/缺 regionId 400；parseId 不符 409；防污染：慢区域翻译在途 → 解析替换 → 迟到响应 409 零写入（新 parseId 无译文文件） |
| 4 | 文字、原始区域、归属、裁剪资源及译文自动保存，重启后恢复 | 服务级：layout 随页记录落盘（`parse-api.spec.js` 断言 regions/textUnits 含图片区域图注 + 磁盘记录 + 服务端生成裁剪 `region.crop` 落盘、不参与 parseId）；浏览器：重启服务后区域树/裁剪图（块内嵌与服务端生成 r7 逐字节同源）/区域译文（「已有译文」chip、卡片仍在全部原文之后）完整恢复，parseId/updatedAt 不变；真实环境：6 页布局 + 裁剪 + 区域译文重启恢复（零重新解析） |
| 5 | 成果包含新展示所需全部数据；导出导入后恢复图文、归属、定位及翻译，遵守 PDF 身份校验和冲突处理 | 服务级（bundle-api.spec）：包内页条目含 layout（区域/单元/归属）与图片裁剪资源（块内嵌 + 服务端生成 crop）、区域译文（regionId/sourceKey 一致性）；区域译文结构非法（缺 regionId/非法 regionId/sourceKey 不一致）400 零写入；清空后仅补缺导入 → 布局/裁剪（r7 crop 逐字节）/区域译文/parseId 恢复；身份校验与冲突处理沿用既有用例 |
| 6 | 当前打开的整份 PDF 提供“仅解析失败页”和“全部重新解析” | 浏览器（batch-browser.spec）：阅读视图面板批量区两入口可见（未配置解析服务时隐藏）；服务级（batch-api.spec）：两端点可用 |
| 7 | 仅解析失败页严格选择运行失败且无任何结果的页；保留旧成果的失败页不在范围；尚未解析页继续正常调度 | 服务级：succeeded/重解析失败（记录仍 succeeded）/idle 页均不入选，仅 failed 记录页入选（`retriedPages`）；转换提交仅该页；失败页置顶重试且既有调度队列保持（提交顺序断言）；浏览器：无失败页时明确反馈 + 零转换提交；**批量进行中上报阅读位置**（确定性回归，PR #48 R1 Spec B1）：排队未派发失败页不被重排丢弃（retrySet 保护），全部选中页执行、未解析页正常调度、进度最终 done（API + 浏览器「入口恢复可用」） |
| 8 | 全部重新解析前提示清除旧译文；沿用当前页优先调度，显示完成数量及失败页数 | 浏览器：确认对话框含「清除旧译文」提示，取消零请求（请求跟踪）；确认后批量状态行「全部重新解析：完成 x/y · 失败 n」；服务级：提交顺序 = 当前页 → 后续 → 前置（并发 1 严格序列）；进度接口 `batch` 字段（completed/failed/done） |
| 9 | 逐页新解析成功后整体替换并清除绑定旧译文，失败保留旧成果；旧格式成果可通过重解析获得新展示 | 服务级：reparse-all 后 parseId 变化、旧译文文件真删、新解析译文空态可重译；失败页保留旧成果（记录仍 succeeded + `reparseFailed` 反馈）且批量失败页数 +1；解除注入重跑成功替换（旧成果可升级）；**解析身份不变（相同内容）时绑定译文保留**（`batch-api.spec.js`「解析身份不变（相同内容）时绑定译文保留」——与既有 #9 约定一致，#34 明示「遵守既有产品约定」，无规格冲突）；浏览器：批量重解析后当前页自动刷新新内容 + 旧译文卡片清除；重解析失败页旧内容保留 + 重试入口 |
| 10 | 沿用浏览器完整流程及既有翻译、成果包和重解析测试先例，验证图文阅读、查询翻译、保存重启、成果包往返、两类批量操作及失败保留 | 浏览器用例（batch-browser.spec 5 例 + region-tree.spec 图片/区域翻译/重启恢复）+ 既有全部回归（184 用例）全绿 |
| 11 | 服务公开接口补充验证失败页筛选、优先级、进度、成果一致性及延迟结果身份，不断言内部调用顺序 | 服务级全部基于 mock 记录的真实提交顺序与公开接口（retriedPages/batch/progress/转换提交序）；延迟身份：慢翻译在途 + reparse-all 替换 → 409 零写入；批量接口参数校验（404/503/400） |
| 12 | 使用已有真实 Docling 环境及实际 PDF 代表页验证完整流程，记录结果 | `scripts/verify-real-docling.mjs` 扩展：CUDA 实际使用证据（resolved device）、**全部有效位置图片区域的原页裁剪断言**（块内嵌或服务端生成，缺一即失败）、区域翻译真实 MiniMax 调用（+复用+重启恢复）、代表页子集全部重新解析（批量进度）与仅解析失败页空选择、成果包往返（布局+区域译文+裁剪资源）、浏览器裁剪图展示与截图留档；结果记录见 PR |

### 阅读器选择、跨单元拖选与查询浮层（Issue #55）

新增/扩展文件：`tests/e2e/selection-query.spec.js`（浏览器完整操作，主要证据）、`tests/e2e/selection-query-api.spec.js`（服务级黑盒）、`tests/e2e/dictionary.spec.js`（浏览器流程改查询浮层）、`tests/e2e/translation-browser.spec.js`（存量选文译文改 API 预置）、`tests/e2e/region-tree.spec.js`（Escape 浮层协调、跨单元拖选预览、浮层查词）、`tests/e2e/linkage.spec.js`（服务 env 指向不可达翻译端口，避免内容点击触发真实上游）、`tests/fixtures/docling/word-boundary-page.json`（词边界固定解析：撇号/连字符/引号/逗号）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 新交互仅作用于右侧解析原文；绿色系深浅区分；词内撇号连字符保留、外围标点排除 | 「悬浮单词暖砂预览」：hover 计算 `rgb(247, 240, 223)`（#F7F0DF 暖砂，Issue #56 用户确认更新原绿色系约束）、拖选预览与选中 `#EAD7A5`（选中态另以 `#8A6B30` 强调描边）与 `::selection` 同色；词 span 断言：`reader's`/`well-known`/`don't`/`state-of-the-art` 为单个 token，引号/逗号不属于任何词 span；浮层只覆盖解析原文区域 |
| 2 | 单击整词查词；轻微手抖仍按单击；拖选释放只触发一次整体翻译 | 「单击整词查词典命中」：`cabin` → 浮层词条、选区保留、词典命中零 LLM 调用；「轻微手抖（3px）仍按单击」：mousedown+3px+mouseup → 词典路径（非翻译）；「跨单元拖选」与「正反向跨区域拖选」：真实 mouse down/move/up，每次释放恰好 +1 次上游调用，mock 收到按正文顺序组合的文本（`layout regions`、`preserved Clicking`），反向组合同文本 |
| 3 | 正反向跨文字单元及区域拖选；跳过结果块及操作控件文字 | 跨单元（r1 两行）与跨区域（r1→r2）拖选事件 detail 断言 `unitIds`/`anchorUnitId`（真实来源单元 + 最后被选单元锚点）；区域译文卡片存在时拖选组合文本只含解析原文（不含卡片/按钮文字）；旧版块列表跨块拖选组合文本逐字断言 |
| 4 | 选文可正常复制；浮层靠近选区、受视口约束、长结果滚动 | 提交后原生选区 `getSelection()` 覆盖所选词（跨块含浏览器换行）；浮层紧贴释放词下方（±2px）、四周钳制在视口内；4000+ 字长译文 `qp-body` scrollHeight > clientHeight 且 overflow auto |
| 5 | 进入浮层保持选区，结果文字普通选择复制；空白/Esc 关闭清除 | 浮层头部按下选区不变；结果文字拖选产生新选区且 `.q-selected` 高亮保留；Esc/空白点击 → 浮层隐藏 + 选中高亮清零 + 选区 collapsed |
| 6 | 词典无词/故障两条 LLM 回退，来源标记；沿用当前配置与中文 | 「词典未收录」：`organizes` → 注明「词典未收录」+ AI 标签 + 解释 + 引擎；mock 收到 `Word: <词>` 与所在句子上下文；「词典故障」（独立服务空词典目录）→ `dictionaryError` 报告 + 同时返回 LLM 解释；服务级覆盖无上下文回退、LLM 失败 502、未配置 503 |
| 7 | 缓存仅本次打开有效，区分类型/原文/上下文/解析/配置；失败不作成功缓存；请求计数验证 | 同词重复单击 +0 调用；同词不同句子（r1/r2 的 `text`）各 +1 且 mock 收到不同句子；翻译同文本反向拖选 +0；重试成功后重查 +0、换词 +1；重开文档（经书库完整重建）后同词 +1（缓存随打开周期结束）；失败不缓存由重试后计数验证 |
| 8 | 晚响应隔离：关闭/切页/切文档/解析替换后旧响应不得重开或污染 | mock 延迟 700ms：Esc 关闭后晚响应不重开；跳页后浮层关闭且晚响应不污染新页；重开文档后浮层关闭；重新解析（mock 返回不同文档 → 新 parseId）后浮层关闭且晚响应不重开 |
| 9 | 临时查询不持久化；既有区域译文与已保存成果契约不变 | 全部查询后服务端 translations 仅剩预置区域译文一条；localStorage 无任何词典/查询键；区域译文按钮照常落盘并重开恢复（「已有译文」）；旧版存量选文译文经 API 预置后恢复/复用/删除契约由 translation-browser.spec 覆盖 |
| 10 | 服务 HTTP 黑盒：临时查询端点契约 | `selection-query-api.spec.js` 12 例：词典命中零 LLM、未收录回退（含上下文断言）、词典故障 `dictionaryError`、LLM 失败 502/未配置 503、参数校验 400/409/404；预览翻译 200 不落盘（GET 前后一致）、重复预览不服务端缓存、校验与失败语义 |
| 11 | 回归：区域译文、双向联动、普通复制、Escape 协调 | region-tree.spec 16 例全绿（区域树/联动/缩放/缺失位置/重启恢复/区域翻译/浮层查词/Escape 浮层协调）；linkage.spec 6 例全绿（服务指向不可达翻译端口）；selection-query.spec 内含双向定位与区域译文回归断言 |

补充用例（selection-query.spec 19 例）：词边界 fixture 页（第 3 页）专测撇号/连字符/引号/逗号；旧版块列表（第 2 页）单击查词与跨块拖选；长译文滚动；新选择替换旧结果；解析替换用独立页（第 4 页）避免污染后续用例。全部 218 用例（含既有 184+ 本轮新增/改造）在 Windows 本机 `npx playwright test` 全绿（10.1 分钟，串行单 worker）。mock LLM 证据不作为真实模型质量证据；真实 MiniMax 接入验证沿用 `scripts/verify-real-minimax.mjs`（本轮未重跑，适用 SHA 见 PR）。

### 保存产物：单词释义与暖砂默认配色（Issue #56）

新增文件：`tests/e2e/word-notes.spec.js`（浏览器完整操作，主要证据；Issue #70 起迁移至「阅读器测试底座」，7 例断言语义不变）、`tests/e2e/word-notes-api.spec.js`（服务级黑盒）、`server/word-notes.js`（存储）、`web/word-notes.js`（产物块组件）；固定词典 fixture + 可控 mock MiniMax（行为脚本/请求计数）+ 固定 mock Docling，不依赖真实外部服务与密钥。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 仅成功结果可保存；保存成功后块位于来源文字单元下方 | 「保存闭环」：查词成功有「保存释义」入口、未保存预览零产物（服务端空集合）；保存后 `.word-note` 紧跟来源单元（nextElementSibling 直证）；查询失败态无保存入口、零新增产物（选文译文预览的保存入口由 Issue #57 交付，见下节） |
| 2 | 服务端持久化结果及原文范围、插入锚点，绑定文档与 parseId；重开文档、重启服务后恢复 | 浏览器经书库重开恢复同锚点同内容；API 级 note 字段齐备（documentId/parseId/page/anchorUnitId/sourceRanges/createdAt）、服务重启后 GET 一致（服务端真源） |
| 3 | 产物 SHA-256 仅由原文与结果内容的确定无歧义编码产生；不含位置/时间/查询类型；解析有效性隔离 | 字面向量：`sha256(JSON.stringify(["cabin","客舱，船舱"]))`；不同锚点/范围/kind/模型与多次保存均 duplicated 同身份；不同结果与不同原文并存（含同文不同答案）；parseId 不一致 409、解析不可用 409 |
| 4 | 同一保存集合相同 SHA 只有一块；重复保存提示并定位已有块、保持原插入位置 | 浏览器重复保存 → 「已保存过：已定位原有结果块」+ `.is-located` 临时强调（随后消失）+ 块原位不变 + 服务端仍一块；重开后新解释保存为第二块、同锚点按保存顺序排列 |
| 5 | 不同位置的同原文同结果命中同一产物；来源元数据恢复原有位置 | API：不同锚点与范围保存 duplicated、返回原块首次锚点与范围（不被覆盖） |
| 6 | 逐块删除不影响原文、其他产物或当前查询缓存；重开后已删块不恢复 | 浏览器删除后其他页产物保留、同词查询缓存命中（请求计数零新增）、重开不恢复；删除后同查询再保存为同身份新块 |
| 7 | 保存产物纳入成果包导出导入、解析替换和文档删除规则；格式兼容、旧译文保留、错配 parseId 不接纳 | API：导出含 `wordNotes`、导入第二服务恢复同身份与锚点（译文同恢复）；无 `wordNotes` 旧格式包导入成功（译文恢复、产物空）；错配 parseId/非法身份/非法锚点/空白结果/重复条目 400 零写入；**导入前按原文与结果重算产物内容身份：身份不一致（含合法形态伪造 id）400 且全页零写入（多页包校验先行，合法页不部分写入）、合法导入后同内容保存仍 duplicated 同身份不产生第二块**；覆盖导入整体替换（先清后写、旧 parseId 绑定清除）；解析替换（新 parseId）旧文件真删；文档删除移除 word-notes 目录、同内容重导为空集合 |
| 8 | 浏览器闭环与保存失败可重试；必要时 HTTP 黑盒补并发写入断言 | 「保存失败可重试」：解析记录删除后保存 409 就地提示、按钮恢复可重试、恢复后重试成功（失败零写入以落盘文件直证）；API 并发：8 路并发保存串行链合并不丢条目（落盘文件合法 JSON）、同内容并发仅一次落盘其余 duplicated |
| 9 | 更新术语与文档；新契约可支持后续选文译文而不要求提前实现拖选 | GLOSSARY「保存产物」/「整词选择」暖砂配色、architecture（数据模型/API/生命周期/成果包/删除范围/新章节）、README（功能说明已迁至 docs/features.md）、v1-spec 配色表述同步；保存契约字段（sourceText ≤20k、sourceRanges、anchorUnitId）与查询类型解耦，选文译文复用无需本实现改动 |

补充：暖砂默认配色（悬浮/来源 `#F7F0DF`、选中 `#EAD7A5`、强调 `#8A6B30`）由 word-notes.spec 专例断言（悬浮底色、选中底色、浮层来源标签与保存入口、产物定位轮廓强调色），selection-query.spec 悬浮用例同步更新为暖砂向量；`scripts/build-dictionary.mjs` 目录换入增加 EPERM/EBUSY/EACCES 有限重试（Windows 原子换入瞬态锁，与 `server/fs-utils.js` 同既有模式，修复间歇性 beforeAll 误报）。全部 250 用例 Windows 本机 `npx playwright test` 全绿（约 10.5 分钟，串行单 worker）。mock LLM 证据不作为真实模型质量证据；真实 MiniMax 接入验证沿用 `scripts/verify-real-minimax.mjs`（本轮未重跑）。

### 选文译文保存与原文关联高亮（Issue #57，PR65 Fix1 增量复审后修复）

新增文件：`tests/e2e/selection-save.spec.js`（浏览器完整操作，主要证据，16 例串行，含 Fix1 新增 4 例）；扩展：`tests/e2e/word-notes-api.spec.js`（服务级黑盒，Issue #57 选文译文契约组）、`tests/e2e/word-notes.spec.js`（预览保存入口用例适配）。变更文件：`server/word-notes.js`（kind 枚举）、`server/index.js`（POST sourceText 规范字段 + word 别名 + targetLanguage 注记）、`server/bundle.js`（kind=translation 与 targetLanguage 校验）、`web/api.js`、`web/selection-query.js`（保存译文入口与保存载荷）、`web/word-notes.js`（译文卡片渲染 + 来源范围关联高亮 + 删除/批量移除清理）、`web/word-selection.js`（容器级范围单元 id）、`web/styles.css`（`.q-linked-source` 暖砂关联底色）。固定词典 fixture + 可控 mock MiniMax + 固定 mock Docling，不依赖真实外部服务与密钥。

**PR65 Fix1（两阻塞修复，接口 TDD RED→GREEN，浏览器 E2E 复现并验证）**：

- **Fix1 B1（Spec 阻塞：删除悬停中的保存块后来源高亮残留）**：机理 = 节点移除不派发 mouseleave。修复 = 删除成功与解析替换批量移除（parseId 变化分支）移除卡片前显式 `clearSourceHighlight(card)`（仅清理该卡片记录的词，不动 `.q-selected`/原生选区/其他卡片）；删除失败不清（卡片保留、悬停关联仍在）。E2E：「删除悬停中的保存块」（RED 实测残留 [t8:Region, t8:frames] → 修复后清零、普通文字选区保留）、「删除失败（409）保留卡片与来源关联高亮；恢复后重试成功并清理」、「解析替换批量移除」（替换后无残留；注：批量分支被内容重渲染掩盖，属防御性清理，E2E 覆盖端到端路径）。
- **Fix1 B2（Standards 补查阻塞：旧版/未映射多容器块悬停错亮首容器）**：机理 = 范围偏移相对具体 li/td 容器而落库 unitId 为块级，悬停解析只取块内首个容器。修复 = 采纳补查 Path A：`web/word-selection.js` 范围单元改为容器级标识（多容器块 → `块 id.容器序号`，如 `b2.1`；单容器块/文字单元不变）；`web/word-notes.js` `getRangeEl` 按容器序号解析、旧产物块级范围回退首容器。插入锚点仍正文顺序最后来源单元（块级）；内容身份 SHA 不变（范围不参与身份）；旧保存产物/旧成果包兼容（服务端 id 形态校验已允许点号，服务端零改动）。**历史边界：容器级标识自本修复起生效，此前旧产物的块级范围未记录容器归属、无法恢复原容器（不回填、不猜测），悬停按首容器回退**。E2E：「旧版多容器块（列表/表格）」（page-3.json：第 2 个 li 内拖选 → 范围 `b2.1`、悬停只亮被选词；表格 td 容器序 5 → `b3.5`；跨容器正反向拖选 → 两段范围 `b2.0`/`b2.1` + 缓存零新请求 + duplicated；重开后逐卡悬停关联恢复）。

| # | Issue #57 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | 仅显式保存成功结果才插入持久块；单单元紧随该单元，跨单元/区域紧随最后被选单元；反向拖选按正文顺序锚定 | selection-save「单元内拖选保存」（t5 锚点 + 范围字面向量 21..47）、「跨单元与跨区域拖选保存」（t6/t7 锚点；`#parse-blocks` 末尾非产物块；服务端范围 [t6 30..39, t7 0..8]）、「反向拖选保存」（反向拖选保存命中已保存产物、锚点仍 t7） |
| 2 | 真实来源范围与锚点持久恢复；跨区域译文不落内容列表末尾 | 「重启服务后恢复」：stopService→startService 同数据目录重开，锚点/范围/身份逐字段一致且悬停关联照常；word-notes-api「成果包含 kind=translation 产物」导出→导入第二服务恢复同身份/锚点/范围/targetLanguage；用例 2「不落末尾」直证 |
| 3 | 悬停保存块仅对应原文范围高亮；移出结束关联保持有效选区；保存块文字普通复制 | 「悬停保存译文块」：`.q-linked-source` 恰为 [t6:preserved, t7:Clicking]、计算色 rgb(247,240,223)，范围外词不亮；悬停期间 `.q-selected` 保持；移出后关联清零且原生选区仍在；「保存块文字普通选择复制」：块内拖选复制成功且不触发新浮层；**Fix1 B2**：「旧版多容器块」（第 2 个 li / td 容器内保存 → 悬停只亮被选容器内被选词，首容器词不亮；跨容器两段范围各自命中；重开恢复） |
| 4 | SHA 去重定位已有块保持原位置；原文或结果不同并存；位置不参与摘要 | 「反向拖选保存」（同文同结果 duplicated 定位已有块、无新增块）、「原文或结果不同可并存」（重开后同锚点第二块、不同原文同结果并存）；API「身份不含查询类型」跨种类同内容同身份、成果包导入后同内容保存仍 duplicated（#56 既有） |
| 5 | 逐块删除持久生效；保存/删除失败可识别可重试；未成功不呈现为已保存/已删除 | 「保存失败可重试」（解析记录删除 → 409 就地提示 + 失败零写入落盘直证 + 恢复后重试成功）、「删除失败可重试」（DELETE 409 → 卡片保留 + 落盘不变 + 重试成功 + 重开不恢复）；「在途结果隔离」中未保存预览零产物；**Fix1 B1**：「删除悬停中的保存块」（成功移除清理来源高亮、普通选区保留）、「删除失败（409）」（失败保留关联、重试成功清理）、「解析替换批量移除」（替换后无残留） |
| 6 | 成果包往返、parseId 替换/保留、文档删除、旧译文兼容、在途结果隔离 | word-notes-api #57 组（成果包往返 + 非法 kind/targetLanguage 400 零写入）与 #56 既有生命周期组全绿（解析替换清除旧绑定、文档删除移除目录、无 wordNotes 旧格式包兼容、8 路并发保存串行链）；selection-save「在途结果隔离」（慢预览 Esc 后晚响应不重开、无自动保存） |
| 7 | 浏览器串起完整流程；回归区域操作与双向联动；必要时 HTTP 黑盒 | selection-save 12 例全流程（拖选→保存→悬停→复制→重开/重启→删除）+「回归」用例（区域译文卡紧随区域节点、双向联动 `.page-text-box` active、缓存计数：重开后 +1 / 同页重复 +0）+ 既有 region-tree/selection-query/linkage 套件全量回归 |
| 8 | 同步术语、产品说明及验收映射；35 条故事逐项覆盖 | GLOSSARY「保存产物/整词选择/查询浮层/临时查询」、architecture（数据模型/API/保存产物章节）、README 功能条目（已迁至 docs/features.md）、本节映射表（下表）；mock 证据不作为真实 LLM/Docling 质量证明 |

**父规格 #54 全部 35 条用户故事 → 覆盖证据映射**（Story → 交付轮次 → 证据）：

| 故事 | 交付 | 覆盖证据（测试/实现） |
| --- | --- | --- |
| 1 悬浮单词浅绿（暖砂）预览 | #55/#56 | selection-query「悬浮单词暖砂预览」rgb(247,240,223)；word-notes「暖砂默认配色」 |
| 2 单击查词浮层保持选中 | #55 | selection-query「单击整词查词典命中」（选区保留 + 零 LLM） |
| 3 词内撇号/连字符保留 | #55 | selection-query「词边界」+ word-boundary fixture（reader's/don't/state-of-the-art 单 token） |
| 4 外围标点不计入查词 | #55 | selection-query「词边界」（引号/逗号不属于任何词 span）+ 词典 API 归一化用例 |
| 5 按下直接拖动无需长按 | #55 | selection-query「跨单元拖选」（mousedown→move→up 即拖选） |
| 6 拖动预览范围 | #55 | word-selection `.q-preview` 暖砂选中色；selection-query 拖选预览交互（释放前预览类） |
| 7 正反向拖选 | #55 | selection-query「正反向跨区域拖选」（反向同文本缓存零新请求）；selection-save「反向拖选保存」 |
| 8 释放整体翻译一次 | #55 | selection-query「跨单元拖选」chatCalls +1 断言；selection-save 各保存用例 |
| 9 轻微手抖按单击 | #55 | selection-query「轻微手抖（3px）」+「阈值内靠词缘」 |
| 10 跨单元/区域按正文顺序翻译 | #55 | selection-query「跨单元/跨区域」组合文本断言（preserved Clicking） |
| 11 不混入结果块/控件文字 | #55/#57 | selection-save「回归」：mock 收到 `preserved Clicking`（产物块在途时组合文本仍纯） |
| 12 同一浮层 | #55 | selection-query「新选择替换浮层旧结果」（复用同一浮层） |
| 13 长结果滚动 | #55 | selection-query「长译文在浮层内滚动」（scrollHeight>clientHeight） |
| 14 进入浮层保持选区 | #55 | selection-query「进入浮层查看保持选区」 |
| 15 空白/Esc 关闭清除 | #55 | selection-query「Esc 关闭」；selection-save 各用例的 Escape 协调 |
| 16 新选择替换旧结果 | #55 | selection-query「新选择替换浮层旧结果」 |
| 17 晚响应隔离 | #55 | selection-query「关闭浮层后晚响应不重开」等 4 例；selection-save「在途结果隔离」 |
| 18 词典无词回 LLM | #55 | selection-query「词典未收录」+ word-lookup API 回退（带句子上下文） |
| 19 词典故障明确报告并走 LLM | #55 | selection-query「词典故障」dictionaryError + API 用例 |
| 20 LLM 标注来源 | #55 | selection-query 来源标签 AI + 引擎标注 |
| 21 加载/失败/重试同浮层 | #55 | selection-query「失败与重试在同一浮层」 |
| 22 缓存本次打开有效 | #55/#57 | selection-query「会话缓存」请求计数；selection-save「回归」（重开后 +1、同页 +0） |
| 23 同词不同句子区分 | #55 | selection-query「不同句子上下文不误复用」（r1/r2 各 +1） |
| 24 关闭文档结束缓存生命周期 | #55 | selection-query「重开文档后临时查询缓存失效」；selection-save 各重开用例 |
| 25 仅显式保存成为持久块 | #56/#57 | word-notes「仅成功结果可保存」；selection-save 全流程（未保存零产物、保存才落盘） |
| 26 单单元保存在单元下方 | #56/#57 | word-notes「保存闭环」nextElementSibling 直证；selection-save「单元内拖选保存」（t5） |
| 27 跨单元译文在最后单元下方 | #57 | selection-save「跨单元与跨区域拖选保存」（t6/t7 锚点、不落末尾） |
| 28 同原文同结果只保存一块 | #56/#57 | word-notes「重复保存定位已有块」；selection-save「反向拖选保存」；API 身份字面向量用例 |
| 29 原文或结果不同并存 | #56/#57 | word-notes「同文不同答案并存」；selection-save「原文或结果不同可并存」；API 并存组 |
| 30 重复保存定位已有块 | #56/#57 | word-notes「已保存过：已定位原有结果块」+ is-located 临时强调；selection-save「反向拖选保存」 |
| 31 悬停块对应原文高亮 | #57 | selection-save「悬停保存译文块」（恰 [t6:preserved, t7:Clicking]，#F7F0DF）+ 重启用例恢复后照常；Fix1：「旧版多容器块」（第 2 个 li/td 容器内保存 → 悬停只亮被选容器，不亮首容器；历史旧产物块级范围按首容器回退、无法恢复容器归属的边界据实记载） |
| 32 逐块删除不影响其他 | #56/#57 | word-notes「逐块删除不影响其他产物与查询缓存」；selection-save 删除失败重试 + 删除后缓存命中；Fix1：删除成功/批量移除同步清理来源临时高亮（失败保留、选区不受影响） |
| 33 重开恢复块及来源关联 | #56/#57 | word-notes「重开恢复」；selection-save「重启服务后恢复」（锚点/范围/悬停逐字段） |
| 34 浮层与保存结果可复制 | #55/#56/#57 | selection-query「结果文字可普通选择复制」；selection-save「保存块文字普通选择复制」 |
| 35 既有区域操作/双向联动/成果生命周期 | #55/#56/#57 | region-tree 16 例、translation-browser、linkage 6 例、bundle/delete/reparse 套件全量回归；selection-save「回归」用例（区域译文卡位置、联动 active、产物块共存） |

补充：选文译文产物与单词释义产物共用同一存储/生命周期/成果包链路（kind 仅展示标注）；跨容器原生复制沿用 #55 既有单 Range 语义（Chromium 不支持多 Range 选区），查询纯度由词 span 组合保证并由 mock 请求文本直证；在途保存/删除的 409/404 防污染由服务端 `withDocLock` 双重校验保证（CODING_STANDARDS §4）。Fix1 补充：来源范围单元为容器级标识（多容器块「块 id.序号」），旧产物块级范围按首容器回退且原容器归属无法恢复（历史元数据未记录，不回填不猜测）；删除成功/批量移除的来源高亮清理为显式调用（节点移除不派发 mouseleave），批量移除分支被内容重渲染掩盖、属防御性清理，E2E 覆盖端到端路径。

## 真实 Docling 与 MiniMax 接入验证

非自动化层，验收时以真实服务执行。**Docling**（脚本已入库：需设置环境变量 `READEVA_VERIFY_PYTHON` 与 `READEVA_VERIFY_PDF`，仓库根目录运行 `node scripts/verify-real-docling.mjs`，结果记录见 PR 描述；Issue #36 扩展：CUDA 实际使用证据、图片区域裁剪资源、区域翻译真实 MiniMax 调用与重启恢复、代表页子集两类批量重新解析、成果包往返）。**MiniMax（Issue #8）**：`node scripts/verify-real-minimax.mjs`（需环境变量 `MINIMAX_API_KEY`——中国站密钥，以及 `READEVA_VERIFY_PYTHON`、`READEVA_VERIFY_PDF`；脚本以默认中国站地址 `https://api.minimax.cn/v1`、固定模型 MiniMax-M3.1-Flash 真实调用，导入指定 PDF 解析代表页，真实翻译块+选文、验证复用与重启恢复、浏览器真实链路截图留档 `.tmp/real-minimax-panel.png`；退出时 `await taskkill /PID <pid> /T /F` 杀整棵进程树、探测 5001/8899 健康端口已不可达并清理临时目录，无残留进程）。脚本不打印、不落盘密钥。结果记录见 PR 描述。脚本退出清理自证（Windows）：启动时由必填环境变量 `READEVA_VERIFY_PYTHON` 指定 docling 环境 python 可执行文件（无本机硬编码回退路径），成功与异常退出路径均通过 `scripts/lib/proc.mjs` 执行 `await taskkill /PID <pid> /T /F` 杀整棵进程树、等待子进程 exit（8s 超时）、探测 5001/8899 健康端口已不可达并在 `finally` 中删除 `os.tmpdir()/readeva-real-*` 临时目录，防止 uvicorn 孙进程（~2GB）与临时文件残留；端口仍可达时打警告（可能是外部遗留进程）：

1. 启动解析服务：`conda run -n readeva python -m uvicorn docling_service.main:app --host 127.0.0.1 --port 5001`（conda 环境 `readeva`，docling 2.153.0）。
2. 启动 Readeva 服务：`npm start -- --docling-url http://127.0.0.1:5001`。
3. 导入 Hans 指定 PDF「Inflight Service Manual - Chapter 3 Business Service.pdf」（215 页），解析代表页：状态流转成功；标题/段落/列表/表格/图片资源按阅读顺序返回（第 15 页含全部五类内容块）；全部块带可用位置。
4. 重启 Readeva 服务：已完成页状态/parseId/完成时间不变，解析服务零新增转换请求（不重新解析）。
5. 浏览器打开阅读视图：右侧面板展示真实解析内容（截图留档 `.tmp/real-docling-panel.png`）。
6. Issue #36 扩展验证：Docling 启动行 `resolved_device=cuda:0`（默认 device=auto 实际使用 CUDA）；**全部有效位置图片区域的原页裁剪**（块内嵌或服务端按区域原始框生成，逐区域断言）；区域翻译真实 MiniMax 调用（多行区域 → 201，复用 200，重启恢复）；代表页子集（原页内容不变临时子集 PDF）全部重新解析（批量进度 completed=6/failed=0，当前页优先）与仅解析失败页（无失败页 → 空选择）；成果包导出 → 清空 → 导入恢复（布局数据/裁剪资源/区域译文）；浏览器图片区域裁剪图展示（截图）。

解析输出质量（内容准确性）由解析项目负责，本项目只验证结果消费、展示与保存恢复。

## 运行

```powershell
# JS/Node 静态检查与格式化校验（Biome）
npm run check

# Python 静态检查、字节码编译与单元测试（与 CI 锁定一致）
uvx ruff==0.17.6 check docling_service tests/python
uvx ruff==0.17.6 format --check docling_service tests/python
python -m py_compile docling_service/__init__.py docling_service/runtime.py docling_service/main.py
python -m unittest discover -s tests/python -p "test_*.py" -v

# Playwright 端到端测试（单次串行执行）
npx playwright install chromium   # 首次
npm test
```

- 测试使用临时数据目录（`os.tmpdir()` 下随机目录），不污染开发书库。
- 服务重启用例验证「关闭浏览器/重启服务后恢复」契约：位置与解析保存在服务端，新浏览器会话即应用重启。
- 失败时 `test-results/`、`playwright-report/` 保留 trace 与报告。
- **Windows 老工作树（`core.autocrlf=true`）行尾排障**：本仓库由 `.gitattributes`（`* text=auto eol=lf`）与 Biome `formatter.lineEnding: "lf"` 统一约束 LF 行尾。老工作树拉取后，未被本次拉取触碰的文件可能仍在工作树中残留 CRLF，表现为 `git status` 完全干净但 `npm run check` 报格式化/行尾错误（`git add --renormalize .`、`git checkout -- .`、`git restore --worktree .` 均不会刷新这些残留 CRLF 文件）。处理方式（二选一）：① 确认 `git status` 无未提交改动后执行 `git rm --cached -r . && git reset --hard` 按 `.gitattributes` 重新检出 LF；② 或执行 `npm run format` 将 Biome 覆盖文件改写为 LF。

### CI 分片（Issue #69）

GitHub Actions 中 `checks` 成功后，`windows-latest` 与 `ubuntu-latest` 各以 4 个分片运行同一全量集合（共 8 个 job，`fail-fast: false`）；分片内沿用本文件的 `workers: 1`、`fullyParallel: false` 与 CI 重试策略，用例逻辑、覆盖与本地默认（全量串行）不变。固定名 `test` 为聚合门控：仅当 `checks` 与 8 个分片全部成功才通过，任一失败/取消/跳过一律失败；分支保护沿用 `checks`、`test`。分片失败时按平台与分片编号上传 `playwright-artifacts-<平台>-shard-<编号>`（`test-results/`、`playwright-report/`）。

分片分组不使用 Playwright 原生 `--shard`（按文件名顺序切分，无法在不重命名测试文件的前提下按实测时长均衡），改用确定性分组脚本 `scripts/shard-tests.mjs`：以 Playwright 自身发现（`playwright test --list --reporter=json`）为枚举真值，与 testDir/testMatch 的任何配置（含全部默认扩展名 js/cjs/mjs/jsx/cjsx/mjsx/ts/cts/mts/tsx）天然一致，**新增 spec 自动纳入，无遗漏无重复**（无用例的空测试文件天然不进分片——Playwright 对其亦无可运行内容），依据 `scripts/shard-durations.json` 的实测每文件耗时（来源记在清单 `source` 字段）做 LPT（最长优先放入最轻分片）确定性分组；清单未收录的新文件自动套用 `default` 权重，清单过期条目忽略并告警；Windows/Linux 各自独立均衡。改动分片数、清单或增删用例后，需重新核验：① `node scripts/shard-tests.mjs --os windows --total 4 --verify`（linux 同理，断言并集=发现全集且无重复）；② `npx playwright test --list` 全量与逐分片文件清单的逐用例身份并集核验（并集=全量、无重复）；③ 更新清单时从 CI 日志按时间戳差分提取每文件耗时（含 hooks/间隙/重试）并回填 `source`。

## 固定数据

- `tests/fixtures/sample-a.pdf`（8 页）、`tests/fixtures/sample-b.pdf`（4 页）由 `scripts/make-fixtures.mjs`（pdf-lib）生成：带真实文字层、含标题/段落/表格/矢量图形页，创建日期固定。`npm run fixtures` 可再生成。
- `tests/fixtures/docling/default-page.json`、`tests/fixtures/docling/page-3.json` 为固定 Docling 结果（DoclingDocument JSON）：标题/小节、段落（含缺位置样例）、无序/有序列表、4×3 表格（列头+数据）、内嵌 PNG 图片资源、furniture 页眉页脚（应被跳过）。
- `tests/fixtures/docling/linkage-page.json`（双向联动样例页：全部块带位置，含 `BOTTOMLEFT` 坐标系样例）、`tests/fixtures/docling/broken-positions-page.json`（零尺寸无效 bbox 与缺位置样例）供联动用例使用。
- `tests/fixtures/dict/ecdict-fixture.csv`（固定 ECDICT 样例 CSV，ECDICT 真实格式：13 列、引号包裹含逗号字段、字面 `\n` 分行、含空格/连字符/撇号/大写词条与重复行）由 `scripts/build-dictionary.mjs` 在词典用例中构建为临时词典目录，**不依赖真实数据文件**；真实数据准备见 [configuration.md「词典数据准备」](configuration.md#词典数据准备ecdict离线查词)。

## 个人词典（Issue #85）

`vocabulary-browser.spec.js` 覆盖阅读浮层的推荐、改选、重复收录与降级；`vocabulary-page.spec.js` 覆盖书库和阅读入口、搜索、详情、候选绑定、删除及文档生命周期；`vocabulary-api.spec.js` 补充来源引用校验、操作重试、持久化和定位契约。模拟模型测试验证交互与接口，真实模型发现与选义质量需另行实测。
