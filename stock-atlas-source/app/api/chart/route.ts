// 네이버 증권의 일·주·월봉을 받아 차트용으로 정리한다.
// 브라우저가 네이버를 직접 부르면 CORS로 막히므로 서버(Worker)가 대신 받아 온다.
const YEARS = { day: 5, week: 20, month: 45 } as const;
type Timeframe = keyof typeof YEARS;

const ymd = (date: Date) => date.toISOString().slice(0, 10).replaceAll("-", "");

function fail(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const code = params.get("code") ?? "";
  const timeframe = params.get("tf") ?? "day";
  if (!/^\d[0-9A-Z]{5}$/.test(code) || !Object.hasOwn(YEARS, timeframe)) return fail("잘못된 요청입니다.", 400);

  const now = new Date(Date.now() + 9 * 3600_000); // KST 날짜
  const start = new Date(now);
  start.setUTCFullYear(start.getUTCFullYear() - YEARS[timeframe as Timeframe]);
  const url = `https://m.stock.naver.com/front-api/external/chart/domestic/info?symbol=${code}&requestType=1&startTime=${ymd(start)}&endTime=${ymd(now)}&timeframe=${timeframe}`;

  let text: string;
  try {
    const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return fail("차트 자료를 받지 못했습니다.", 502);
    text = await response.text();
  } catch {
    return fail("차트 자료를 받지 못했습니다.", 502);
  }

  // 원문은 작은따옴표가 섞인 배열이라 JSON으로 바로 읽을 수 없다: ["20260601", 시가, 고가, 저가, 종가, 거래량, ...]
  const candles = [...text.matchAll(/\["(\d{8})",\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/g)].map((m) => {
    const [open, high, low, close, volume] = m.slice(2, 7).map(Number);
    // 거래정지일은 시가·고가·저가가 0으로 온다
    return open && high && low ? [m[1], open, high, low, close, volume] : [m[1], close, close, close, close, 0];
  });
  if (!candles.length) return fail("차트 자료가 없습니다.", 502);

  return Response.json({ code, timeframe, candles }, { headers: { "Cache-Control": "public, max-age=60, s-maxage=300" } });
}
