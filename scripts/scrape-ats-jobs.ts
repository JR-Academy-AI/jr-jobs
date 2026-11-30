#!/usr/bin/env bun
/**
 * ATS Jobs Collector — Australia-located IT/AI/Data roles from companies' public job boards.
 *
 * daily-jobs routine 是网页搜索（SEEK / Prosple / GradConnection），不记录工作类型。
 * 本脚本走公司招聘页背后的公开 JSON 接口做确定性采集，带回结构化的工作类型与薪资原文：
 *   - Lever:           GET api.lever.co/v0/postings/{slug}?mode=json        (categories.commitment, salaryRange)
 *   - Greenhouse:      GET boards-api.greenhouse.io/v1/boards/{slug}/jobs   (metadata, pay_input_ranges)
 *   - Ashby:           GET api.ashbyhq.com/posting-api/job-board/{slug}     (employmentType, compensation)
 *   - SmartRecruiters: GET api.smartrecruiters.com/v1/companies/{slug}/postings?country=au (typeOfEmployment)
 *
 * 只保留澳洲岗位，且只留 scraped-jobs 7 类 taxonomy（复用 scrape-soe-jobs.ts 的关键词分类思路）。
 * jobType 只取自来源的工作类型字段（缺失时才看标题里明确的用工说法，如 "(Contract)"、"12 month contract"、"FTC"）；
 * payText / hoursText 只在来源写明时保留，绝不估算。applyUrl 指向官方原岗位页。
 * 公司列表：src/config/ats-companies.json（每个 slug 已用一次低频 GET 核实有澳洲岗位）。
 *
 * Usage:
 *   bun run scripts/scrape-ats-jobs.ts                       # 写 src/data/scraped-jobs/ats/{DATE}.json
 *   bun run scripts/scrape-ats-jobs.ts --out <dir>           # 写到其他目录（试跑用，不进仓库）
 *
 * 合规：只读公开免登录接口、每个公司每天一次列表请求（Greenhouse 命中岗位另各一次详情请求取薪资）、
 * 请求间隔 ≥ 1 秒、标注来源（sourcePlatform）、applyUrl 指向官方原页；不绕登录、签名或反爬。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUEST_GAP_MS = 1000;
const USER_AGENT = 'jr-jobs-ats-collector/1.0 (public job-board API, daily)';

// 与后端 /admin-cms/jobs/scraped-jobs/bulk 的保留期一致：Graduate 60 天，其他 14 天。
// 更早发布的岗位一同步就会被后端清掉，所以不收。
const MAX_AGE_DAYS = { Graduate: 60, other: 14 };
// = sync-scraped-jobs.ts MAX_ATS_JOBS_PER_DAY：超过它 sync 会跳过整份 ATS 文件，所以这里先按发布日期取最新的。
const MAX_ATS_JOBS_PER_DAY = 200;

type Provider = 'lever' | 'greenhouse' | 'ashby' | 'smartrecruiters';
type Level = 'Graduate' | 'Junior' | 'Mid' | 'Senior';
type JobType = 'Full-time' | 'Part-time' | 'Casual' | 'Contract' | 'Intern';

interface AtsCompany {
	provider: Provider;
	slug: string;
	company: string;
}

interface AtsJob {
	title: string;
	company: string;
	location: string;
	market: 'AU';
	category: string;
	level: Level;
	postedAt: string;
	applyUrl: string;
	snippet: string;
	description: string;
	sourcePlatform: Provider;
	jobType?: JobType;
	payText?: string;
	hoursText?: string;
}

/** Provider-neutral posting, before AU / category filtering. */
interface RawPosting {
	title: string;
	location: string;
	isAu: boolean;
	postedAt: string;
	applyUrl: string;
	description: string;
	workTypeText?: string; // the board's own work-type field, verbatim
	payText?: string;
	hoursSource?: string; // extra source text that may state hours (e.g. a pay tier summary)
}

// —— scraped-jobs 7 类 taxonomy（英文标题关键词，顺序即优先级）——
const AI_WORD = /\b(AI|GenAI|LLMs?|artificial intelligence|generative AI|applied AI|agentic)\b/i;
const CATEGORY_RULES: { category: string; test: (title: string) => boolean }[] = [
	{
		category: 'AI Product / PM',
		test: t =>
			/\b(product manager|product owner|product lead|head of product|vp,? product|director of product)\b/i.test(t) &&
			(AI_WORD.test(t) || /\b(ML|machine learning)\b/i.test(t))
	},
	{
		category: 'MLOps / AI Infra',
		test: t => /\b(MLOps|ML Ops|LLMOps|ML platform|AI platform|AI infra(structure)?|ML infra(structure)?|inference)\b/i.test(t)
	},
	{
		category: 'ML Engineer',
		test: t =>
			/\b(machine learning|ML engineer|ML scientist|NLP|computer vision|deep learning|research scientist|applied scientist)\b/i.test(t)
	},
	{ category: 'AI Engineer', test: t => AI_WORD.test(t) && /\b(engineer|developer|architect)\b/i.test(t) },
	{ category: 'Data Scientist', test: t => /\b(data scien(tist|ce)|decision scientist|quantitative (researcher|analyst))\b/i.test(t) },
	{
		category: 'Data Engineer',
		test: t => /\b(data engineer(ing)?|analytics engineer|data platform|data warehouse|big data|ETL|data infrastructure)\b/i.test(t)
	},
	{
		category: 'Business Analyst',
		test: t => /\b(business analyst|data analyst|BI analyst|business intelligence|insights analyst|reporting analyst|analytics)\b/i.test(t)
	}
];

function classifyCategory(title: string): string | null {
	const rule = CATEGORY_RULES.find(r => r.test(title));
	return rule ? rule.category : null; // 非 IT/AI/Data → 丢弃
}

function classifyLevel(title: string, jobType?: JobType): Level {
	if (jobType === 'Intern' || /\b(intern(ship)?|graduate|grad)\b/i.test(title)) return 'Graduate';
	if (/\b(senior|sr\.?|staff|principal|lead|head|director|manager|vp|chief|architect)\b/i.test(title)) return 'Senior';
	if (/\b(junior|jr\.?|associate|entry)\b/i.test(title)) return 'Junior';
	return 'Mid';
}

/**
 * Work type stated in a job title. Titles are not a work-type field, so only explicit
 * employment phrases count: "Smart Contract Engineer" or "Casual Games" must not become a type.
 */
export function jobTypeFromTitle(title: string): JobType | undefined {
	if (/\b(intern|internship)\b/i.test(title)) return 'Intern';
	if (/\bpart[\s-]?time\b/i.test(title)) return 'Part-time';
	if (/\(\s*casual\s*\)|\bcasual (role|position)\b/i.test(title)) return 'Casual';
	if (
		/\(\s*(contract|contractor|temp|temporary)\s*\)|\bcontract (role|position)\b|\b\d+[\s-]?(month|mth|week)s?\s+(fixed[\s-]?term\s+)?contract\b|\bfixed[\s-]?term\b|\bmax(imum)?[\s-]term\b|\bFTC\b|\bcontractor\b/i.test(
			title
		)
	) {
		return 'Contract';
	}
	if (/\b(full[\s-]?time|permanent)\b/i.test(title)) return 'Full-time';
	return undefined;
}

/** Maps a board's verbatim work-type text to JOB_TYPE; undefined when the text names no type. */
function jobTypeFromText(text: string): JobType | undefined {
	if (/\bintern(ship)?\b/i.test(text)) return 'Intern';
	if (/\bcasual\b/i.test(text)) return 'Casual';
	if (/\bpart[\s-]?time\b/i.test(text)) return 'Part-time';
	if (/\b(contract(or)?|fixed[\s-]?term|max(imum)? term|temporary|temp|FTC)\b/i.test(text)) return 'Contract';
	if (/\b(full[\s-]?time|permanent)\b/i.test(text)) return 'Full-time';
	return undefined;
}

const HOURS_RE =
	/(\d+(?:\.\d+)?\s*(?:-|–|to)?\s*\d*(?:\.\d+)?\s*(?:hours?|hrs|days?)\s*(?:per|a|\/)\s*(?:week|wk|fortnight)|\b0?\.\d+\s*FTE\b)/i;

/** Hours exactly as the source states them (a phrase like "20 hours per week" or "0.6 FTE"). */
function hoursFromText(...texts: (string | undefined)[]): string | undefined {
	for (const text of texts) {
		const m = text ? text.match(HOURS_RE) : null;
		if (m) return m[1].trim();
	}
	return undefined;
}

const AU_RE =
	/\b(Australia|Australian|Sydney|Melbourne|Brisbane|Perth|Adelaide|Canberra|Hobart|Darwin|Gold Coast|Newcastle|Geelong|NSW|VIC|QLD|TAS|AU|ANZ)\b/;

function stripHtml(html: string): string {
	return html
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function isoDate(value: string | number): string {
	return new Date(value).toISOString().slice(0, 10);
}

function aestDate(): string {
	return new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Australia/Sydney',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit'
	})
		.format(new Date())
		.replace(/\//g, '-');
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function getJson(url: string): Promise<any> {
	const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT } });
	if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
	return res.json();
}

function formatRange(min: number, max: number, currency: string, unit: string): string {
	const fmt = (n: number) => n.toLocaleString('en-AU');
	const amount = min === max ? fmt(min) : `${fmt(min)} – ${fmt(max)}`;
	return `${currency} ${amount}${unit ? ` ${unit}` : ''}`;
}

// —— Lever ——
async function fetchLever(slug: string): Promise<RawPosting[]> {
	const list: any[] = await getJson(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
	return list.map(p => {
		const location = String(p.categories?.location ?? '');
		const range = p.salaryRange;
		const salaryText = String(p.salaryDescriptionPlain ?? '').trim();
		const payText =
			salaryText ||
			(range && typeof range.min === 'number' && typeof range.max === 'number'
				? formatRange(range.min, range.max, String(range.currency ?? ''), String(range.interval ?? '').replace(/-/g, ' '))
				: undefined);
		return {
			title: String(p.text ?? '').trim(),
			location,
			isAu: p.country === 'AU',
			postedAt: isoDate(p.createdAt),
			applyUrl: String(p.hostedUrl),
			description: String(p.descriptionPlain ?? '').replace(/\s+/g, ' ').trim(),
			workTypeText: p.categories?.commitment ? String(p.categories.commitment) : undefined,
			payText
		};
	});
}

// —— Greenhouse ——
const GH_WORK_TYPE_FIELD = /\b(employment|job|work|worker|contract) type\b|\bcommitment\b/i;

async function fetchGreenhouse(slug: string): Promise<RawPosting[]> {
	const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`);
	const all: any[] = data.jobs;
	// updated_at moves on any edit, so it is not a posting date: without first_published the job is skipped.
	const jobs = all.filter(j => j.first_published);
	if (jobs.length < all.length) {
		console.log(`  ⚠️  greenhouse/${slug}: skip ${all.length - jobs.length} postings with no first_published date`);
	}
	return jobs.map(j => {
		const offices: string[] = (j.offices ?? []).map((o: any) => String(o.name ?? ''));
		const location = String(j.location?.name ?? '').trim();
		const workTypeMeta = (j.metadata ?? []).find(
			(m: any) => GH_WORK_TYPE_FIELD.test(String(m.name ?? '')) && typeof m.value === 'string'
		);
		return {
			title: String(j.title ?? '').trim(),
			location,
			isAu: AU_RE.test(location) || offices.some(o => AU_RE.test(o)),
			postedAt: isoDate(j.first_published),
			applyUrl: String(j.absolute_url),
			description: stripHtml(String(j.content ?? '')),
			workTypeText: workTypeMeta ? String(workTypeMeta.value) : undefined,
			ghJobId: j.id
		} as RawPosting & { ghJobId: number };
	});
}

/** Greenhouse only exposes pay ranges on the single-job endpoint; one GET per kept job. */
async function fetchGreenhousePay(slug: string, jobId: number): Promise<string | undefined> {
	const job = await getJson(
		`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs/${jobId}?pay_transparency=true`
	);
	const ranges: any[] = job.pay_input_ranges ?? [];
	if (ranges.length === 0) return undefined;
	return ranges
		.map(r => {
			const text = formatRange(r.min_cents / 100, r.max_cents / 100, String(r.currency_type ?? ''), '');
			return r.title ? `${r.title}: ${text}` : text;
		})
		.join('; ');
}

// —— Ashby ——
const ASHBY_TYPE: Record<string, JobType> = {
	FullTime: 'Full-time',
	PartTime: 'Part-time',
	Intern: 'Intern',
	Contract: 'Contract',
	Temporary: 'Contract'
};

function ashbyIsAu(j: any): boolean {
	const countries: string[] = [
		j.address?.postalAddress?.addressCountry,
		...(j.secondaryLocations ?? []).map((s: any) => s.address?.addressCountry)
	].filter((c): c is string => typeof c === 'string');
	if (countries.length > 0) return countries.some(c => /^(Australia|AU)$/i.test(c.trim()));
	return AU_RE.test(String(j.location ?? ''));
}

async function fetchAshby(slug: string): Promise<RawPosting[]> {
	const data = await getJson(
		`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`
	);
	const jobs: any[] = data.jobs;
	return jobs
		.filter(j => j.isListed !== false)
		.map(j => {
			const comp = j.shouldDisplayCompensationOnJobPostings ? j.compensation : undefined;
			const tierText: string | undefined = comp?.compensationTierSummary;
			const payText: string | undefined = comp?.scrapeableCompensationSalarySummary || tierText || undefined;
			const tierDetails = (comp?.compensationTiers ?? []).map((t: any) => String(t.tierSummary ?? '')).join(' ');
			return {
				title: String(j.title ?? '').trim(),
				location: String(j.location ?? '').trim(),
				isAu: ashbyIsAu(j),
				postedAt: isoDate(j.publishedAt),
				applyUrl: String(j.jobUrl),
				description: String(j.descriptionPlain ?? '').replace(/\s+/g, ' ').trim(),
				workTypeText: j.employmentType ? String(j.employmentType) : undefined,
				payText,
				hoursSource: tierDetails || undefined
			};
		});
}

// —— SmartRecruiters ——
async function fetchSmartRecruiters(slug: string): Promise<RawPosting[]> {
	const data = await getJson(
		`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?country=au&limit=100`
	);
	const jobs: any[] = data.content;
	return jobs.map(j => ({
		title: String(j.name ?? '').trim(),
		location: String(j.location?.city ?? '').trim(),
		isAu: String(j.location?.country ?? '').toLowerCase() === 'au',
		postedAt: isoDate(j.releasedDate),
		applyUrl: `https://jobs.smartrecruiters.com/${encodeURIComponent(slug)}/${j.id}`,
		description: '',
		workTypeText: j.typeOfEmployment?.label ? String(j.typeOfEmployment.label) : undefined
	}));
}

const FETCHERS: Record<Provider, (slug: string) => Promise<RawPosting[]>> = {
	lever: fetchLever,
	greenhouse: fetchGreenhouse,
	ashby: fetchAshby,
	smartrecruiters: fetchSmartRecruiters
};

function resolveJobType(provider: Provider, p: RawPosting): JobType | undefined {
	if (p.workTypeText) {
		const structured = provider === 'ashby' ? ASHBY_TYPE[p.workTypeText] : jobTypeFromText(p.workTypeText);
		if (structured) return structured;
	}
	// 来源没有工作类型字段时，只认标题里明确的用工说法（如 "(12 month FTC)"、"(Contract)"、"Intern"）
	return jobTypeFromTitle(p.title);
}

function isFresh(postedAt: string, level: Level, today: string): boolean {
	const maxDays = level === 'Graduate' ? MAX_AGE_DAYS.Graduate : MAX_AGE_DAYS.other;
	const ageDays = (Date.parse(today) - Date.parse(postedAt)) / 86_400_000;
	return ageDays <= maxDays;
}

function parseArgs(argv: string[]): { outDir: string } {
	const outIdx = argv.indexOf('--out');
	const outDir = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.resolve(ROOT, 'src/data/scraped-jobs/ats');
	return { outDir };
}

async function main() {
	const { outDir } = parseArgs(process.argv.slice(2));
	const date = aestDate();
	const config = JSON.parse(fs.readFileSync(path.resolve(ROOT, 'src/config/ats-companies.json'), 'utf-8')) as {
		companies: AtsCompany[];
	};

	const jobs: AtsJob[] = [];
	const seen = new Set<string>();
	let staleDropped = 0;
	let noLocationDropped = 0;

	for (const c of config.companies) {
		let postings: RawPosting[];
		try {
			postings = await FETCHERS[c.provider](c.slug);
		} catch (e) {
			console.log(`  ⚠️  ${c.provider}/${c.slug} failed: ${String(e).slice(0, 120)}`);
			await sleep(REQUEST_GAP_MS);
			continue;
		}
		await sleep(REQUEST_GAP_MS);

		let kept = 0;
		for (const p of postings) {
			if (!p.isAu || !p.title) continue;
			const category = classifyCategory(p.title);
			if (!category) continue;
			// sync requires a location; a board that marks the job AU by country or office alone may give none
			if (!p.location) {
				noLocationDropped++;
				continue;
			}
			const jobType = resolveJobType(c.provider, p);
			const level = classifyLevel(p.title, jobType);
			if (!isFresh(p.postedAt, level, date)) {
				staleDropped++;
				continue;
			}
			// 后端按 (company, title) upsert：同一岗位多个澳洲城市只收第一条
			const key = `${c.company}||${p.title}`;
			if (seen.has(key)) continue;
			seen.add(key);

			let payText = p.payText;
			if (c.provider === 'greenhouse') {
				payText = await fetchGreenhousePay(c.slug, (p as RawPosting & { ghJobId: number }).ghJobId).catch(
					e => {
						console.log(`  ⚠️  greenhouse pay ${c.slug}: ${String(e).slice(0, 80)}`);
						return undefined;
					}
				);
				await sleep(REQUEST_GAP_MS);
			}
			const hoursText = hoursFromText(p.workTypeText, payText, p.hoursSource);

			jobs.push({
				title: p.title,
				company: c.company,
				location: p.location,
				market: 'AU',
				category,
				level,
				postedAt: p.postedAt,
				applyUrl: p.applyUrl,
				// SmartRecruiters list has no description; snippet then states only what the board lists
				snippet: (p.description || `${p.title} · ${c.company} · ${p.location}`).slice(0, 300),
				description: p.description,
				sourcePlatform: c.provider,
				...(jobType ? { jobType } : {}),
				...(payText ? { payText } : {}),
				...(hoursText ? { hoursText } : {})
			});
			kept++;
		}
		console.log(`  ${c.provider}/${c.slug}: ${postings.length} postings → ${kept} AU IT/AI/Data`);
	}

	// newest first, then cap to what sync accepts
	jobs.sort((a, b) => b.postedAt.localeCompare(a.postedAt));
	const capDropped = Math.max(0, jobs.length - MAX_ATS_JOBS_PER_DAY);
	jobs.splice(MAX_ATS_JOBS_PER_DAY);

	const file = {
		date,
		generatedAt: new Date().toISOString(),
		jobScope: 'AU IT/AI/Data roles from public company job-board APIs (Lever / Greenhouse / Ashby / SmartRecruiters)',
		sources: [...new Set(config.companies.map(c => c.provider))],
		jobs
	};
	fs.mkdirSync(outDir, { recursive: true });
	const fp = path.join(outDir, `${date}.json`);
	fs.writeFileSync(fp, JSON.stringify(file, null, 2));
	console.log(
		`✅ ${jobs.length} jobs → ${fp} (dropped ${staleDropped} older than the backend retention window, ` +
			`${noLocationDropped} with no location, ${capDropped} over the ${MAX_ATS_JOBS_PER_DAY}-job cap)`
	);

	const count = (pick: (j: AtsJob) => string) =>
		jobs.reduce<Record<string, number>>((acc, j) => ({ ...acc, [pick(j)]: (acc[pick(j)] ?? 0) + 1 }), {});
	console.log('  jobType:', JSON.stringify(count(j => j.jobType ?? '(not stated)')));
	console.log('  category:', JSON.stringify(count(j => j.category)));
	console.log('  level:', JSON.stringify(count(j => j.level)));
	console.log('  with payText:', jobs.filter(j => j.payText).length, ' with hoursText:', jobs.filter(j => j.hoursText).length);
}

if (import.meta.main) {
	main().catch(e => {
		console.error(e);
		process.exit(1);
	});
}
