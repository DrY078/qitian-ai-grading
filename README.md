# 七天网络 AI 阅卷库（qitian-ai-grading）

把「七天网络（7net）阅卷」的完整流程打包成 **克隆即用** 的库：定标准 → 试评 → 独立回评 → 争议定稿 → 批量接力阅卷 → 人工复核 → 阅卷报告，全程由 AI agent 执行。

**其他 agent 拿来只需要填三样东西**：
1. `config/accounts.yaml`（多个账号密码，一条线一个）；
2. `config/exam.yaml`（考试名 + 各题组满分/步长）；
3. 一份阅卷标准（`config/rubric.md`，有模板；也可让 agent 按第 1–4 步生成后你定稿）。

其余全部照 `AGENTS.md` 跑。

---

## 快速上手（三步）

```powershell
# 0. 环境：Windows + Edge + Node.js ≥ 22（需要内置 WebSocket/fetch）
git clone <本仓库地址> qitian-ai-grading
cd qitian-ai-grading

# 1. 填配置（.example → 同名去 example；accounts.yaml 已被 gitignore，不会误传）
copy config\accounts.example.yaml config\accounts.yaml
copy config\exam.example.yaml     config\exam.yaml
copy config\settings.example.yaml config\settings.yaml
#    然后编辑：accounts.yaml 填组织代码/账号/密码；exam.yaml 填考试名与题组满分

# 2. 启动各账号的 Edge 窗口（一条线一个窗口一个端口，互不干扰）
node tools\launch-edge.mjs

# 3. 在窗口里人工登录一次（office.7net.cc，组织代码+账号+密码）
#    之后让 agent 读 AGENTS.md，从「七步流程」第 1 步开始跑：
#    node tools\yj.mjs state   # 确认窗口在阅卷页
```

判分、提交、记录、汇总全部有现成命令，见 [AGENTS.md](AGENTS.md)。

---

## 目录结构

```
qitian-ai-grading/
├── README.md                  # 你在这里
├── AGENTS.md                  # ★ agent 操作总手册（开工必读）
├── config/                    # ★ 唯一需要你填的地方
│   ├── accounts.example.yaml  #   多账号（线A/B/C…，各占一个窗口/端口）
│   ├── exam.example.yaml      #   考试 + 题组（满分、步长、顺序）
│   ├── settings.example.yaml  #   流程参数（试评数、每棒份数等）
│   └── rubric.md              #   ★ 定稿阅卷标准（agent 跑完第 4 步写入）
├── workflow/                  # 七步流程分步详解（人/agent 都可读）
├── prompts/                   # P1–P9 每步可直接粘贴的提示词
├── templates/                 # 阅卷标准 / 归档 / 争议卷 / 报告 模板
├── tools/
│   ├── yj.mjs                 # 核心工具：state / grab / submit / 记录
│   ├── launch-edge.mjs        # 按 accounts.yaml 一键启动 N 个 Edge 窗口
│   ├── summary.mjs            # 分数汇总统计 + 问题卷清单
│   ├── relay.mjs              # 生成下一棒提示词（接力排班）
│   ├── crop.py                # 看不清时裁切放大
│   └── check.mjs              # 开工前配置体检
├── data/                      # 运行产出（scores/shots/archive，已忽略）
├── docs/                      # 平台踩坑经验、常见问题
└── .github/workflows/         # CI：只校验配置与脚本，不碰任何账号
```

## 核心命令速查

| 命令 | 作用 |
| --- | --- |
| `node tools\yj.mjs state` | 读当前阅卷页状态（examId / 进度 / 题组） |
| `node tools\yj.mjs grab A-001` | 抓当前这份卷的图（带 examId 校验）到 `data/shots/` |
| `node tools\yj.mjs submit A-001 7 "备注"` | 判分提交，进度 +1 且换卷才算成功，自动写 CSV+JSONL |
| `node tools\yj.mjs submit A-001 7 --api` | 同上，直接走平台 SaveReview 接口（新版界面最稳） |
| `node tools\summary.mjs` | 汇总全部 CSV：份数/均分/分布/0 分卷/满分卷 |
| `node tools\summary.mjs --disputes` | 输出问题卷清单（看不清/待核/0 分）供人工复核 |
| `node tools\relay.mjs A 一.13 51` | 生成 A 线下一棒的完整提示词 |
| `node tools\check.mjs` | 开工前体检（配置/账号/Node 版本/Edge 路径） |

## 上传到 GitHub

```powershell
cd qitian-ai-grading
git init
git add .
git commit -m "init: 七天网络AI阅卷库"
git branch -M main
git remote add origin https://github.com/<你的用户名>/qitian-ai-grading.git
git push -u origin main
```

> `config/accounts.yaml` 与 `data/` 已被 `.gitignore` 排除，密码和试卷图片不会进仓库。

## 适用前提

- 阅卷平台：七天网络（office.7net.cc 登录 / yj5.7net.cc 新版 / yj.7net.cc 旧版）。
- 执行者：有 shell + 读图能力的 AI agent（本库按 DeepSeek Harness 环境编写，其他 agent 参照 AGENTS.md 的通用说明）。
- 平台限制：**一个账号只能一处登录**；因此多账号并行是唯一加速手段，本库原生支持 N 条线并行。
- 可选依赖：`tools/crop.py` 裁切放大需要 Python + Pillow；不用它也能跑完整流程。
