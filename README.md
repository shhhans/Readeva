# Readeva

让阅读中遇到的英语，成为你自己的语言。

Readeva 是一个借助 LLM 的英语阅读工具，从 PDF 阅读出发，将原文对照、查词翻译和语言积累连接起来。

一个词在不同语境下的含义，一组值得记住的短语，一种地道的表达——我们希望这些阅读中的发现能够被留下、被整理，逐渐成为你自己的语言。

## 核心特性展示

### 对照阅读，保持上下文

PDF 原页与解析内容并排、双向定位。

![对照阅读：左侧为 PDF 原页，右侧为解析后的结构化内容，选中段落两侧同步高亮定位](docs/assets/reading-side-by-side.png)

左侧保留 PDF 原始排版，右侧按阅读顺序展示解析出的标题、段落、列表、表格与图片。点击任意一侧，另一侧自动定位到对应内容；解析由独立的 Docling 服务在后台进行，原页立即打开，不必等待。

### 随读随查，让理解跟上阅读

单词查询与选文翻译。

![随读随查：单击单词 kindness 后弹出查询浮层，展示词典释义、音标与考试标签](docs/assets/lookup-and-translate.png)

单击解析原文中的任意整词即可查词：ECDICT 离线英汉词典提供中英释义、音标、考试标签与词频（词典数据需按下方快速开始单独准备，就绪后断网也能用）。拖选一段文字即可翻译成中文，翻译由 LLM（MiniMax）完成；词典未收录或未准备时，查词自动回退为 LLM 解释并标注来源（需要 MiniMax API Key）。

### 留下收获，与原文一起保存

保存释义和译文、与原文关联。

![留下收获：保存的释义与译文块出现在来源文字下方，悬停译文块时对应原文高亮](docs/assets/saved-notes.png)

查询浮层里的释义与译文可以一键保存，作为结果块出现在来源文字下方；悬停结果块时，对应的原文词句会高亮出来。释义、译文始终和原文语境在一起，重新打开文档后依然在原处。

## 快速开始

本节是在 Windows 本机从源码完整体验 Readeva 的步骤。Readeva 由三部分组成：**前端**（浏览器页面，由 Readeva 服务托管）、**Readeva 服务**（Node 后端）与 **Docling 解析服务**（独立 Python 进程）。

### 环境准备

- Windows 10/11（首版在 Windows 上运行与测试）
- Node.js ≥ 20 与 npm（Node v24 验证通过）
- Python 3.10（Docling 解析服务需要，建议用 Mamba/Conda 管理环境）
- MiniMax API Key（翻译需要；词典未收录或未准备时的查词回退也需要）

### 获取源码并安装依赖

```powershell
git clone https://github.com/shhhans/Readeva.git
cd Readeva
npm ci --prefer-offline
```

### 准备 Python 环境（Docling 解析服务）

创建独立的 Python 环境并安装解析服务依赖（与仓库根目录 `pyproject.toml` 声明一致）：

```powershell
mamba create -n readeva -c conda-forge python=3.10
mamba run -n readeva pip install docling docling-core fastapi python-multipart uvicorn
```

使用 Conda 时，把 `mamba` 换成 `conda` 即可；也可以先激活环境（`conda activate readeva`）再执行后续命令。

### 启动服务

在仓库目录下分别启动两个进程，前端无需单独启动：

| 部分 | 命令 | 说明 |
| --- | --- | --- |
| 前端 | 无需单独启动 | 由 Readeva 服务托管，启动后浏览器打开 <http://127.0.0.1:8787> |
| Docling 解析服务（终端 1） | `mamba run -n readeva python -m uvicorn docling_service.main:app --host 127.0.0.1 --port 5001` | 独立 Python 进程；首次真实解析时 Docling 会自动下载模型到用户缓存目录 |
| Readeva 服务（终端 2） | `npm start -- --docling-url http://127.0.0.1:5001` | 独立 Node 进程；输出 `Readeva service listening on http://127.0.0.1:8787` |

两个都是独立进程：关闭浏览器不会终止服务，后台解析与保存照常进行。

### 导入 PDF 开始阅读

浏览器打开 <http://127.0.0.1:8787>，点击「导入 PDF」选择有文字层的 PDF（可多选），点「打开」进入阅读视图：原页立即渲染，当前页优先解析，右侧随之出现结构化内容；其余页在后台按阅读顺序补全。关掉文档再打开，阅读位置与已完成页的解析成果都会自动恢复。

### 准备 ECDICT 离线词典（可选，离线查词需要）

查词功能使用 [ECDICT](https://github.com/skywind3000/ECDICT) 离线英汉词典（MIT License）。词典数据约 63MB，下载与构建是一次性步骤：

```powershell
# 1) 下载词条 CSV（约 63MB；也可以用浏览器从同一地址下载后放到该路径）
curl.exe -L --create-dirs -o data\dict\src\ecdict.csv https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv

# 2) 构建本地查询数据（去重、排序、许可声明落盘）
node scripts\build-dictionary.mjs --csv data\dict\src\ecdict.csv

# 3) 重启 Readeva 服务后即可离线查词
```

构建产物放在 `data/dict/ecdict/`（约 100–200MB），查词时只读本地文件；可随时删除后重新执行第 2 步重建。未准备词典时，查词自动回退为 LLM 解释（需要 MiniMax API Key）；未配置密钥时查词会明确报错。阅读不受影响。

### 配置 MiniMax API Key（可选，翻译需要）

1. 在 MiniMax 中国站（api.minimax.cn）创建 API Key（国际站 api.minimax.io 的密钥与订阅不通用）。
2. 在**启动 Readeva 服务的终端**设置环境变量（仅服务端读取，客户端与界面不接触密钥）：

   ```powershell
   # 当前会话有效；也可以写入用户环境变量后重开终端
   $env:MINIMAX_API_KEY = "<你的密钥>"
   ```

3. 启动（或重启）Readeva 服务后翻译可用，模型固定为 MiniMax-M3.1-Flash。未配置密钥时，翻译与查词的 LLM 回退会明确提示，阅读与已准备词典的离线查词不受影响。

监听端口、数据目录、解析并发等更详细的配置见 [docs/configuration.md](docs/configuration.md)。

## 后续开发计划

以下方向已有初步想法，尚未开始实现，也不承诺时间表：

- **生词体系化整理**：围绕语义、主题、场景与原文语境，把阅读中保存的生词组织成可以回顾的体系。
- **Phrasal verbs（动词短语）与 idioms（习语）**：把值得记住的短语和地道表达纳入查询与积累。
- **轻量解析路径**：探索 PyMuPDF 等候选解析方案，目标是缩短解析等待、降低对电脑的负担（待验证）。
- **Refolio · 文档重建**：借助 LLM 修复 PDF 解析后的文字与结构，计划在独立仓库中开发。Refolio 为暂定名，仓库地址与接入方式尚未确定。

## 文档入口

| 文档 | 内容 |
| --- | --- |
| [docs/features.md](docs/features.md) | 功能说明：各功能的完整行为与边界 |
| [docs/configuration.md](docs/configuration.md) | 配置参考：服务参数、解析服务参数、词典数据准备 |
| [docs/data-storage.md](docs/data-storage.md) | 数据存储：`data/` 目录布局与成果生命周期 |
| [docs/architecture.md](docs/architecture.md) | 架构说明：进程模型、数据模型、API 与调度 |
| [docs/testing.md](docs/testing.md) | 测试说明：测试策略、验收映射与运行方式 |
| [docs/product/v1-spec.md](docs/product/v1-spec.md) | v1 产品规格与验收边界 |
| [GLOSSARY.md](GLOSSARY.md) | 术语表：领域概念定义 |
| [docling_service/](docling_service/) | Docling 解析服务（独立 Python 服务）源码 |
