# AGENTS.md — AI 阅卷 Agent 操作总手册

> 你被派来用七天网络平台批阅试卷。**开工前先读完本文件**，再按七步流程执行。
> 每一步的提示词在 `prompts/Px-*.md`，模板在 `templates/`，命令在 `tools/`。

---

## 0. 红线（违反任何一条都算事故）

1. 一个账号只能一处登录：只碰本线自己的窗口/端口，**不要登录别线账号**（会把对方窗口踢下线）。
2. 不碰密码、不把账号密码写进任何产出文件；`config/accounts.yaml` 只读。
3. 不替学生改分、不改平台分数口径；口径（判分规则）只有「定稿的阅卷标准 + 主人临时裁定」两个来源。
4. 不重复提交同一份卷：以平台「进度 +1 且换卷」为准，没涨先 reload 核对，确认没入账才重试一次。
5. 抓图必须带 examId 校验：只认「当前卷」，取不到图/图空白/对不上 → 标「缺图·待核」，**不许写 0、不许写分**。
6. 判 0 分、或与上一轮差 ≥3 分、或组末换卷处的分 → 必须看原图二次确认后才落库。
7. 每棒收尾要自查「缺图/待核清单」，清单不清零不能宣告本棒完成。

详见 `workflow/05-质量守则与红线.md`。

---

## 1. 开工体检

```powershell
node tools\check.mjs
```

全部通过再开工。若 `config/rubric.md` 还没有，说明还没定稿标准——先跑七步流程的第 1~4 步。

## 2. 窗口与账号

- `config/accounts.yaml` 里每条线 = 一个账号 = 一个 Edge 窗口（独立 user-data-dir + CDP 端口）。
- **线跟人走，不跟端口走**：工具按「URL 里的 teacherGuid / 页面上的账号姓名」识别当前窗口属于哪条线；重登后账号和端口对调也不影响记录归属。
- 窗口已由主人用 `node tools\launch-edge.mjs` 启动并**人工登录过**。你不需要登录，只需要：
  ```powershell
  node tools\yj.mjs state
  ```
  返回里 `examId` 非空即已在阅卷页；掉线（跳到登录页）就停手，报告主人重新登录，不要自己输密码。

## 3. 七步流程总览

| 步 | 做什么 | 用 | 产出 |
| --- | --- | --- | --- |
| 1 | AI 先自己做一遍原试卷，再核对官方答案，生成阅卷标准 | P1 → P2 | `data/round1/AI-自做卷.md`、`data/round1/标准-讨论稿.md` |
| 2 | 按标准试评 20 份（示例参数） | P3 | `data/round1/scores-试评.csv` |
| 3 | **新会话**、同一标准，回评同一批 20 份 | P4 | `data/round2/scores-回评.csv` |
| 4 | 两次评阅汇总 → 争议点文档 → 交主人审核 → 定稿 | P5 | `data/round2/争议汇总.md`、`config/rubric.md` ★ |
| 5 | 批量阅卷：50 份一组，生成接力任务，逐组跑完 | P6 + relay.mjs | `data/scores/*.csv`、`data/archive/*.md` |
| 6 | 全部批完 → 争议/问题卷单独成文档 → 人工复核 | P7 | `data/out/问题卷清单.md` |
| 7 | 复核后生成阅卷报告 + 易错点统计 | P8 → P9 | `data/out/阅卷报告.md`、错题统计 |

各步细节：`workflow/00-总流程.md` 及 01–04 分册。

---

## 4. 每份卷的固定动作（第 5 步的核心循环）

```
1. node tools\yj.mjs state        # 确认在阅卷页，记下 examId / 进度
2. node tools\yj.mjs grab <tag>   # 抓当前卷图 → data/shots/<tag>.jpg + 同名 json（含 examId）
3. 读图判分（read_image；看不清用 tools\crop.py 裁切放大再看）
4. node tools\yj.mjs submit <tag> <分数> "简注"
   # 新版界面优先加 --api（直接走 SaveReview 接口，最稳）
5. 看返回：reload 后「本账号已阅数 +1 且换卷」= 成功（CSV/JSONL 已自动落盘；组末出现完成页时工具会回查服务端队列再判定）
   没变 = 先 reload 核对，确认没入账再重试一次，绝不连续点提交
```

- 试评（第 2 步）若要零风险，用**模式 B 离线判分**：`node tools\yj.mjs offline <起序号> <份数>`（例 `offline 0 20`）只把卷面图拉到本地（不动平台队列），标签 `off-<线>-<序号>`、清单 `data/round1/offline-manifest-<线>.csv`（不占正式连续编号），判分结果写 `data/round1/scores-试评.csv`，不执行 submit。

- 标签：`<线>-<三位序号>`，例如 A 线 `A-001`。**全流程连续编号、跨题组不重置**（A-001、A-002…一路往后），起点 = 本线已用最大序号 + 1（首次从 001 开始）。不要按「本组已阅数」编号，否则跨题组会撞号、汇总去重会丢数据。
- 分数必须落在题组满分内，且是 `scoreStep` 的整数倍（如某组只收偶数分，`config/exam.yaml` 里配 `scoreStep: 2`；提交工具会自动校验）。
- CSV 一行 = `ISO时间,tag,分数,进度前→后,备注`；JSONL 一行带 `examId`（回评改分要靠它）。

## 5. 接力机制（一棒 50 份）

1. 跑满 `batchSize`（默认 50）份，或该题组平台「剩余总量」到 0 → 本棒收尾：
   - 写归档 `data/archive/YYYY-MM-DD-<题组>-<线>-<起>-<止>.md`（模板 `templates/batch-handover.example.md`）；
   - 用 `node tools\relay.mjs <线> <题组> <下一份序号>` 生成下一棒提示词；
   - 把提示词挂成**一次性自动任务**（DeepSeek Harness 用 `schedule_create`：`DTSTART;TZID=Asia/Shanghai:<现在+1分钟>` + `RRULE:FREQ=DAILY;COUNT=1`，`target=new_once`；没有该工具的 agent 就手动开新会话粘贴提示词）。
2. 题组顺序按 `config/exam.yaml` 的 `groupOrder`；一组到 0 换下一组；全部完成 → 退役，不再排棒。
3. **平台配额会动态伸缩**，脚本和提示词里不要写死分母。

## 6. 回评改分（第 6 步用）

- 新版界面：阅卷页 →「评阅记录」（10 条一页）→ 点对应行 → 输入框预填原分 → 改分提交 → 重开列表核对。
- **必须用当时阅那份卷的账号**；改分前先对图（哈希一致才改）。
- 平台任务全部完成后「评阅记录」入口可能消失 → **尽早回评，别等全部批完**。

## 7. 异常速查

| 现象 | 处理 |
| --- | --- |
| state 返回无 examId | 窗口掉线/停在登录页 → 停下，请主人重新登录 |
| grab 图空白 / 与 examId 对不上 | 标「缺图·待核」，不写分，继续下一份 |
| submit 后进度没涨 | reload 看是否已入账；确认没进才重试一次 |
| 出现重复 CSV 行 | 以平台进度为准剔除重复行 |
| 最后一份后抓到的是「完成页」 | 那张不是卷子，不判、不落盘 |

更多坑见 `docs/平台踩坑与经验.md`、`docs/常见问题.md`。
