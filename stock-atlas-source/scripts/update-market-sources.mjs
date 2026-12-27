import { readFile, writeFile } from "node:fs/promises";

const kstDate = (time) => new Date(time + 9 * 3600_000).toISOString().slice(0, 10);
const UPDATED_AT = kstDate(Date.now());
const REPORT_SINCE = kstDate(Date.now() - 365 * 86400_000); // 1년 넘은 리포트는 목표주가가 낡아 싣지 않는다
const REPORT_COUNT = 5;
const RESEARCH_URL = "https://finance.naver.com/research/company_list.naver"; // 화면의 "리포트 목록" 링크용
const API = "https://m.stock.naver.com/api";

async function fetchWithRetry(url, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          accept: "text/html,application/json",
          "user-agent": "Mozilla/5.0 (compatible; GrowthAtlas/1.0)",
        },
      });
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      return response;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  throw lastError;
}

async function parallelMap(items, limit, mapper) {
  const output = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        output[index] = await mapper(items[index], index);
      } catch (error) {
        output[index] = { ...items[index], error: String(error) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return output;
}

function decodeEntities(value = "") {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/<[^>]+>/g, "")
    .trim();
}

const toNumber = (value) => Number(String(value ?? "").replaceAll(",", "")) || null;

// 종목별 최근 증권사 리포트. 이미 받아 둔 리포트는 다시 받지 않고 이전 값을 쓴다.
async function collectReports(code, previous) {
  const list = await (await fetchWithRetry(`${API}/research/stock/${code}?pageSize=${REPORT_COUNT}&page=1`)).json();
  const known = new Map((previous ?? []).map((report) => [report.url, report]));
  return Promise.all(list.filter((item) => item.writeDate >= REPORT_SINCE).slice(0, REPORT_COUNT).map(async (item) => {
    const url = `https://m.stock.naver.com/research/company/${item.researchId}`;
    if (known.has(url)) return known.get(url);
    const { researchContent: detail } = await (await fetchWithRetry(`${API}/research/company/${item.researchId}`)).json();
    return {
      title: decodeEntities(item.title),
      broker: item.brokerName,
      date: item.writeDate,
      url,
      pdfUrl: detail.attachUrl || null,
      opinion: /^(없음|N\/?R|Not ?Rated)?$/i.test(detail.opinion?.trim() ?? "") ? null : detail.opinion.trim(),
      goalPrice: toNumber(detail.goalPrice),
      priceAtWrite: toNumber(detail.priceAtWriteDate),
    };
  }));
}

async function collectConsensus(code) {
  const { consensusInfo: info } = await (await fetchWithRetry(`${API}/stock/${code}/integration`)).json();
  const targetPrice = toNumber(info?.priceTargetMean);
  return targetPrice ? { targetPrice, date: info.createDate } : null;
}

function newsScore(article, company) {
  const title = decodeEntities(article.title);
  let score = 0;
  if (title.replaceAll(" ", "").includes(company.replaceAll(" ", ""))) score += 10;
  if (/실적|수주|계약|증설|양산|승인|허가|임상|출시|공급|매출|영업이익|투자|HBM|AI|로봇|원전|ESS/.test(title)) score += 4;
  if (/코스피|코스닥|증시|ETF|외국인|개미|장중|특징주|급등|급락/.test(title) && !title.includes(company)) score -= 5;
  return score;
}

function pickNews(payload, company) {
  const articles = payload.flatMap((group) => group.items ?? []);
  const ranked = articles
    .map((article, index) => ({ article, index, score: newsScore(article, company) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const article = ranked[0]?.article;
  if (!article) return null;
  return {
    title: decodeEntities(article.title),
    office: article.officeName,
    date: article.datetime?.slice(0, 8) ?? "",
    url: `https://n.news.naver.com/mnews/article/${article.officeId}/${article.articleId}`,
  };
}

const companyList = JSON.parse(await readFile(new URL("../../data/companies.json", import.meta.url), "utf8")).companies;
const uniqueCompanies = [...new Map(companyList.map((item) => [item.name, { company: item.name, code: item.stock_code }])).values()];

const OUTPUT_URL = new URL("../app/market-sources.ts", import.meta.url);
const previousSource = await readFile(OUTPUT_URL, "utf8").catch(() => "");
const previousJson = previousSource.match(/marketSourcesByStock[^=]*= (\{[\s\S]*\});/)?.[1];
const previousRecords = previousJson ? JSON.parse(previousJson) : {};

const errors = [];
const results = await parallelMap(uniqueCompanies, 12, async ({ company, code }) => {
  const previous = previousRecords[company];
  // 하나가 실패해도 나머지는 갱신하고, 실패한 항목은 이전 값을 그대로 둔다
  const keep = (label, fallback) => (error) => { errors.push(`${company} ${label}: ${error}`); return fallback; };
  const [reports, consensus, news] = await Promise.all([
    collectReports(code, previous?.reports).catch(keep("리포트", previous?.reports ?? [])),
    collectConsensus(code).catch(keep("목표주가", previous?.consensus ?? null)),
    fetchWithRetry(`${API}/news/stock/${code}?page=1&pageSize=12`).then((response) => response.json())
      .then((payload) => pickNews(payload, company)).catch(keep("뉴스", previous?.news ?? null)),
  ]);
  return {
    company,
    code,
    reports,
    consensus,
    reportListUrl: `${RESEARCH_URL}?searchType=itemCode&itemCode=${code}`,
    news,
    newsListUrl: `https://m.stock.naver.com/domestic/stock/${code}/news`,
  };
});

const records = Object.fromEntries(results.map((record) => [record.company, record]));
const output = `// Generated by scripts/update-market-sources.mjs on ${UPDATED_AT}.\n` +
  `export type BrokerReport = { title: string; broker: string; date: string; url: string; pdfUrl: string | null; opinion: string | null; goalPrice: number | null; priceAtWrite: number | null };\n` +
  `export type StockNews = { title: string; office: string; date: string; url: string };\n` +
  `export type MarketSourceRecord = { company: string; code: string; reports: BrokerReport[]; consensus: { targetPrice: number; date: string } | null; reportListUrl: string; news: StockNews | null; newsListUrl: string };\n\n` +
  `export const marketSourcesByStock: Record<string, MarketSourceRecord> = ${JSON.stringify(records, null, 2)};\n`;

await writeFile(OUTPUT_URL, output);

console.log(JSON.stringify({
  companies: uniqueCompanies.length,
  stocksWithReports: results.filter((item) => item.reports.length).length,
  reports: results.reduce((sum, item) => sum + item.reports.length, 0),
  consensus: results.filter((item) => item.consensus).length,
  news: results.filter((item) => item.news).length,
  errors,
}, null, 2));
