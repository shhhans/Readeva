# Readeva Coding Standards

本文件仅收录**需要工程判断的代码规范**，供开发与 code review（Standards 轴）直接对照判定。格式化、未用变量、基础语法等机械规则由 Biome（`biome.json`）与 Ruff（`pyproject.toml`）自动拦截，不在此重复。

## 1. 统一 `/api` 错误传播与上游错误脱敏

- 领域错误（如 `InvalidPdfError`、`BundleError`、`MinimaxServiceError` 等）应携带明确的 `status`（以及可选 `code`），在路由中通过 `next(err)` 交由 `server/index.js` 的全局 `/api` 错误中间件统一响应；避免在路由内混用零散的内联 `try/catch` 拼接错误响应。
- 调用上游服务（Docling、MiniMax 等）失败时，**不得将上游原始响应体（如代理 HTML 错误页、堆栈、回显的请求头）直接回传客户端**；必须先做结构化提取与脱敏（去除控制字符、遮蔽任何密钥或 `Bearer` 凭证并截断长度），仅返回安全摘要与状态码（见 `server/minimax.js` 的 `sanitizeUpstreamError`）。

## 2. 配置与 CLI 参数 fail-fast

- 服务端启动配置（CLI 参数与环境变量）遵循「**省略用默认，显式非法即报错退出**」原则：
  - 仅在参数未提供时回退默认值；
  - 显式传入非数字、越界值、负数（不允许时）或未知枚举时，启动阶段立即打印明确错误并 `process.exit(1)`；
  - 禁止用 `Number(x) || default` 或静默把 `NaN` 降级为默认值掩盖配置错误。
- **存量兼容说明**：除既有 `server/page-tasks.js` 中的 `concurrency` 下限钳制与 `clientGraceMs` 非法值回退外，`server/index.js` 与 `server/minimax.js` 等既有数值配置解析参数同样属于**存量已知偏差（待后续专门 Issue 收口）**，当前不做破坏性变更；**所有新增配置项与后续配置重构均须严格遵守本条 fail-fast 规则，禁止 `NaN` 静默降级**。

## 3. 输入校验先于落盘

- 上传、导入及写入类接口（如 PDF 导入、成果包导入、词典构建）必须在**任何磁盘写入之前**完成格式、大小、结构与内容身份校验。
- 校验失败返回 4xx 时保证零写入，避免 400/409 请求在 `data/` 或临时目录中残留孤儿文件或半成品目录。

## 4. 异步写不变量

- 凡新增按文档持久化写入路径（解析结果、失败记录、译文、阅读进度、成果包写入等），必须：
  1. 在 `library.withDocLock(docId, ...)` 临界区内执行；
  2. 写前复核文档仍存在（`library.getDocument(docId)`），文档已被 `DELETE /api/documents/:id` 标记删除时直接丢弃写入，不重建目录或文件；
  3. 与页面解析绑定的写入（如译文）还须在临界区内复核当前页 `parseId` 未被替换，防止迟到响应污染新解析。

## 5. 降级路径须有浏览器 E2E

- 任何面向用户的降级或异常分支（如解析服务未配置、翻译密钥未配置、词典未准备、缺失 bbox 位置、重新解析失败保留原成果、归因缺失降级文案）不能只写 API 测试，必须配套浏览器级 E2E 回归测试，验证界面提示、按钮状态与阅读主流程不受阻断。

## 6. 前端解耦与共享阈值

- `web/` 下各面板模块（原页视图、解析面板、双向联动、查词、翻译）之间保持零直接耦合，跨面板通信继续通过 DOM `CustomEvent` 传递，不互相持有实例引用。
- 同一前端或脚本工具函数（如属性选择器转义 `escapeSelector`、JSON 错误解析、进程树清理）在 **≥2 个模块** 出现时，必须提取到共享工具模块（如 `web/dom-utils.js`、`scripts/lib/proc.mjs`），不得复制粘贴实现。

## 7. REST 兼容约定

- 所有**新增与后续重构**的 `DELETE` 接口须同时支持 query 参数兜底（当请求未携带 body 时从 `req.query` 读取关键参数），不得强依赖 `DELETE` 请求体（部分 HTTP 客户端与代理会丢弃或拒绝 `DELETE` body）。
- **存量例外**：既有 `DELETE /api/documents/:id/pages/:page/translations`（`server/index.js:827`）当前仅从 `req.body` 读取参数，属存量例外、待后续专门 Issue 收口。

## 8. 等待异步后台任务以服务端真值为准

- 测试或脚本等待异步后台任务（`reparse`、页面解析/翻译等）完成时，必须轮询**服务端真值**（如 `GET /api/documents/:id/pages/:page/parse` 的 `status` 与 `parseId`、`GET /api/documents/:id/parse/progress`），或以 reparse 前后**新的 `parseId`/任务标识变化**为完成信号后再断言结果。
- 禁止仅断言可能锁存旧状态的 UI 文本（如重解析期间仍显示的陈旧 `succeeded` 徽标），不得以固定 `waitForTimeout` 冒充任务完成。

## 提交前本地自检

- **pre-commit 钩子自动安装**：`npm install` 经 `prepare` 生命周期执行 `git config core.hooksPath .githooks`（相对路径按各 clone/worktree 自身根目录解析，钩子随版本库走、无拷贝失效问题；任何作用域（system/global/local）已存在 `core.hooksPath` 时跳过不覆盖、不遮蔽用户 global/system 配置；分支上没有 `.githooks/` 的 worktree 不受影响）；无 `.git` 环境自动跳过、`npm install`/`npm ci` 不受影响，也可手动 `npm run prepare` 激活。
- **钩子行为**：暂存任意改动即运行 `npm run check`，失败非零退出并提示 `npm run format`，钩子不自动改写工作区；暂存 `docling_service/`、`tests/python/` 下 `.py` 时追加 Ruff `check` + `format --check`，本地 `ruff` 优先、缺失时回退 `uvx ruff==0.17.6`，缺工具同样明确非零退出。

本仓库统一使用 **LF** 行尾（由 `.gitattributes` 的 `* text=auto eol=lf` 与 Biome `formatter.lineEnding: "lf"` 共同约束，确保 Windows 与 Linux CI 一致通过）。

> **既有 Windows 检出（`core.autocrlf=true`）迁移至 LF 指引**：
> - **触发症状**：老工作树拉取含 `.gitattributes`（`eol=lf`）的提交后，`.gitattributes` 仅对重新检出的文件生效；未被本次拉取触碰的文件在工作树中仍保留 CRLF，导致 `git status` 完全干净，但 `npm run check`（Biome `lineEnding: "lf"`）报格式化/行尾错误（注意：`git add --renormalize .`、`git checkout -- .`、`git restore --worktree .` 均不会刷新这些残留 CRLF 文件）。
> - **推荐处方（二选一）**：
>   1. 确保当前无未提交改动（`git status` 为空）后，执行 `git rm --cached -r . && git reset --hard` 强制按 `.gitattributes` 重新检出 LF；
>   2. 或执行 `npm run format`（将 Biome 覆盖文件改写为 LF）。

```powershell
# JS/Node lint + format 检查
npm run check

# Python 静态检查 + 单元测试（与 CI 锁定相同 ruff 版本与 Python 3.10 基线）
uvx ruff==0.17.6 check docling_service tests/python
uvx ruff==0.17.6 format --check docling_service tests/python
python -m py_compile docling_service/__init__.py docling_service/runtime.py docling_service/main.py
python -m unittest discover -s tests/python -p "test_*.py" -v

# 端到端测试（单次串行执行，避免与重进程并发触发低 pagefile OOM）
npm test
```
