# 架构

## 进程模型

```
┌────────────────────┐    HTTP (同源默认)     ┌──────────────────────────┐    HTTP (地址可配置)    ┌────────────────────────┐
│  浏览器应用 (web/)  │ ─ 静态页面 + /api/* ─▶ │  Readeva 服务 (server/)   │ ─ 单页字节流 / 结果 ──▶ │ Docling 解析服务        │
│  原生 ES Modules   │ ◀── JSON / PDF 字节流 │  Node.js + Express        │ ◀── DoclingDocument ── │ (docling_service/,      │
│  + PDF.js 渲染     │                       │  书库 / 解析编排 / 数据    │                       │  Python+FastAPI)        │
└────────────────────┘                       └──────────────────────────┘                        └────────────────────────┘
```

- 客户端是浏览器应用，由 Readeva 服务静态托管（默认同源）；关闭浏览器不影响两个服务进程。
- Readeva 服务是独立进程，监听地址/端口可配置（CLI 参数或环境变量，见 [configuration.md](configuration.md)）。
- **Docling 解析服务**（Issue #3）是另一个独立进程（本机用 conda 环境 `readeva` 运行）：无状态，接收单页 PDF 字节流、返回结构化内容；地址在 Readeva 服务端配置（`--docling-url` / `READEVA_DOCLING_URL`），**客户端不接触解析服务地址与密钥**。
- 客户端可在「服务设置」中指向其他 Readeva 服务地址（localStorage）；所有契约不依赖客户端与服务共享文件路径——导入上传字节流，阅读按 HTTP URL 取回 PDF 副本，**页解析由 Readeva 服务抽取单页后以字节流发送**。
- 解析服务实现 docling-serve 兼容线协议（异步提交/状态轮询/结果获取），可被远端 docling-serve 或解析项目的正式服务替换；解析内容质量修复由解析项目承担，本项目只消费结果。

## 数据模型

文档身份以**文件内容 SHA-256 摘要**确定（`server/library.js`）：

- 导入时计算摘要；`library/<sha256>.pdf` 为内容寻址副本，同一内容永不重复入库（导入幂等）。
- 文档名只是元数据：改名再导入仍返回同一文档（`created: false`）。
- 阅读位置按文档保存在 `progress/<sha256>.json`，变化后立即原子写入；服务端为真源，客户端打开文档时从服务取回恢复。
- **页解析（Issue #3）按「文档身份 + 页码」保存在 `parses/<sha256>/page-N.json`**：记录解析身份（`parseId`，对内容块做 SHA-256，内容不变则身份不变）、按阅读顺序的内容块（结构、文字、资源、可用位置）及元信息/失败原因；服务重启后直接取回，不重新解析。
- **译文（Issue #8）按「文档身份 + 页解析身份」保存在 `translations/<sha256>/<parseId>.json`**：每条译文绑定来源（块 id 或归一化选文 sha256）与目标语言；翻译完成自动持久保存（事务式：成功才写入），服务重启后直接取回；页解析被替换（新 parseId）后旧译文不再出现在查询结果里，**旧 parseId 的译文文件由重新解析的替换流程真删（Issue #9）**。
- **保存产物（Issue #56，Issue #57 起复用于选文译文）按「文档身份 + 页解析身份」保存在 `word-notes/<sha256>/<parseId>.json`**：每条产物是用户显式保存的查询结果（原文内容 + 结果内容 + 来源范围 + 插入锚点 + 展示标注；Issue #57 选文译文的锚点为正文顺序最后被选单元，来源范围为容器级标识的跨容器字符区间集合），内容身份 = SHA-256(JSON 序列化 [原文, 结果])，不含位置/锚点/时间/查询类型；同一保存集合内相同身份只有一块，重复保存返回原块与原插入位置；服务重启后直接取回；页解析被替换后旧绑定文件由替换流程真删（与译文同一替换语义），文档删除随成果目录移除；来源种类（词典/LLM/选文译文）与引擎仅为展示标注，不参与身份。

JSON 持久化使用「临时文件 + rename」原子写；Windows 上 rename 可能因文件句柄冲突抛 EPERM/EBUSY，实现中带有限重试（`server/fs-utils.js`）。

## 内容块模型（页解析）

解析服务返回 DoclingDocument JSON（docling-core 序列化格式），服务端适配层（`server/docling.js`）按 body 子节点顺序规范化为内容块：

| 块类型 | 来源 | 字段 |
| --- | --- | --- |
| `heading` | `title` / `section_header` | `text`、`level` (1/2) |
| `paragraph` | `paragraph`、`text`、`caption`、`footnote` 等 | `text` |
| `list` | `list_item`（相邻合并，含 list 组） | `items[]`、`ordered` |
| `table` | `table`（grid 解引用 table_cells） | `rows[][]`、`columnHeader` |
| `image` | `picture`（内嵌 data URI 或 http(s) URI） | `image.uri`、`image.mimeType` |

- 每块携带 `id`（块内唯一）与阅读顺序 `order`；页眉页脚（furniture 层与 page_header/page_footer/page_number）不进入阅读顺序。
- 位置取自 `prov[0].bbox`（记录 l/t/r/b/coordOrigin，页码归一为用户阅读页）；**缺少位置不阻断展示**，仅 `bbox: null`。
- 坐标为 PDF 点距（页面尺寸坐标系，`coordOrigin` 记录原点方向：Docling 默认 `BOTTOMLEFT`，PDF 原生；也兼容 `TOPLEFT`）；客户端换算时按原点显式翻转（见「双向联动」）。
- 图片资源仅接受 data URI 或 http(s) URI；服务端本地路径等不可达资源以占位展示，内容块仍然保留。
- 解析身份 `parseId = sha256(blocks)`：同一内容重新解析身份不变（为后续译文绑定提供稳定关联）。

## 布局数据：Heron 原始区域与行级文字单元（Issue #35）

解析服务（`docling_service/main.py`）在 DoclingDocument 之外额外输出布局扩展（线格式键 `json_content.readeva_layout`），服务端适配层规范化为页记录的 `layout` 字段（随解析自动持久，随成果包/重启恢复）：

- **`regions[]`（原始区域）**：Heron 版面模型的**原始预测**（bbox/类别/置信度）。docling 流水线中 layout 后处理（置信度过滤、标签重映射、格子归属、按 cell 收紧 bbox）会用处理结果整体替换 `page.predictions.layout`，原始预测随即丢失——解析服务以组合包装在 layout 后处理模型入口先快照原始 clusters 再委托原模型，**后处理不得覆盖原始框**；原始框与最终条目 prov 框（后处理收紧后）是两套数据，分别表示。
- **`textUnits[]`（文字单元）**：提取阶段行级文字（各自 bbox 与区域归属 `regionId`）。正文区域来自 docling 版面后处理的格子归属结果（cell 的主归属取「bbox 面积最小的声明 cluster」）；**表格区域的行级单元来自表格结构模型的 `table_cells`**（逐格展示、带自身 bbox，表格 cluster 的版面格子不重复出现）。未归属文字（含版面后处理创建的孤儿单元）`regionId: null`，排在全部有归属内容之后。
- **区域与文字顺序**：区域沿用 Docling 阅读顺序（条目 → cluster 归属映射的首现顺序），未引用的原始预测垫后；区域内文字按提取顺序。furniture（page_header/page_footer/page_number）单独分层。
- **向后兼容**：`layout` 是增量字段，`parseId` 仍只由 blocks 决定（译文绑定/成果包兼容）；旧解析记录与未产出布局扩展的解析服务（远端 docling-serve）返回 `layout: null`，客户端回退旧版块列表并提示可重新解析。
- **图片区域裁剪资源（Issue #36）**：有效位置的图片区域一律携带**原页裁剪图**——优先区域映射图片块内嵌的 data URI（解析服务 `generate_picture_images` 自原页渲染按图片位置裁剪，`images_scale=2.0`）；Docling 未提供内嵌裁剪的图片区域（矢量图等）由服务端在解析落盘前按区域**原始框**从单页 PDF 渲染生成（`server/page-crops.js`：pdfjs-dist + @napi-rs/canvas，均为既有依赖树内模块，scale 2.0），写入 `layout.regions[].crop`。裁剪随页记录与成果包持久；**裁剪不参与 parseId**（仍只由 blocks 决定，相同内容重解析的译文保留语义不受影响）；仅位置无效（缺 bbox/退化/出页）或渲染失败（依赖缺失/损坏 PDF，60s 超时保护）才占位降级。阅读器图片区域展示裁剪图，下方提供可展开的图中文字（区域内行级单元，默认折叠，复用内容层展开机制：原页覆盖框点击先展开再定位），展开后支持查词与双向定位。
- **阅读器（`web/parse-panel.js` / `web/page-linkage.js`）**：右栏重构为区域树——区域节点显示简洁类别（置信度/原始框在详情，不拼接全文），所属行级文字单元缩进一级；区域头提供整个区域的翻译入口（区域内有行级文字即提供，含图片区域图注）；furniture 默认折叠，展开后可查看与定位；未映射到任何区域的块照常展示（缺位置内容不丢）。原页覆盖层为**双层**：区域层（原始框，蓝）+ 文字层（行级单元框，琥珀，更上层）——重叠处点击命中文字，区域框未被覆盖的部分（含边框带）与右侧区域节点仍可定位区域整体；悬浮仅双向高亮，点击才滚动另一侧；缩放/翻页后按当前渲染缩放重算（BOTTOMLEFT 按页面点高度翻转）。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 `{ ok, service, version }` |
| POST | `/api/documents/import` | 原始字节流上传（`x-filename` 头携带文件名）；校验为可解析 PDF；成功返回 `{ document, created }`，201 新建 / 200 已存在（相同内容） |
| GET | `/api/documents` | 列出全部文档（按最近阅读排序） |
| GET | `/api/documents/:id` | 单个文档元数据 |
| GET | `/api/documents/:id/file` | PDF 副本字节流（不可变缓存头） |
| GET | `/api/documents/:id/progress` | 阅读位置 `{ page, zoom, updatedAt }`（无记录时默认第 1 页、100%） |
| PUT | `/api/documents/:id/progress` | 保存阅读位置；页码按 PDF 页数钳制，缩放钳制到 [0.25, 5] |
| GET | `/api/parse/service` | 解析服务可用性 `{ configured, engine }`（不含地址/密钥） |
| POST | `/api/documents/:id/pages/:page/parse` | **页解析请求**（幂等，兼作失败页显式重试）：未开始 → 202 后台解析；并发占满 → 202 `{status:"queued"}` 排队且置于队首；进行中 → 200；已完成 → 200 `{ reused: true }` 复用不重新解析；未配置解析服务 → 503 |
| POST | `/api/documents/:id/pages/:page/reparse` | **重新解析请求**（Issue #9，强制重解析含已完成页）：已完成页 → 202 替换语义入队（成功后整体替换该页解析并清除旧绑定译文；失败保留原解析与译文，状态端点 `reparseFailed` 反馈）；未开始/失败页 → 等同显式解析请求 202；进行中 → 200 不重复启动；响应带 `reparse` 标记（替换语义是否生效）；并发占满时置顶排队（沿用 #5 调度）；未配置解析服务 → 503 |
| GET | `/api/documents/:id/pages/:page/parse` | **任务状态**：`idle`（未开始）/ `queued`（已接受、队列中）/ `running`（已开始）/ `succeeded`（含 `parseId`）/ `failed`（含 `error`）；排队/进行中带 `reparse: true` 表示重新解析任务（Issue #9）；重新解析失败 → `failed` + `reparseFailed: true` + 保留的原 `parseId`（内存反馈，不落盘失败记录） |
| GET | `/api/documents/:id/pages/:page/parse/result` | **结果获取**：按页返回 `{ parse: { parseId, blocks, layout, meta } }`（`layout` 为 Issue #35 布局数据——原始区域/行级单元/归属；旧记录为 `null`）；仅成功后可得，否则 404 |
| PUT | `/api/documents/:id/reading-position` | **阅读页优先级更新**（Issue #5）：`{ page }` → 服务端按「当前页及后续页优先，其余降级」重排未开始任务（显式请求置顶的页不降级），返回调度后的整本进度快照；未配置解析服务时 `{ scheduled: false }` |
| GET | `/api/documents/:id/parse/progress` | **整本解析进度**（Issue #5）：逐页状态（idle/queued/running/succeeded/failed + `queuePosition` + 失败原因）+ 计数（succeeded/failed/running/queued/idle、total）+ **批量操作进度 `batch`**（Issue #36：retry-failed / reparse-all 的 `{kind,total,completed,failed,done}`，无批量时 null）；基于轻量状态索引构建（B1：不逐轮读盘解析内容块），服务重启后进度不丢。**进度轮询同时作为客户端会话心跳**（Issue #6） |
| POST | `/api/documents/:id/parse/retry-failed` | **仅解析失败页**（Issue #36）：严格选择运行失败且**没有任何解析结果**的页（落盘记录 status: failed）置顶重试；保留旧成果的失败页（重解析失败、记录仍 succeeded）不在范围，尚未解析页继续正常调度；可选 body `{ page }`（当前阅读页，失败页按当前页优先排序）；200 `{ documentId, pageCount, retriedPages, batch }`（无失败页时 retriedPages 为空、batch null）；404 未知文档；503 未配置解析服务；400 非法页码 |
| POST | `/api/documents/:id/parse/reparse-all` | **全部重新解析**（Issue #36）：对当前打开的整份 PDF 逐页重新解析——全部页标记替换语义后按「当前页 → 后续页 → 前置页」重建队列（当前页豁免 pacing）；可选 body `{ page }`；202 `{ documentId, pageCount, scheduled, batch }`；成功页整体替换并清除旧绑定译文、失败保留旧成果（沿用 #9 替换链路）；404/503/400 同上 |
| GET | `/api/documents/:id/session` | **客户端会话状态**（Issue #6）：`{ documentId, supported, lastSeen, graceMs, expired }`；**只读观察端点，不刷新 lastSeen**（测试/诊断用）；未配置解析服务时 `{ supported: false }` |
| GET | `/api/dictionary/lookup?word=…` | **选词查词**（Issue #7）：ECDICT 离线英汉词条查询；200 `{ entry }`（词条/音标/中英释义/词性/柯林斯/牛津/考试标签/词频/词形变化）；未收录 404 `{error:"entry not found"}`；词典数据未准备 503；非法参数（缺 word/仅空白/超长）400 |
| POST | `/api/documents/:id/pages/:page/word-lookup` | **整词查词（含 LLM 回退）**（Issue #55，临时查询不落盘）：`{ word, context?, parseId }` → 词典命中 200 `{ source:'dictionary', entry, license, dataSources }`（不调用 LLM）；未收录/词典故障自动回退带所在句子上下文的 LLM 解释 200 `{ source:'llm', explanation, model, dictionaryError }`（dictionaryError 仅词典故障时非空）；LLM 失败 502；未配置 503；400 非法参数（缺 word/仅空白/超长/缺 parseId）；409 parseId 不一致；404 未知文档 |
| POST | `/api/documents/:id/pages/:page/selection-preview` | **选文翻译预览**（Issue #55，临时查询不落盘）：`{ parseId, text, targetLanguage? }` → 200 `{ text, model, targetLanguage, parseId, page }`（默认中文；不写入任何译文存储，与持久译文请求共用上游在途去重）；参数校验与 409/404/503/502 语义与 POST translations 同 |
| POST | `/api/documents/:id/pages/:page/word-notes` | **显式保存查询结果**（Issue #56 单词释义；Issue #57 选文译文复用同一契约）：`{ parseId, sourceText \| word, resultText, kind: 'dictionary'\|'llm'\|'translation', model?, targetLanguage?, anchorUnitId, sourceRanges? }` → 201 `{ saved:true, note }` 新产物落盘 / 200 `{ saved:false, duplicated:true, note }` 命中已有产物（返回原块与原插入位置）；产物身份 = SHA-256(JSON 序列化 [原文, 结果])（不含位置/锚点/时间/查询类型）；400 非法参数（缺原文/结果/kind/parseId、锚点或范围非法、超长 20k）；404 未知文档；409 parseId 与当前页解析不一致 |
| GET | `/api/documents/:id/pages/:page/word-notes` | **取回当前页解析绑定的全部保存产物**（Issue #56）：`{ page, parseId, notes[] }`（保存顺序）；未解析/解析失败时 `{ parseId: null, notes: [] }`；页解析被替换后旧产物不再出现 |
| DELETE | `/api/documents/:id/pages/:page/word-notes/:noteId` | **删除保存产物**（Issue #56，逐块删除）：parseId 取 query 参数（body 兑底，CODING_STANDARDS §7）→ 200 `{ deleted:true, note }`；404 产物不存在；409 parseId 不一致；400 身份/参数非法 |
| GET | `/api/translate/service` | **翻译服务可用性**（Issue #8）：`{ configured, model, defaultTargetLanguage }`（model 固定 `MiniMax-M3.1-Flash`；不含地址/密钥） |
| POST | `/api/documents/:id/pages/:page/translations` | **翻译请求**（Issue #8，选文/内容块 → 译文；Issue #36 增加整个区域）：`{ parseId, source: { kind: 'block', blockId } \| { kind: 'region', regionId } \| { kind: 'selection', text }, targetLanguage? }`；200 `{ reused: true }` 已有译文直接复用；201 `{ reused: false }` 新翻译完成并自动保存；409 parseId 与当前页解析不一致（含解析替换期间的在途响应——不写入新解析）；400 非法参数（缺 parseId/来源、选文超长、块/区域不存在或无文本、无布局数据）；404 未知文档；503 未配置密钥；502 翻译失败（失败不写入任何译文） |
| GET | `/api/documents/:id/pages/:page/translations` | **取回当前页解析绑定的全部译文**（Issue #8）：`{ page, parseId, translations[] }`；译文按 parseId 读取——页解析被替换后旧译文不再出现；未解析/解析失败时 `{ parseId: null, translations: [] }` |
| DELETE | `/api/documents/:id/pages/:page/translations` | **删除译文**（Issue #8，与 POST 同键）：body `{ parseId, source, targetLanguage? }` → 200 `{ deleted: true }` 删除并落盘（同文件串行链，只移除单条条目不改存储结构）；404 未知来源；409 parseId 不一致；400 非法参数；404 未知文档 |
| GET | `/api/documents/:id/bundle` | **成果包导出**（Issue #10）：关联一致快照（已完成页解析 + 按 parseId 绑定译文 + 阅读位置 + PDF 内容身份 + 格式版本，不含 PDF），`Content-Disposition` 附件下载；未知文档 404 |
| POST | `/api/documents/:id/bundle/inspect` | **成果包导入前校验**（Issue #10，零写入）：body = 成果包 JSON（大限额独立解析器，请求体限额 512MB）；校验结构（kind/formatVersion/页记录/译文条目）与内容身份（与目标文档 SHA-256 一致）；200 `{ matched, document, bundle, conflicts: { conflictPages, missingPages } }`；400 结构无效（含未知/更高格式版本）；409 内容身份不符（错误匹配零写入） |
| POST | `/api/documents/:id/bundle/import?mode=…` | **应用导入**（Issue #10）：bundle 以原始字节流上传（大包不重复序列化）；`mode=overwrite` 覆盖已有页面（页解析+绑定译文整体替换，旧 parseId 绑定译文随替换清除）/ `mode=missing` 仅导入缺失页面；写入前重新全部校验（错误匹配零写入）；任一页写入成功后恢复包内阅读位置；200 `{ mode, writtenPages, replacedPages, addedPages, skippedPages, translationsWritten, readingPosition }` |
| DELETE | `/api/documents/:id` | **删除书库文档**（Issue #11，确认由客户端对话框实现，取消零请求）：标记先行的有序删除——① 删除标记（documents.json 条目移除并原子写回，内存 documents 同步）→ ② 成果移除（书库 PDF 副本、解析页记录与状态索引、译文、阅读位置）→ ③ 调度内存态清理（未开始任务移除；运行中任务返回后被写前存在性检查丢弃，不重建被删除成果）。**导入源文件不在书库内，不触碰**。200 `{ deleted: true, id, warnings }`（warnings 通常为空，残留删除失败时逐项记录）；未知/已删除文档 404（与其他文档级端点一致） |

错误返回 `{ error }`；非 PDF 导入返回 400；未知文档返回 404；非法页码返回 400。

解析任务在服务端后台执行（`server/page-tasks.js`）：抽取单页字节流（pdf-lib，固定元数据保证字节确定）→ 提交解析服务 → 轮询状态 → 取结果 → 规范化 → 自动持久保存（成功与失败都落盘）。服务重启丢失的进行中任务回落为「未开始」，已完成页永远从磁盘取回。

## 按阅读位置的解析调度（Issue #5）

`server/page-tasks.js` 的 `ParseTaskManager` 在单页编排之上维护**按文档的未开始任务优先队列**（内存态；已开始/成功/失败状态仍以 parse-store 落盘记录为唯一状态源，不另存一份）：

- **优先级规则**：`PUT /api/documents/:id/reading-position` 上报阅读位置后，未开始任务按「当前页 → 后续页 → 前置页」升序重排；跳页只重排未开始任务，进行中的页不取消、不重复启动。
- **队列成员**：仅收未开始（无落盘记录且未运行）的页；已完成页从队列摘除、复用结果；**失败页不入自动队列、不自动重试**——标记失败、不阻塞队列，仅通过显式解析请求（`POST …/parse`）重试，成功后由 `saveResult` 替换失败记录。用户视角：整本补全会停在「解析 x/y · 失败 n」（面板头部静态文本，**失败只计数**、不列页码），失败页保持可见可重试。
- **派发**：全局并发上限可配置（`--parse-concurrency` / `READEVA_PARSE_CONCURRENCY`，默认 2，与 docling_service 线程池 `max_workers=2` 对齐——同进程共享已加载模型，内存不翻倍、CPU 翻倍；跨文档共享）；任务结束（成功或失败）后继续派发队列下一页——队列按序补全其余未解析页（闲置补全）。跳页插队为 staggered 语义：新页插入队首，任一并发槽释放即开始，不做「保留空槽」，平均跳页等待约为串行的一半。
- **开局填充**：每次扫全会话（文档打开/首次阅读位置上报）立即填满所有并发槽（并发 2 → 两页同时开始，不做 pacing）；pacing 只作用于后续背景派发。会话在队列排空且无运行中任务时结束，下次上报重新授予。
- **动态 pacing（默认）**：连续背景派发之间的间隔 = 最近 3 页转换耗时（派发→succeeded/failed，不含排队）均值 × `--parse-sweep-pacing-factor` / `READEVA_PARSE_SWEEP_PACING_FACTOR`（默认 0.5），钳制 [0, 5000]ms——设备快→间隔小吞吐高，设备慢→间隔大留 CPU 给阅读交互（系数 >0.5 时并发 2 下出现 CPU 空隙）。**代价与边界**：pacing 默认开启，稳态整本补全吞吐低于「不节流」（单页耗时 T 时约 1.5T/页）；**pacing 状态按文档分桶**（每文档独立 `lastSweepDispatchAt` 与等待定时器，配合跨文档轮转：A 的间隔不挡 B 的派发）；**当前页豁免 pacing**（`updateReadingPosition` 记录的当前阅读页不被背景间隔拖住，翻页后新页立即派发——消除了「翻页最多等待一个 pacing 间隔」的旧代价）；**系数 0 = 不节流档**（关闭动态间隔，槽释放即派发；负数/非法值回落默认 0.5）；固定节流覆盖见下一行。耗时样本仍是服务级滚动估计（多文档并行时互相污染，待后续按 docId 分桶）。
- **固定节流覆盖（可选）**：`--parse-sweep-delay-ms` / `READEVA_PARSE_SWEEP_DELAY_MS` 设 >0 时以固定间隔覆盖动态 pacing（同样按文档分桶）。显式请求/置顶页/当前页在两种模式下均不受限（等待期间任务留在队首、不占并发槽）。
- **显式请求插队**：`POST …/pages/:page/parse` 将目标页置于队首并标记置顶（pinned）：随后的阅读位置重排不会把显式请求/重试的页降级；页离开队列（开始执行或复用跳过）即消耗置顶标记。
- **进度查询**：`GET /api/documents/:id/parse/progress` 返回逐页状态（含队列位置与失败原因）与计数（succeeded/total + failed/running/queued/idle）；已完成/失败页以落盘记录的轻量状态索引为准，服务重启后进度不丢。
- **轻量状态索引（B1）**：进度快照、优先级重排与单页状态查询经 `parse-store.getStatus()` 只读状态字段（status/parseId/error/updatedAt），按 mtime+size 命中缓存、写路径主动失效——不逐轮全量读盘解析内容块（实测 215 页 × ~660KB/页 从每轮 ~139MB 读盘 / ~0.3s 同步阻塞降至每轮仅 stat）；内容块仅在 `GET …/parse/result` 时读取。
- **触发边界与自愈**：整本调度仅由阅读位置更新触发（客户端打开文档/翻页时上报）；单独的页解析请求不触发整本调度（Issue #3 行为保持）。客户端退出宽限期处置与重连重新调度见 Issue #6 一节；作为低成本兑底，面板在事件式刷新整体进度快照时发现「无 queued/running 且仍有 idle 页」（如服务重启导致内存队列丢失）会自动重报阅读位置恢复调度（带冷却）。
- **前端呈现（收敛轮）**：右侧面板**不再有独立进度区**（逐页状态芯片已彻底移除）。单页解析状态、失败原因与显式重试**内联在内容列表**（状态徽标 + 失败原因 + 重试按钮）；整本进度只有**面板头部一处静态文本**（如「解析 12/215 · 失败 1」），在事件（派发/完成/失败/重试/翻页）时取一次快照更新，**阅读视图打开期间另以固定 8s 间隔慢刷新**（离开阅读视图即停止定时器；不引入秒级轮询、不重建逐页芯片）；未配置解析服务时界面无任何进度残留（仅一行静态提示）。
- **头部进度刷新与失败页取舍**：慢刷新只取整本快照并更新头部文本，**不触发自愈重排**（自愈仍由事件式刷新驱动，调度语义不变）；每次快照（事件式或慢刷新）后都重新计时 → 相邻两次快照间隔 ≥ 8s（事件刚刷新过不会紧接着重复取数），避免头部文本长期过期。**失败页只计数**：头部不列出失败页码列表（逐页失败详情可查 `GET …/parse/progress` 的 `pages[]`），失败详情在对应页的内容列表内联条目里（状态徽标 + 失败原因 + 显式重试按钮）——取舍理由：头部保持单行静态文本，不引入逐页芯片/可展开列表，避免重建 DOM 与滚动干扰阅读。

## 双向联动（Issue #4，Issue #35 扩展双层）

原页与内容块的对照阅读在纯前端实现（`web/page-linkage.js`），服务端无新增接口：

- **覆盖层**：`#page-stage`（position relative）包住 canvas，`#page-overlay` 覆盖层内按 bbox 叠加定位框。区域树模式下为**两层**：`.page-region-box`（Heron 原始区域框，蓝）与 `.page-text-box`（行级文字单元框，琥珀，z-index 更高——重叠处命中文字优先）；旧版解析成果回退单层 `.page-block-box`。各层内按面积从大到小追加（小框在后 → 同层内小框置于上层）。bbox（PDF 点坐标）→ 渲染坐标的换算系数取「canvas CSS 尺寸 / 页面点尺寸」，与 devicePixelRatio 无关，天然跟随缩放（含「适配宽度」）；`coordOrigin=BOTTOMLEFT` 时按页面点高度翻转后映射到顶部原点。
- **滚动布局契约**：`#viewer` 用 `justify-content: flex-start` + `align-items: flex-start`、`#page-stage` 用 `margin: 0 auto`——画布宽/高于可视区时只向右/向下溢出，起始侧始终可达（居中溢出会使起始侧落在可滚动区之外，scrollLeft/scrollTop 无法为负，主动定位会静默失效）；不拉伸 stage 保证覆盖层贴合 canvas 实际尺寸。
- **主动定位滚动**：直接设 `viewer.scrollTop/scrollLeft`（`#viewer`）与 `content.scrollTop`（右侧面板）居中目标元素，不用 `scrollIntoView`（可能连带滚动外层文档）。
- **组件间零耦合**：数据全部经 DOM 与事件流转——渲染完成后 `PdfViewer` 在 `#viewer` 上派发 `pdf-rendered`（携带 page/zoom/页面点尺寸）；`ParsePanel` 渲染内容后派发 `parse-blocks-changed`，内容块带 `data-bbox`（原始 bbox JSON）。联动层监听两类事件重建覆盖框，翻页/缩放后位置自动重算，选中态跨缩放保留、跨翻页重置。
- **双向交互**：悬浮右侧内容（区域节点/文字单元/旧版块）↔ 悬浮原页对应覆盖框互相高亮（`.hot`）；点击右侧内容 → 原页滚动定位到对应对象，点击覆盖框 → 右侧滚动定位到对应内容（`.active` 选中态独占，选中对象强化高亮）。**悬浮仅高亮、点击才滚动**（Issue #35）。
- **失败语义**：位置不可用（`bbox: null` 或无效坐标，如零尺寸/出页）的内容照常展示、无覆盖框；悬浮静默（无框可亮即无操作）；主动定位失败给 `#locate-toast` 短提示（约 3s 自动消失），均不报错、不打断阅读。

## 客户端会话、宽限期与重连恢复（Issue #6）

客户端是浏览器应用，由 Readeva 服务静态托管；**关闭浏览器不影响服务进程**——服务独立推进队列。本任务为「客户端退出/失联」补齐生命周期语义：

- **会话存续（心跳）**：客户端任何文档活动都刷新该文档的 `lastSeen`——阅读位置上报（`PUT reading-position`）、整本进度轮询（`GET parse/progress`，客户端阅读视图内 8s 慢刷新）、单页状态轮询、解析请求/结果获取、阅读位置保存等；服务端不区分「心跳」与业务请求，活动即活跳。会话按文档跟踪（队列也按文档隔离），切换文档后旧文档进入宽限期倒计时。
- **宽限期**：`--client-grace-ms` / `READEVA_CLIENT_GRACE_MS`，默认 300000ms（5 分钟）。**默认取 5 分钟是为浏览器隐藏标签节流留余量**：浏览器对隐藏标签页的页面内定时器节流（长时间隐藏后约 1 次/分钟），阅读视图内 8s 慢刷新心跳被稀释后，60s 宽限期可能误判到期；5 分钟 ≈ 5 个节流心跳的余量。**必须大于实际客户端心跳间隔**（前台 8s / 隐藏标签节流后 ~1 次/分钟）；非法值/0 回落默认。取舍：未采用「有 running 任务时延长宽限期」的替代方案——任何运行中期间的宽限顺延窗口都会让 pump 在运行页完成后派发下一页，闭浏览器的场景会排空整个队列而非「完成已开始页 + 清除未开始任务」，与验收 2 语义冲突（既有短宽限期用例必须保持绿色）；默认 5 分钟 + 节流心跳（~1/分钟）已覆盖隐藏标签场景，无需延长。
- **到期处置（幂等）**：周期性会话检查（250ms）发现文档超宽限期无活动即处置：**运行中的页不取消、继续跑完并落盘**（运行中页与队列清除无关）；**尚未开始的任务（队列/置顶标记）清除**，不派发；扫全会话与开局填充额度一并结束。处置幂等：重连/多次到期不误伤——已完成页保留、清除的页保持清除、零新增派发。
- **竞态收口**：派发路径（`takeNext`）在会话已超宽限期但周期检查尚未执行时立即处置并跳过该文档，消除「运行中页完成 → pump 派发下一页」与「到期清除」之间的竞态窗口；客户端在宽限期内的任何活动都会刷新 lastSeen 使到期不生效（宽限内回来队列不受影响）。
- **重连**：客户端重新打开文档（`showReader` 重新上报阅读位置）→ 服务端按当前阅读位置重新调度未完成页（复用 #5 的重排规则），已完成页从持久化取回、不重新解析；客户端既有的「无 queued/running 且仍有 idle 页」自愈逻辑同样可在会话恢复后重建队列。
- **执行路径归口项（本任务收口）**：
  - **按页抽取缓存**（`server/docling.js` 的 `PageExtractor`）：整本 PDF 只 `readPdf` + `PDFDocument.load` 一次并按文档缓存，页间复用（原实现每页全量加载整本 PDF）；文档不再有排队/运行中任务（含宽限期到期后运行中页全部完成）时释放缓存回收内存。与「断开后继续跑完已开始页」叠加：运行中的页在客户端退出后仍可完成，因整本只解析一次。
  - **图片 base64 体积评估**：Docling 内嵌图片以 data URI 落在页记录里，单页约近 1MB。评估结论：**保持现有对外契约与落盘格式**（`blocks[].image.uri` 为 data URI，接口与持久化格式不变）——单用户本地书库场景下 215 页 × 1MB ≈ 215MB/本（仅含图片页）可接受，且改造（转文件引用/压缩）会改变 #3 已锁定的接口契约与 B1 规模回归的记录形态，收益与风险不成比例；若未来远程部署成为瓶颈，可另立 Issue 评估「图片资源去重（跨页内容寻址）+ 文件引用」迁移，届时在 PR 中说明格式变更。
  - **跨文档取任务轮转（round-robin）**（`server/page-tasks.js` 的 `takeNext`/`setQueue`）：取走某文档队首后把该文档移到轮转尾部，下一次取任务从下一份文档开始——并发下不单个文档排空；新队列（新打开/重连的文档）插入轮转队首，优先获得派发轮次，已有队列的文档保持位置（翻页上报不反复插队饿死其他文档）。
  - **状态缓存随文档清理**：`ParseStore.pruneStatusCache` 在会话周期检查时剔除已不在书库中的文档缓存条目（statusCache/indexCache/lastSeen），与文档删除能力联动（删除未实现时保证缓存不无界增长）。
  - **冷启动状态索引（index.json）**：每文档 `parses/<sha>/index.json` 保存状态字段（status/parseId/error/updatedAt）+ 页文件 mtime/size 快照，保存路径按文档串行链增量更新（避免并发读-改-写丢条目）；`getStatus` 冷启动（内存缓存空）时先经索引取状态，**消除重启后首轮逐页读全量记录**（原 B1 首轮成本）；索引缺失/损坏（如测试直接落盘页记录）或条目与页文件 stat 不匹配（页文件被外部改动/删除）时回退逐页读盘，**正确性不依赖索引**（索引只是加速器）。

## 选词查词与 ECDICT 离线词典（Issue #7）

右侧解析原文选词 → ECDICT 离线英汉查询，交付「界面 → 服务 → 存储 → 测试」贯通的可演示行为：

- **数据准备（Hans 执行）**：`scripts/build-dictionary.mjs` 从 ECDICT 的 `ecdict.csv`（仓库单文件约 63MB）一次性构建到 `<数据目录>/dict/ecdict`（可用 `--ecdict-dir` / `READEVA_ECDICT_DIR` 覆盖）。产物 3 个文件：`ecdict.words.bin`（按小写键 UTF-8 字节序排序的内存索引，记录 `[keyLen u8][key][offset u32][length u32]`）、`ecdict.entries.jsonl`（每行一个词条 JSON，与索引同序）、`manifest.json`（来源、许可声明、统计，最后写入作完整性标记）。构建整体先写临时目录再原子换入，中断不残留半成品；同键（小写）去重保留首现词条；构建时把 ECDICT 字段内的字面 `\n` 行分隔符转换为真实换行（API 契约统一「以真实换行分行」）；`detail`（例句 JSON）与 `audio`（网络音频 URL）不入离线数据，保证断网可完整展示释义。
- **服务端查询（`server/dictionary.js`）**：首次查询惰性加载索引（~15MB）到内存，查询 = 内存二分查找 + 一次词条文件切片读取，**不访问网络**；解析服务不可用时查词照常工作。词典文件缺失视为「未准备」而非致命错误：返回 503 并给出明确提示，数据构建好后无需重启即可恢复（加载失败会重试）。查询词归一化：NFC、弯引号/破折号折算、连续空白折叠（支持词组词条）、去首尾标点（保留词条实际存在的撇号/连字符，如 `'hood`、`-gate`）、小写；空/超长（>80 字符）返回 400。
- **前端交互（Issue #55 起改为整词选择 + 查询浮层）**：解析原文渲染为「整词 span + 原文文本节点」（`web/parse-panel.js` 的 `renderWordSpans`，词内撇号/连字符保留、外围标点排除；文字单元与旧版块正文同样处理）。**整词选择引擎（`web/word-selection.js`）**：组件零耦合，在 `#parse-content` 上代理按下-拖动-释放——悬浮浅绿由 CSS `:hover` 完成；按下拦截在词 span 上（阻止原生拖选），位移超过手抖阈值（5px）进入拖选预览（起点词到当前悬停词按正文顺序绿色预览，正反向等价），释放提交：单词按单击查词、多词按正文顺序组合为连续选文（同一文本容器内取首词起点..末词终点的原文子串，保留词间标点与分隔；跨容器按正文顺序空格拼接）并派发 `word-selection-query` 事件（携带真实来源单元、文字范围、最后被选单元锚点与释放位置矩形）；提交同时设置原生选区（选文可正常复制）与绿色选中高亮。**查询浮层（`web/selection-query.js`）**：消费选择事件，靠近释放位置开浮层并钳制在可视区域内，长结果浮层内滚动；词典命中渲染词条（沿用原查词卡片的信息结构与归因页脚），未收录/词典故障回退 LLM 解释并标注来源与故障说明；翻译预览展示原文预览/译文/引擎；失败与重试同一浮层；非结果区按下不破坏选区，空白/Esc 关闭并清除选中高亮，内容列表滚动关闭；迟到响应以令牌隔离（关闭/翻页/切文档/解析替换均作废）；会话缓存按「查询类型+原文+句子上下文+解析身份+目标语言+引擎模型」完整匹配，失败不缓存，切文档/重开文档即清空。Issue #7 的选词工具条与面板底部词典卡片由浮层取代；`GET /api/dictionary/lookup` 端点保留。
- **边界**：首版不维护查词历史（服务端不留存、浏览器不写本地存储）；原文/选文翻译的临时预览属 Issue #55（临时查询不落盘）；单词释义的显式保存与产物管理由 Issue #56 交付（见下节），选文译文的显式保存由 Issue #57 复用同一产物契约交付（见下下节）。

## 保存产物：单词释义与选文译文（Issue #56，Issue #57 复用）

显式保存查询结果并建立产物的完整身份、来源关联与持久生命周期（`server/word-notes.js` + `web/word-notes.js`；Issue #56 交付单词释义，Issue #57 选文译文复用同一契约）：

- **仅成功结果可保存**：查询浮层仅对成功的查询结果提供显式保存入口（浮层头部，不增加结果区高度）——单词查词为「保存释义」（词典词条 / LLM 解释），选文译文预览为「保存译文」（Issue #57，携带引擎与目标语言标注）；加载态与失败态不提供——未保存的预览不成为持久结果。保存成功后产物块位于来源**文字单元**（或旧版内容块）下方。
- **内容身份**：`noteIdentity(sourceText, resultText) = SHA-256(JSON.stringify([sourceText, resultText]))`——编码确定且无歧义（JSON 字符串转义单射、数组元素边界不被内容破坏），不包含位置、插入锚点、时间戳与查询类型；解析有效性（parseId 绑定）独立保留。来源种类（`dictionary'|'llm`）与引擎模型仅为展示标注，不参与身份。
- **去重与并存**：同一保存集合（文档 + 页 + parseId 文件）内相同身份只有一块——重复保存 200 `duplicated` 返回原块，客户端定位已有块（滚动 + 强调轮廓）并保持原插入位置；原文或结果不同可并存（含同文不同答案）；不同位置的同原文同结果命中同一产物（位置无关），来源元数据仍恢复该块原有位置。
- **来源关联**：服务端持久化结果及原文范围（`sourceRanges`：各来源容器字符区间，单元为容器级标识）与插入锚点（`anchorUnitId`），随产物纳入**成果包**；范围与锚点是关联信息，不参与身份。
- **持久生命周期**：写入在 `library.withDocLock` 临界区内复核文档存在与 parseId 一致（CODING_STANDARDS §4）；同文件并发保存/删除走串行链合并不丢条目；逐块删除只移除单条（重开不恢复，不影响原文/其他产物/会话缓存）；页解析被替换（新 parseId）后旧绑定文件随替换流程真删（与译文 #9 同语义），文档删除移除 `word-notes/<docId>/`。
- **成果包兼容**：页快照新增 `wordNotes`（可选字段）——#56 之前导出的成果包无此字段，导入视为空集合（旧格式兼容，既有译文与旧成果可用性不变）；存在时逐条校验身份（导入前按原文与结果重算，`id` 必须等于 `noteIdentity(sourceText, resultText)`）、parseId/锚点/范围，身份不一致或错配不接纳（400 且全页零写入）；覆盖导入整体替换该 parseId 产物（先清后写），被替换旧 parseId 绑定产物随替换清除。

### 选文译文保存与原文关联高亮（Issue #57）

选文译文预览的显式保存复用上述产物契约（kind='translation'），另交付来源关联高亮：

- **挂载位置（正文顺序锚点）**：选文译文块紧随正文顺序最后一个被选**文字单元**（或旧版**内容块**）——单单元紧随该单元，跨单元/跨区域整体译文插在最后被选单元之后、不落内容列表末尾（反向拖选按正文顺序确定锚点，与查询组合同规则）。
- **来源范围**：`sourceRanges` 为跨容器字符区间集合（拖选按真实来源容器分组还原，保留词间标点与分隔），与锚点随产物持久并纳入**成果包**；原文内容（`sourceText`）为按正文顺序组合、空白归一后的选文文本。范围单元为容器级标识（PR65 Fix1）：文字单元与单容器旧版块用单元/块 id；旧版或未映射多容器块（列表 li / 表格 th·td）用「块 id.容器序号」（如 `b2.1`，服务端 id 形态校验 `WORD_NOTE_ID_PART_PATTERN` 已允许点号，服务端零改动）——保证范围偏移与具体容器自洽；悬停解析按容器命中，旧产物块级范围回退块内首个容器。历史边界：容器级标识自本修复起生效，此前保存的旧产物仅有块级范围、未记录容器归属，无法恢复原容器（不回填、不猜测），悬停按首容器回退。
- **悬停来源关联高亮**：悬停产物块时仅对其 `sourceRanges` 覆盖的词 span（与区间相交者）呈现暖砂临时关联底色（`--sand-hover` #F7F0DF，即来源关联色）；移出块即结束临时关联，且不清除当前有效选区（`.q-selected` 与原生选区保持不变）。删除成功与解析替换批量移除（parseId 变化分支）时显式清理来源临时高亮（节点移除不派发 mouseleave，PR65 Fix1）；删除失败保留卡片与关联。跨种类同内容（同原文同结果）命中同一产物，身份与查询类型无关。
- **保存/删除失败可识别可重试**：保存失败就地提示且按钮恢复可用（重试成功才落盘，失败零写入）；删除失败卡片保留、按钮恢复可重试；未成功操作不呈现为已保存/已删除。逐块删除不影响原文、其他产物与会话查询缓存；解析替换（同 parseId 保留）后重试语义与 #56 相同。
- **查询纯度**：拖选组合的查询文本由词 span 收集（不混入产物块与控件文字）；跨容器原生复制沿用 #55 既有语义（Chromium 单 Range 选区限制）。

## 选文与内容块翻译（Issue #8）

右侧主动翻译（默认目标语言中文），交付「界面 → 服务 → 存储 → 测试」贯通的可演示行为：

- **入口**：右侧解析原文选中文本 → 工具条「翻译」（`#7` 工具条预留的扩展位）；或内容块右上角「翻译」按钮整块翻译（标题/段落/列表/表格；图片等无文本块不提供）；或区域头「翻译」按钮翻译**整个区域**（Issue #36：区域内有行级文字即提供，含图片区域图注）。翻译由用户主动触发，不做自动翻译。
- **服务端适配层（`server/minimax.js`）**：调用 **MiniMax 中国站（国内站）OpenAI 兼容接口** `https://api.minimax.cn/v1/chat/completions`，模型固定 `MiniMax-M3.1-Flash`（国内站文档模型名），`Authorization: Bearer <MINIMAX_API_KEY>`。**密钥只从服务端环境变量 `MINIMAX_API_KEY` 读取**，客户端不接触密钥与上游地址，接口响应/日志/错误信息都不携带密钥。国际站（api.minimax.io）不使用——密钥与模型订阅按站区分，默认值必须是中国站；`READEVA_MINIMAX_BASE_URL` 可覆盖（自动化测试指向 mock）。块源文本由服务端从解析记录自行提取（客户端只传块 id；列表按项合并、表格按行列拼接），保证译文与解析内容一致；区域源文本（Issue #36）同样由服务端从解析记录的布局数据提取——区域内全部行级单元按顺序以换行连接（**区域原文保留原始行边界**，与阅读器展示同源），旧版解析成果（无布局数据）不提供区域翻译；选文归一化（NFC + 空白折叠 + 去首尾）后以 sha256 为来源键。M 系列模型的非流式响应可能内嵌 `<think>…</think>` 思考段，适配层剥后取正文。
- **译文存储（`server/translations.js`）**：按「**文档身份 + 页解析身份（parseId）+ 来源（块 id / 区域 id / 归一化选文 sha256）+ 目标语言**」键控，落盘 `translations/<docId>/<parseId>.json`（一个 parseId 一个文件，译文与解析身份天然绑定；同键覆盖更新、跨语言共存）。已有对应译文直接复用（200 `{reused:true}`，不重复调用翻译服务）；同一译文（同键）的在途请求去重（双击/并发只翻译一次）。
- **事务式保存与防污染**：翻译成功才写入（失败不产生任何落盘记录，502 明确反馈）；请求时与落盘前**双重校验 parseId 与当前页解析一致**——解析替换期间返回的旧翻译响应一律 409 丢弃，不写入新解析（配合 #9 的按页替换语义：新解析保存时旧译文不再出现在查询结果里，GET 只按当前 parseId 读取）。
- **前端（`web/translator.js`）**：译文渲染在对应内容旁（块译文紧跟该块；区域译文紧跟区域节点——即该区域全部原文之后，Issue #36；选文译文在包含选文的块后，找不到时列表末尾），**同锚点多条译文按来源顺序排列（块译文在前）**；每条卡片展示**对应原文预览**（选文用服务端落盘的归一化源文本、块译文从解析内容取块文本、区域译文取区域全部行级单元文本，前 60 字符 + …，完整文本 title 悬浮），头部标注来源（内容块/区域/选文）、目标语言、引擎模型与复用状态（「已有译文」chip + `data-reused`），可折叠；请求中（翻译中…）与失败状态可见，失败可就地重试；打开/翻页/重开时经 GET 取回当前页绑定译文就地恢复（恢复即标注复用）。组件零耦合：仅监听 `ParsePanel` 的 `BLOCKS_CHANGED_EVENT`（detail 携带 docId/page/parseId）与内容列表点击。
- **删除译文**：已保存（done）译文卡片提供「删除」按钮（主动触发，无确认）→ DELETE 接口（与 POST 同键）→ 成功后就地移除、重开不再恢复；失败就地提示（不刷新整页，可重试）；删除与保存共用同文件串行链，落盘一致（只移除单条条目，不改存储结构/文件粒度）。
- **边界**：翻译请求/取回同时作为客户端会话心跳（同 #6 语义）；未配置密钥时 503 + 界面明确提示「设置 MINIMAX_API_KEY 后重启服务」，阅读与查词不受影响；超长选文（>20000 字符）400。

## 重新解析与安全替换（Issue #9）

解析完成页可在右侧面板发起重新解析（`POST /api/documents/:id/pages/:page/reparse`，入口在内容列表内联状态条目「重新解析」按钮），交付「用户请求 → 服务替换 → 存储一致 → 界面同步」贯通的可演示行为。首版每页仅保留当前解析结果（替换即覆盖，无历史版本）：

- **调度沿用 #5**：`startReparse` 复用显式解析请求的置顶入队路径（`enqueuePinned`）——同一页不并发两个解析任务（复用 `start()` 幂等语义，不绕过 running 检查）；并发占满时置顶排队（`reparse: true` + `queuePosition`）；阅读位置重排不清除重新解析任务（`reparseSet` 标记保护）；客户端退出宽限期清除尚未开始的重解析任务（运行中的不取消，与「完成已开始页」同语义）。未开始/失败页的 reparse 无旧解析可替换，等同显式解析请求。
- **成功替换（两步写入，顺序固定）**：① 先原子写新页记录（`saveResult` 整体替换 `parses/<docId>/page-N.json`，新 parseId）；② 再清除旧 parseId 绑定的译文文件 `translations/<docId>/<旧parseId>.json`——`TranslationStore.clear` 进入该文件的串行写链后真删，替换前已入链的旧译文保存先执行、随后整体清除（「替换即清除」不被并发写打破）；删除失败仅记日志（读取按当前 parseId 过滤，残留不影响正确性）。**解析身份不变**（相同内容重解析，parseId 由内容块 sha256 决定）时译文仍然有效，不清除——译文与 parseId 绑定的复用语义保持。
- **失败保留**：重解析失败不触碰持久化记录（不调 `saveFailure`——那是首次解析失败路径，会把 succeeded 记录改写为 failed，违反「失败保留原成果」）；失败原因记入内存 `reparseFailures`，状态端点反馈 `failed` + `reparseFailed: true` + 保留的原 `parseId`（重启即消失，下一轮重解析请求重置）。结果/译文接口与落盘文件全部不变，可就地重试（重试成功后走替换链路）。
- **迟到响应防护（与 #8 防污染叠加）**：翻译请求时 + 落盘前双重校验 parseId 与当前页解析一致——重新解析替换后的旧翻译响应一律 409 丢弃、零写入；串行写链保证「校验时旧身份仍有效」的响应先落盘、随后被替换清除，不会残留孤儿文件。
- **前端同步**（`web/parse-panel.js` / `web/translator.js`）：新解析成功前旧内容持续展示（不闪烁）；重解析期间状态条目「正在重新解析…/重新解析排队中…」（`reparse` 标记）；成功后按新 parseId 重拉内容，Translator 检测同页解析身份变化即作废在途请求、清空旧译文卡片（新解析译文空态，可重新翻译）；失败后状态条目展示原因与「重试重新解析」，旧内容与旧译文卡片保留。

## 批量重新解析（Issue #36）

阅读视图为当前打开的整份 PDF 提供两类批量操作（入口在解析面板头部批量区，未配置解析服务时隐藏）：

- **仅解析失败页**（`POST /parse/retry-failed`）：严格选择因运行失败且**没有任何解析结果**的页（落盘记录 `status: failed`）置顶重试（显式解析语义：置顶 + 免 pacing）。**保留旧成果的失败页不在范围**（重新解析失败 → 记录仍 succeeded，状态端点以 `reparseFailed` 反馈）；**尚未解析页继续正常调度**（重试插队首、既有队列保持不变）。无失败页时返回空选择（界面短提示，零转换提交）。**重试页受队列重排保护**（`retrySet`：排队中/运行中的重试页在阅读位置上报重建队列时不被过滤、不清置顶，派发结算后移除）——批量进行中的翻页/自愈上报不会丢弃未派发的失败页，批次保证完成（进度最终 done，入口恢复可用）。
- **全部重新解析**（`POST /parse/reparse-all`）：全部页标记替换语义（`reparseSet`）后按「当前页 → 后续页 → 前置页」重建队列（与阅读位置重排同一规则，当前页豁免 pacing；非当前页为背景派发，受 pacing 约束）。**前端先经确认对话框**提示「成功替换的页面会清除其绑定旧译文（解析内容未变化时保留译文）；失败保留原解析与译文」，取消零请求。逐页成功后整体替换解析并清除旧绑定译文（沿用 #9 替换链路），失败保留旧成果（旧格式成果可通过重解析获得新展示）。
- **批量进度**：批量状态按文档记录（`batches` 内存表：kind/total/completed/failed/pages），页任务结算时计入完成/失败计数；随 `GET /parse/progress` 的 `batch` 字段暴露（进度接口复用既有事件式刷新 + 8s 慢刷新节奏，不新增秒级轮询）。面板批量状态行展示「完成 x/y · 失败 n」，批量进行中按钮禁用、完成后保留最终计数；下一个批量操作或文档删除/会话到期时清除。当前页属于批量时拉起一次状态轮询，完成后就地刷新新内容。

## 成果包导出、导入与冲突处理（Issue #10）

成果包 = 关联一致的成果快照（`server/bundle.js`）：已完成页的页解析（含内容块与资源——含 Issue #36 图片区域裁剪资源与布局数据）、按「页记录 parseId」绑定的译文（含区域译文）与保存产物（Issue #56 `wordNotes`，按 parseId 读取、不扫目录）、阅读位置、PDF 内容身份（sha256）与格式版本（`formatVersion: 1`）；不包含 PDF。文档名只是元数据，身份沿用内容身份。

- **导出快照一致性**：单页快照三步——① 读页记录确定 parseId → ② 按该 parseId 读绑定译文文件（**不扫 translations/ 目录**：#9 讨论过的残留文件不进包）→ ③ 复核页记录 parseId 未被并发替换；被替换则重取（有限次），仍不稳定以最后一次「页记录 + 按其 parseId 读取的译文」为准并标注 `stale`。后台解析/翻译写入期间导出不产生错配成果（页记录与译文彼此关联一致）。
- **导入校验先行**：结构校验（kind、formatVersion——未知/更高版本拒绝、页记录 parseId 与 parse.parseId 一致、译文条目 id 与来源/语言一致、区域译文 regionId 与 sourceKey 一致（Issue #36）、无重复页/重复译文）→ 内容身份校验（目标文档存在且 sha256 与包内一致，不符 409）→ 冲突盘点（已有 vs 缺失页，包内页码超出文档页数 400）。全部校验在任何写入之前完成——错误匹配零写入。
- **parseId 以包内携带值为准**：导入不按 blocks 重算 sha256（JSON 序列化差异会造成身份漂移，导致译文绑定错位）；页记录以包内 parseId/blocks/meta 原样落盘（`ParseStore.importResult`，与 `saveResult` 相同的原子写 + 状态索引更新路径）。
- **三选择写入语义**：覆盖 = 页解析 + 绑定译文整体替换（该 parseId 译文文件先清空再写入包内译文；被替换的本地旧 parseId 绑定译文随替换清除，与 #9 替换语义一致：先写新记录后清旧译文、清除失败仅记日志）；仅补缺 = 只写本地尚无解析成果的页（不触碰已有页的解析与译文）；取消 = 零写入（校验端点本身零写入，取消即不发起应用请求）。写入复用既有原子写与译文串行链，与运行时解析/翻译保存并发安全（串行链内合并，不丢条目）。
- **恢复口径**：资源随内容块（图片 data URI）恢复；任一页写入成功即恢复包内阅读位置（`library.setProgress`，快照恢复语义覆盖本地当前值）；取消或零写入（仅补缺且无缺失）时不动本地位置。
- **前端**（`web/index.html` / `web/app.js`，方案 2：书库视图文档级入口）：书库行操作「导出成果包」（fetch → Blob 附件下载，`#bundle-status` 状态行汇总）与「导入成果包」（行按钮 → 原生文件选择 → inspect → 对话框展示冲突页数与三按钮 → 应用后刷新书库，「上次阅读」列同步；重开会话从服务端取回恢复的位置）；阅读视图工具条保持纯阅读控制（翻页/页码/缩放），不提供导出/导入入口。

## 删除书库文档（Issue #11）

书库文档行「删除」按钮经确认对话框发起（取消零请求、零写入）；服务端 `DELETE /api/documents/:id` 执行**标记先行的有序删除**：

- **删除范围**：文档元数据（documents.json 条目）、书库 PDF 副本（`library/<sha256>.pdf`）、解析成果（`parses/<docId>/` 页记录与状态索引）、译文（`translations/<docId>/` 各 parseId 文件）、保存产物（`word-notes/<docId>/` 各 parseId 文件，Issue #56）、阅读位置（`progress/<sha256>.json`）。**导入源文件不在书库内（导入时复制到书库），删除不触碰任何导入源路径**——语义为「删除书库副本」。
- **标记先行**：元数据条目先从内存 documents 移除并原子写回 documents.json（全局串行写链，交错写回不会复活已删除条目），随后再移除成果目录。书库清单以 documents.json 为唯一持久真源：重开书库/重启不恢复已删除记录；所有按 `getDocument` 判定文档存在的既有端点此后自然 404（导入文件/解析/译文/进度/会话/成果包导出与导入）。
- **运行中任务不重建被删除成果（验收 3）**：文档删除的标记步骤与运行中任务的成果写入共用**按文档串行锁**（`library.withDocLock`）——解析结果/失败记录、译文保存、阅读位置写入、成果包导入逐页写入均在临界区内先检查文档存在性再落盘：标记落盘前在途写入先完成（随后随目录移除清掉），标记落盘后的写入被丢弃（不落盘、不建目录）。调度内存态在删除请求的第一个 await 前同步清理（队列/置顶/重解析标记/会话/pacing 状态，并释放整本 PDF 抽取缓存）——未开始任务不再派发，消除与 #6 到期处置同型的「运行中页完成 → pump 派发下一页」竞态窗口。
- **联动语义**：删除后的任务结果不得重新创建已删除文档成果（运行中解析/翻译返回即丢弃）；成果包导出/校验/导入对已删除文档 404；同内容 PDF 重新导入为全新空文档（无残留成果）；词典数据（`data/dict/`）与其他文档目录不受影响。

## 后续扩展边界

- **翻译语言扩展**：首版默认中文，接口已携带 `targetLanguage`（跨语言共存已支持），多语言切换入口属后续任务。
