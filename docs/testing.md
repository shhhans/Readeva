# 测试

## 测试边界

按父规格 Testing Decisions：**浏览器完整操作流程为主要测试边界**；日常自动化使用固定数据，不依赖外部服务；外部能力（Docling）通过固定结果和真实接入两层验证。

端到端测试使用 Playwright（Chromium 无头模式，Windows 本机可运行），测试自行以**生产同一入口**（`server/index.js`，临时数据目录）启动独立服务进程，并在用例中真实重启服务。日常自动化的 Docling 依赖由 `tests/helpers/mock-docling.js` 提供：实现 docling-serve 兼容线协议（异步提交/状态轮询/结果获取）的 HTTP mock，返回固定 DoclingDocument JSON（`tests/fixtures/docling/`），验证对外行为及保存成果，不依赖真实外部服务。

## 用例与验收标准映射

### 书库与原页阅读（Issue #2）

文件：`tests/e2e/library.spec.js`（串行执行，状态按顺序流转）。

| # | 验收标准 | 用例与关键断言 |
| --- | --- | --- |
| 1 | Windows 启动浏览器应用与独立服务，可重复启动并有说明 | 测试每次运行以 `node server/index.js` 启动服务并等待 `listening on` 输出；启动/配置说明见 README；`npm test` 即可重复验证 |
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
| 5 | 浏览器流程验证选词、离线命中及无词条情况；依赖和数据下载由 Hans 执行，提供命令 | 选词（双击）、命中、未收录、词典未准备（明确提示按 README 准备数据）均为真实浏览器操作；数据准备命令在 README「词典数据准备」与构建脚本用例中固化；「点查词后工具条消失、关闭按钮收起卡片、Escape 隐藏工具条」覆盖工具条显隐 |

补充用例：「构建脚本」（固定 CSV → 键去重/字节序排序/许可声明落盘/索引与词条文件一一对应；缺文件报错）；「词典数据未准备」服务级 503（显式空目录，不依赖真实数据是否已构建）；「离线查询」用独立服务+关闭 mock 证明不依赖解析服务。

### 选文与内容块翻译（Issue #8）

文件：`tests/e2e/translation-api.spec.js`（服务级）+ `tests/e2e/translation-browser.spec.js`（浏览器级）。按父规格，日常自动化使用**固定 mock MiniMax 翻译响应**（`tests/helpers/mock-minimax.js` 实现 MiniMax 中国站 OpenAI 兼容线协议 `POST /v1/chat/completions` 的 HTTP mock，返回确定性固定译文，可运行时注入失败/延迟并检查调用记录；服务以 `READEVA_MINIMAX_BASE_URL` 指向 mock，密钥用测试值），**不依赖真实外部服务/密钥**；真实接入验证见下节。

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

## 真实 Docling 与 MiniMax 接入验证

非自动化层，验收时以真实服务执行。**Docling**（脚本已入库：需设置环境变量 `READEVA_VERIFY_PYTHON` 与 `READEVA_VERIFY_PDF`，仓库根目录运行 `node scripts/verify-real-docling.mjs`，结果记录见 PR 描述）。**MiniMax（Issue #8）**：`node scripts/verify-real-minimax.mjs`（需环境变量 `MINIMAX_API_KEY`——中国站密钥，以及 `READEVA_VERIFY_PYTHON`、`READEVA_VERIFY_PDF`；脚本以默认中国站地址 `https://api.minimax.cn/v1`、固定模型 MiniMax-M3.1-Flash 真实调用，导入指定 PDF 解析代表页，真实翻译块+选文、验证复用与重启恢复、浏览器真实链路截图留档 `.tmp/real-minimax-panel.png`；退出时 `await taskkill /PID <pid> /T /F` 杀整棵进程树、探测 5001/8899 健康端口已不可达并清理临时目录，无残留进程）。脚本不打印、不落盘密钥。结果记录见 PR 描述。脚本退出清理自证（Windows）：启动时由必填环境变量 `READEVA_VERIFY_PYTHON` 指定 docling 环境 python 可执行文件（无本机硬编码回退路径），成功与异常退出路径均通过 `scripts/lib/proc.mjs` 执行 `await taskkill /PID <pid> /T /F` 杀整棵进程树、等待子进程 exit（8s 超时）、探测 5001/8899 健康端口已不可达并在 `finally` 中删除 `os.tmpdir()/readeva-real-*` 临时目录，防止 uvicorn 孙进程（~2GB）与临时文件残留；端口仍可达时打警告（可能是外部遗留进程）：

1. 启动解析服务：`conda run -n readeva python -m uvicorn docling_service.main:app --host 127.0.0.1 --port 5001`（conda 环境 `readeva`，docling 2.153.0）。
2. 启动 Readeva 服务：`npm start -- --docling-url http://127.0.0.1:5001`。
3. 导入 Hans 指定 PDF「Inflight Service Manual - Chapter 3 Business Service.pdf」（215 页），解析代表页：状态流转成功；标题/段落/列表/表格/图片资源按阅读顺序返回（第 15 页含全部五类内容块）；全部块带可用位置。
4. 重启 Readeva 服务：已完成页状态/parseId/完成时间不变，解析服务零新增转换请求（不重新解析）。
5. 浏览器打开阅读视图：右侧面板展示真实解析内容（截图留档 `.tmp/real-docling-panel.png`）。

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

## 固定数据

- `tests/fixtures/sample-a.pdf`（8 页）、`tests/fixtures/sample-b.pdf`（4 页）由 `scripts/make-fixtures.mjs`（pdf-lib）生成：带真实文字层、含标题/段落/表格/矢量图形页，创建日期固定。`npm run fixtures` 可再生成。
- `tests/fixtures/docling/default-page.json`、`tests/fixtures/docling/page-3.json` 为固定 Docling 结果（DoclingDocument JSON）：标题/小节、段落（含缺位置样例）、无序/有序列表、4×3 表格（列头+数据）、内嵌 PNG 图片资源、furniture 页眉页脚（应被跳过）。
- `tests/fixtures/docling/linkage-page.json`（双向联动样例页：全部块带位置，含 `BOTTOMLEFT` 坐标系样例）、`tests/fixtures/docling/broken-positions-page.json`（零尺寸无效 bbox 与缺位置样例）供联动用例使用。
- `tests/fixtures/dict/ecdict-fixture.csv`（固定 ECDICT 样例 CSV，ECDICT 真实格式：13 列、引号包裹含逗号字段、字面 `\n` 分行、含空格/连字符/撇号/大写词条与重复行）由 `scripts/build-dictionary.mjs` 在词典用例中构建为临时词典目录，**不依赖真实数据文件**；真实数据准备见 README「词典数据准备」。
