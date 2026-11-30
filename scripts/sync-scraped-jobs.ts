#!/usr/bin/env bun
/**
 * Scraped Jobs Sync — push daily AU + CN job feed to jr-academy backend.
 *
 * 由 daily-jobs routine 每天产 src/data/scraped-jobs/{DATE}.json
 * 然后 GH Actions (.github/workflows/scraped-jobs-sync.yml) 触发本脚本。
 *
 * 不绑 bootcamp、不分 tier、不调 AI 分析。纯把 10-30 个 AU+CN 岗位 POST 到
 * /admin-cms/jobs/scraped-jobs/bulk 让后端 upsert 进 Job 集合（isAutoScraped=true）。
 * Level 全档（Graduate / Junior / Mid / Senior），见 docs/prd/SCRAPED_JOBS_TAXONOMY.md。
 *
 * 同一天如果还有 scripts/scrape-ats-jobs.ts 产出的 src/data/scraped-jobs/ats/{DATE}.json
 * （公司公开招聘接口采集），一并同步。两份文件都可带 jobType / payText / hoursText：
 * jobType 只收 JOB_TYPE 合法值（不合法的去掉该字段并告警），payText / hoursText 为来源原文，
 * 超过后端 200 字上限时去掉该字段并告警（不截断）。ATS 文件里的坏行只跳过并告警，
 * ATS 文件整体不可用时跳过它，不影响 routine 文件同步。
 *
 * Usage:
 *   bun run scripts/sync-scraped-jobs.ts                # sync today's file(s)
 *   bun run scripts/sync-scraped-jobs.ts <date>         # sync specific date
 *
 * Env:
 *   JR_SERVICE_API_KEY  (required) — jrak_xxx for /admin-cms/* auth
 *   JR_API              (optional) — defaults to https://api.jiangren.com.au
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = process.env.JR_API || 'https://api.jiangren.com.au';
const TOKEN =
	process.env.JR_SERVICE_API_KEY ||
	process.env.JR_ADMIN_TOKEN ||
	process.env.ADMIN_TOKEN ||
	'';

if (!TOKEN) {
	console.error('::error::JR_SERVICE_API_KEY env var is required.');
	process.exit(1);
}
console.log(`▶ token=${TOKEN.slice(0, 8)}... api=${API}`);

type Level = 'Graduate' | 'Junior' | 'Mid' | 'Senior';
// = jr-academy src/common/constants/job.ts JOB_TYPE（空字符串除外）
type JobType = 'Full-time' | 'Part-time' | 'Casual' | 'Contract' | 'Intern';

interface ScrapedJob {
	title: string;
	company: string;
	location?: string;
	market?: 'AU' | 'CN';
	category?: string;
	level?: Level;
	postedAt?: string;
	applyUrl: string;
	snippet?: string;
	description?: string;
	jobType?: string;
	payText?: string; // pay exactly as written by the source/poster
	hoursText?: string; // hours exactly as written by the source/poster
}

interface ScrapedJobsFile {
	date: string;
	generatedAt?: string;
	jobScope?: string;
	sources?: string[];
	jobs: ScrapedJob[];
}

const VALID_MARKETS = new Set(['AU', 'CN']);
const VALID_CATEGORIES = new Set([
	'AI Engineer',
	'ML Engineer',
	'MLOps / AI Infra',
	'AI Product / PM',
	'Business Analyst',
	'Data Scientist',
	'Data Engineer'
]);
const VALID_LEVELS = new Set<Level>(['Graduate', 'Junior', 'Mid', 'Senior']);
const VALID_JOB_TYPES = new Set<string>(['Full-time', 'Part-time', 'Casual', 'Contract', 'Intern']);
const MAX_JOBS_PER_DAY = 50; // daily-jobs routine file
const MAX_ATS_JOBS_PER_DAY = 200; // public ATS collector file
// = jr-academy admin-jobs.controller.ts bulk endpoint MAX_SOURCE_TEXT: a longer payText /
// hoursText makes the backend reject the whole chunk with 400, so drop the field here.
// Never truncate — a cut-off pay figure is no longer the text as written.
const MAX_SOURCE_TEXT = 200;

/** Why one job cannot be synced; null when it is valid. */
function jobProblem(job: ScrapedJob): string | null {
	if (!job.title || !job.company || !job.location || !job.applyUrl) {
		return 'requires title, company, location, applyUrl';
	}
	if (!job.market || !VALID_MARKETS.has(job.market)) return `invalid market "${job.market}"`;
	if (!job.category || !VALID_CATEGORIES.has(job.category)) return `invalid category "${job.category}"`;
	if (!job.level || !VALID_LEVELS.has(job.level)) {
		return `invalid level "${job.level}" (must be Graduate/Junior/Mid/Senior)`;
	}
	if (job.applyUrl.includes('linkedin.com')) return 'LinkedIn URL forbidden';
	return null;
}

/**
 * Routine file (strict): any bad row stops the sync, as before.
 * ATS file (lenient): bad rows are skipped with a warning so one collector row
 * never blocks the routine file; a file-level problem skips the ATS file only.
 */
function validateScrapedJobsFile(file: ScrapedJobsFile, filePath: string, maxJobs: number, strict: boolean) {
	if (!Array.isArray(file.jobs) || file.jobs.length === 0) {
		throw new Error(`${filePath} must contain a non-empty jobs[] array`);
	}
	if (file.jobs.length > maxJobs) {
		throw new Error(`${filePath} has ${file.jobs.length} jobs (cap ${maxJobs}); split or trim first`);
	}

	const valid: ScrapedJob[] = [];
	file.jobs.forEach((job, index) => {
		const problem = jobProblem(job);
		if (!problem) {
			valid.push(job);
			return;
		}
		if (strict) throw new Error(`jobs[${index}] ${problem}`);
		console.log(`  ⚠️  skip ${path.relative(ROOT, filePath)} jobs[${index}] (${problem}): ${job.title} @ ${job.company}`);
	});
	file.jobs = valid;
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

/** Source text within the backend limit; over-long text is dropped (not cut) with a warning. */
function sourceText(field: 'payText' | 'hoursText', value: string | undefined, job: ScrapedJob): string | undefined {
	const text = value?.trim();
	if (!text) return undefined;
	if (text.length > MAX_SOURCE_TEXT) {
		console.log(`  ⚠️  drop ${field} (${text.length} chars > ${MAX_SOURCE_TEXT}): ${job.title} @ ${job.company}`);
		return undefined;
	}
	return text;
}

/** Only the fields the bulk endpoint accepts; an invalid jobType or over-long text is dropped with a warning. */
function toPayload(job: ScrapedJob) {
	let jobType: JobType | undefined;
	if (job.jobType !== undefined) {
		if (VALID_JOB_TYPES.has(job.jobType)) {
			jobType = job.jobType as JobType;
		} else {
			console.log(`  ⚠️  drop invalid jobType "${job.jobType}": ${job.title} @ ${job.company}`);
		}
	}
	const payText = sourceText('payText', job.payText, job);
	const hoursText = sourceText('hoursText', job.hoursText, job);
	return {
		title: job.title,
		company: job.company,
		location: job.location,
		market: job.market,
		category: job.category,
		level: job.level,
		postedAt: job.postedAt,
		applyUrl: job.applyUrl,
		snippet: job.snippet,
		description: job.description,
		...(jobType ? { jobType } : {}),
		...(payText ? { payText } : {}),
		...(hoursText ? { hoursText } : {})
	};
}

/** Reads and validates one day file; null when it does not exist. */
function loadDayFile(filePath: string, maxJobs: number, strict: boolean): ScrapedJobsFile | null {
	if (!fs.existsSync(filePath)) {
		console.log(`No file at ${filePath}`);
		return null;
	}
	const file = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ScrapedJobsFile;
	validateScrapedJobsFile(file, filePath, maxJobs, strict);
	return file;
}

/** The ATS file is optional extra data: if it cannot be used at all, sync the routine file without it. */
function loadAtsDayFile(filePath: string): ScrapedJobsFile | null {
	try {
		return loadDayFile(filePath, MAX_ATS_JOBS_PER_DAY, false);
	} catch (err) {
		console.log(`::warning::skip ATS file ${filePath}: ${String(err).slice(0, 300)}`);
		return null;
	}
}

async function postJSON(endpoint: string, body: unknown): Promise<{ status: number; data: any }> {
	const res = await fetch(`${API}${endpoint}`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${TOKEN}`
		},
		body: JSON.stringify(body)
	});
	const text = await res.text();
	let data: any = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = { raw: text };
	}
	return { status: res.status, data };
}

async function main() {
	const date = process.argv[2] || aestDate();
	const files = [
		loadDayFile(path.resolve(ROOT, 'src/data/scraped-jobs', `${date}.json`), MAX_JOBS_PER_DAY, true),
		loadAtsDayFile(path.resolve(ROOT, 'src/data/scraped-jobs/ats', `${date}.json`))
	].filter((f): f is ScrapedJobsFile => f !== null && f.jobs.length > 0);

	if (files.length === 0) {
		console.log(`Nothing to sync for ${date}, exit 0`);
		process.exit(0);
	}

	// Pre-filter: drop any LinkedIn URLs (defense in depth — routine should already filter)
	const cleanJobs = files
		.flatMap(f => f.jobs)
		.filter(j => {
			if (!j.applyUrl || j.applyUrl.includes('linkedin.com')) {
				console.log(`  ⏭️  skip (LinkedIn or no url): ${j.title} @ ${j.company}`);
				return false;
			}
			return true;
		})
		.map(toPayload);

	console.log(`▶ Syncing ${cleanJobs.length} jobs from ${date} to ${API}`);

	// POST in chunks of 25 to stay under endpoint cap (50)
	const CHUNK = 25;
	let totalCreated = 0;
	let totalUpdated = 0;
	let totalSuperseded = 0;
	let totalCompanies = 0;
	let allOk = true;

	for (let i = 0; i < cleanJobs.length; i += CHUNK) {
		const batch = cleanJobs.slice(i, i + CHUNK);
		console.log(`  chunk ${i / CHUNK + 1}: ${batch.length} jobs`);

		const resp = await postJSON('/admin-cms/jobs/scraped-jobs/bulk', {
			date,
			jobs: batch,
			supersedeOlder: i === 0 // only on first chunk
		});

		if (resp.status === 200 || resp.status === 201) {
			const d = resp.data?.data || {};
			totalCreated += d.created || 0;
			totalUpdated += d.updated || 0;
			totalSuperseded += d.superseded || 0;
			totalCompanies += d.companiesCreated || 0;
			console.log(
				`    ✅ created=${d.created} updated=${d.updated} superseded=${d.superseded}`
			);
		} else {
			console.error(`    ❌ HTTP ${resp.status}: ${JSON.stringify(resp.data).slice(0, 500)}`);
			allOk = false;
		}
	}

	console.log(`\n=== Sync complete ===`);
	console.log(
		`Total: created=${totalCreated} updated=${totalUpdated} superseded=${totalSuperseded} companies=${totalCompanies}`
	);

	if (!allOk) {
		console.error('❌ Some chunks failed');
		process.exit(1);
	}
}

main().catch(err => {
	console.error('Unhandled error:', err);
	process.exit(1);
});
