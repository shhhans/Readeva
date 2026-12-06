# 配置参考

Readeva 服务的完整配置参考。快速上手步骤见 [README「快速开始」](../README.md#快速开始)；数据目录布局见 [data-storage.md](data-storage.md)。

## Readeva 服务配置

服务为独立进程，地址可按以下优先级配置（命令行参数 > 环境变量 > 默认值）：

| 配置 | 命令行 | 环境变量 | 默认值 |
| --- | --- | --- | --- |
| 监听端口 | `--port 9000` | `READEVA_PORT` | `8787` |
| 监听地址 | `--host 0.0.0.0` | `READEVA_HOST` | `127.0.0.1` |
| 数据目录 | `--data-dir D:\readeva-data` | `READEVA_DATA_DIR` | `<项目目录>\data` |
| Docling 解析服务地址 | `--docling-url http://127.0.0.1:5001` | `READEVA_DOCLING_URL` | （未配置时页解析不可用） |
| Docling 轮询间隔 | `--docling-poll-interval-ms 500` | `READEVA_DOCLING_POLL_INTERVAL_MS` | `500` |
| Docling 解析超时 | `--docling-timeout-ms 300000` | `READEVA_DOCLING_TIMEOUT_MS` | `300000` |
| 页解析并发上限 | `--parse-concurrency 2` | `READEVA_PARSE_CONCURRENCY` | `2`（与 docling_service 线程池并发对齐，最小 1） |
| 背景扫全派发节流 | `--parse-sweep-delay-ms 0` | `READEVA_PARSE_SWEEP_DELAY_MS` | `0`（0 = 动态 pacing；设 >0 为固定间隔覆盖） |
| 动态 pacing 系数 | `--parse-sweep-pacing-factor 0.5` | `READEVA_PARSE_SWEEP_PACING_FACTOR` | `0.5`（间隔 = 最近 3 页平均转换耗时 × 系数，钳制 [0,5000]ms；**系数 0 = 关闭 pacing（不节流档）**；负数/非法值回落默认 0.5。pacing 状态按文档分桶：A 的间隔不挡 B；当前页豁免 pacing，不被背景间隔拖住） |
| 客户端会话宽限期 | `--client-grace-ms 300000` | `READEVA_CLIENT_GRACE_MS` | `300000`（5 分钟；毫秒；超过该时长无客户端活动即视为退出：完成已开始页、清除未开始队列。默认取 5 分钟是为**浏览器隐藏标签节流**留余量——隐藏标签页的页面内定时器被节流到约 1 次/分钟，阅读视图内 8s 慢刷新心跳被稀释后仍不会误判到期；需更短宽限期（如测试）可配置小值，但**必须大于客户端心跳间隔**；非法值/0 回落默认） |
| ECDICT 词典目录 | `--ecdict-dir D:\dict\ecdict` | `READEVA_ECDICT_DIR` | `<数据目录>\dict\ecdict`（目录内需有构建产物，见下文「词典数据准备」；未准备时查词回退 LLM 或明确提示，阅读不受影响） |
| MiniMax 翻译密钥 | （无命令行参数） | `MINIMAX_API_KEY` | （未设置时翻译与查词的 LLM 回退不可用：接口 503 + 界面明确提示，阅读与已准备词典的离线查词不受影响；**指定环境变量，仅服务端读取，客户端不接触，接口不含密钥字段**） |
| MiniMax 接口地址 | `--minimax-url` | `READEVA_MINIMAX_BASE_URL` | `https://api.minimax.cn/v1`（**中国站/国内站官方文档的 OpenAI 兼容地址**；模型固定 `MiniMax-M3.1-Flash`。国际站为 `api.minimax.io`——密钥与模型订阅按站区分，**默认值必须是中国站**；此变量主要供测试指向 mock） |
| MiniMax 翻译超时 | `--minimax-timeout-ms 120000` | `READEVA_MINIMAX_TIMEOUT_MS` | `120000`（毫秒；M3.1-Flash 为思考型模型，长译文留足余量） |

解析服务地址与 MiniMax 密钥/地址都是**服务端配置**：客户端不接触解析服务地址与翻译密钥；未来解析服务部署到远端时仅需修改该地址，客户端与应用代码不变。未配置时阅读功能完整可用，右侧面板提示「解析服务未配置」。

示例：

```powershell
npm start -- --port 9000 --data-dir D:\readeva-data
```

浏览器端默认使用同源地址访问服务；如需指向其他地址（如未来部署在服务器上的服务），在书库页点「服务设置」填写服务基地址（保存在浏览器 localStorage）。

## Docling 解析服务配置（独立 Python 进程）

解析服务（`docling_service/`）由以下环境变量配置（在启动 uvicorn 前设置，独立于上表的服务端配置）：

| 配置 | 环境变量 | 默认值 |
| --- | --- | --- |
| Docling 加速设备 | `READEVA_DOCLING_DEVICE` | `auto`（Docling 自动探测 CUDA/MPS/XPU，无加速器时回退 CPU；`cpu` 强制 CPU，`cuda`/`cuda:<N>`/`mps` 显式指定；显式请求的设备在当前机器不可用时启动即失败） |
| Docling 推理线程数 | `READEVA_DOCLING_NUM_THREADS` | `4` |
| 转换线程池大小 | `READEVA_DOCLING_MAX_WORKERS` | `2`（与上表 `READEVA_PARSE_CONCURRENCY` 默认值对齐） |
| 已完成任务保留上限 | `READEVA_DOCLING_MAX_TASKS` | `16` |
| 已完成任务 TTL | `READEVA_DOCLING_TASK_TTL_SECONDS` | `600`（秒） |

服务启动/解析器初始化时打印一行有效配置（例：`[docling_service] docling_service config: device=auto (resolved: cuda:0), num_threads=4, max_workers=2`）——`resolved` 是 Docling 各模型实际使用的设备（由 docling 自身解析得出），非由请求值推断；请求 `auto` 而机器无 GPU 时实际回落 `cpu`。

## 词典数据准备（ECDICT，离线查词）

选词查词使用 [ECDICT](https://github.com/skywind3000/ECDICT)（MIT License）离线英汉词典。**词典数据下载与构建由使用者执行**（一次性：约 63MB 下载 + 本地构建）：

```powershell
# 1) 下载 ECDICT 词条 CSV（约 63MB，仓库 master 分支单文件，存入项目数据目录；data/ 已被 git 忽略）
curl.exe -L --create-dirs -o data\dict\src\ecdict.csv https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv

# 2) 构建本地查询数据（去重/排序/许可声明落盘，产出 3 个文件到默认词典目录）
node scripts\build-dictionary.mjs --csv data\dict\src\ecdict.csv

# 3) 重启 Readeva 服务后即可离线查词（服务默认从 <数据目录>\dict\ecdict 读取；
#    也可用 --ecdict-dir 指向其他目录）
```

构建产物（`ecdict.words.bin` 内存索引、`ecdict.entries.jsonl` 词条文件、`manifest.json` 来源/许可/统计）：查询时只读本地文件、**不访问网络**。manifest 内保留 ECDICT 的 MIT 许可声明与数据来源说明，查询接口随结果一并回传 `license`/`dataSources`，结果卡片页脚展示真实归因（manifest 缺少归因信息时降级为静态文案「释义来自本地 ECDICT 词典（MIT License）· 离线查询」）。未构建时查词接口返回明确错误提示，阅读功能不受影响。

**产物体积与可删除重建**：构建产物约占 100–200MB 磁盘（词条文件 + 内存索引，来自约 63MB 的源 CSV 去重排序展开）；运行时索引常驻内存约 15MB。产物可随时删除重建：删除 `data/dict/ecdict/`（或整个 `data/dict/`）后，再跑一遍上面第 2 步的同一条构建命令即可恢复，不影响书库与解析数据。

构建前会校验下载到的文件：HTML/XML 错误页、Git LFS 指针、缺列/列数不符的表头、**词条数明显异常（低于下限，默认 1000，可用 `--min-entries N` 或环境变量 `READEVA_DICT_MIN_ENTRIES` 调整）**时构建直接失败并给出原因，不会产出空词典或残缺词典——避免把「下载到错误文件」静默构建成空词典。
