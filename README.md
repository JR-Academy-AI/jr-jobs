# jr-jobs

JR Academy 校招岗位数据仓库 — daily-jobs routine 每天抓 AU + CN 校招机会落盘的地方。

## 数据流

```
每天 07:30 Brisbane (AEST):
  ├─ Routine (claude.ai/code/routines) 跑 daily-jobs 流程
  │   ├─ 抓 AU (Seek/GradConnection/Prosple/careers, NO LinkedIn)
  │   ├─ 抓 CN (牛客/应届生/拉勾/字节腾讯阿里 careers)
  │   └─ 写 src/data/scraped-jobs/{DATE}.json + push 到 main
  ↓ (push 触发)
GitHub Actions: scraped-jobs-sync.yml
  └─ scripts/sync-scraped-jobs.ts
       └─ POST jr-academy /admin-cms/jobs/scraped-jobs/bulk
            └─ 后端 upsert Job (isAutoScraped=true) → 学员侧 /ai-jobs 展示
```

## PRD

完整规则见主 repo: `docs/prd/SCRAPED_JOBS_TAXONOMY.md`

要点：
- **不抓 LinkedIn**（login wall）
- AU + CN 双市场
- Category 7 类（AI Engineer / ML Engineer / MLOps / AI Product / BA / Data Scientist / Data Engineer）
- Level 4 档（Graduate / Junior / Mid / Senior）
- 校招高峰（Aug-Nov 主峰 / Feb-Apr 次峰）总目标 35-55 jobs/天，淡季 25-35

## 每条岗位的字段

| 字段 | 必填 | 说明 |
|---|---|---|
| title / company / location / applyUrl | 是 | applyUrl 指向官方原岗位页，禁止 LinkedIn |
| market | 是 | `AU` / `CN` |
| category / level | 是 | 7 类 / 4 档，见上 |
| postedAt / snippet / description | 否 | |
| jobType | 否 | 只收 `Full-time` / `Part-time` / `Casual` / `Contract` / `Intern`（= jr-academy `JOB_TYPE`）。来源没写就不填；不合法的值同步时去掉该字段并告警 |
| payText | 否 | 报酬**原文**（如 `$45 per hour`、`$150K - $250K`），来源没写就不填，绝不估算；超过 200 字（后端上限）同步时去掉并告警，不截断 |
| hoursText | 否 | 工时**原文**（如 `20 hours per week`、`0.6 FTE`），来源没写就不填；同样 200 字上限 |

routine 文件任一行不合格整次同步失败（原行为）；ATS 文件只跳过不合格的行并告警，整份不可用（如超过 200 条）时跳过该文件，routine 文件照常同步。

后端用 jobType 给 `/jobs/feed` 打标签（全职／兼职／Casual／合同／实习）；没有 jobType 的岗位按全职展示。

## 公司公开招聘接口采集（ATS collector）

`scripts/scrape-ats-jobs.ts` 读 `src/config/ats-companies.json` 的公司列表，调用各公司招聘页背后的**公开免登录 JSON 接口**，确定性采集澳洲 IT/AI/Data 岗位，带回结构化工作类型与薪资原文：

| Provider | 接口 | 工作类型来源 | 薪资来源 |
|---|---|---|---|
| Lever | `api.lever.co/v0/postings/{slug}?mode=json` | `categories.commitment` | `salaryDescriptionPlain` / `salaryRange` |
| Greenhouse | `boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true` | `metadata` 里的 Employment Type（多数公司没填） | 单岗位接口 `pay_input_ranges`（`pay_transparency=true`） |
| Ashby | `api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true` | `employmentType` | `compensation`（仅公司选择公开时） |
| SmartRecruiters | `api.smartrecruiters.com/v1/companies/{slug}/postings?country=au` | `typeOfEmployment` | 列表接口不带薪资 |

- 只留澳洲岗位，且标题命中 7 类 taxonomy（英文关键词分类，思路同 `scrape-soe-jobs.ts`）；同公司同标题多城市只收一条（后端按 company+title upsert）。
- 来源没有工作类型字段时，只认标题里明确的用工说法（如 `(Contract)`、`12 month contract`、`(12 month FTC)`、`Fixed-Term` → Contract）；`Smart Contract Engineer` 这类标题不算。都没有就不填 jobType。
- 没有地点的岗位不收（同步要求 location）；Greenhouse 岗位没有 `first_published` 时不收（`updated_at` 随编辑变化，不是发布日期）。
- 每天最多输出 200 条（与同步上限一致），超出时保留发布日期最新的。
- 发布时间早于后端保留期（Graduate 60 天、其他 14 天）的不收——同步后会被后端立即清掉。
- 合规：只读公开免登录接口，每公司每天一次列表请求（Greenhouse 命中岗位另各一次详情请求取薪资），请求间隔 ≥ 1 秒，`sourcePlatform` 标来源，applyUrl 指向官方原页，不绕登录、签名或反爬。
- 公司 slug 均已于 `verifiedAt` 当天用一次 GET 核实有澳洲岗位。新增公司先手动 GET 一次确认有澳洲岗位再加；slug 失效时脚本告警跳过，不影响其他公司。
- 7 类 taxonomy 不含通用软件工程、销售等岗位，所以产出量小：2026-11-30 试跑 18 家公司共 4 条（Full-time 3、来源未写 1），另有 11 条因超过保留期未收。

```bash
bun run scripts/scrape-ats-jobs.ts                 # 写 src/data/scraped-jobs/ats/{DATE}.json
bun run scripts/scrape-ats-jobs.ts --out /some/dir # 试跑，写到仓库外
```

⚠️ 写进 `src/data/scraped-jobs/**` 并 push 会触发 `scraped-jobs-sync.yml` 同步到生产，试跑请用 `--out` 写到仓库外。

`sync-scraped-jobs.ts <date>` 同时同步当天的 `scraped-jobs/{date}.json` 与 `scraped-jobs/ats/{date}.json`（存在哪个同步哪个）。

## 目录

```
src/config/
  └─ ats-companies.json    # ATS collector 公司列表（provider + slug + 公司名）

src/data/scraped-jobs/
  ├─ {YYYY-MM-DD}.json     # 每天一个文件，daily-jobs routine 的 AU+CN job flat 列表
  └─ ats/{YYYY-MM-DD}.json # scrape-ats-jobs.ts 产出（公司公开招聘接口）

scripts/
  ├─ sync-scraped-jobs.ts  # GH Actions 调，POST 到 jr-academy
  ├─ scrape-ats-jobs.ts    # 公司公开招聘接口采集（AU）
  └─ scrape-soe-jobs.ts    # 国企/央企开放接口采集（CN，/china-jobs）

.github/workflows/
  └─ scraped-jobs-sync.yml # paths: src/data/scraped-jobs/**/*.json
```

## Secrets (GH repo settings)

- `JR_SERVICE_API_KEY` — `jrak_xxx` 长期 service key（POST /admin-cms/* 用）
- `API_URL` (可选，默认 `https://api.jiangren.com.au`)
