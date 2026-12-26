"use client";

import { useEffect, useMemo, useRef, useState } from "react";

type Timeframe = "day" | "week" | "month";
type Candle = [date: string, open: number, high: number, low: number, close: number, volume: number];

const FRAMES: { key: Timeframe; label: string; unit: string }[] = [
  { key: "day", label: "일봉", unit: "일" },
  { key: "week", label: "주봉", unit: "주" },
  { key: "month", label: "월봉", unit: "개월" },
];
const AVERAGES = [{ span: 20, className: "ma-short" }, { span: 60, className: "ma-long" }];
const PRICE_H = 280;
const VOLUME_H = 64;
const GAP = 22;
const TOP = 12;
const MIN_COUNT = 20;
const AXIS_W = 66;
const HEIGHT = TOP + PRICE_H + GAP + VOLUME_H + 26;

const won = (value: number) => Math.round(value).toLocaleString("ko-KR");
const dotted = (date: string) => `${date.slice(0, 4)}.${date.slice(4, 6)}.${date.slice(6)}`;
const volumeText = (value: number) => value >= 1e8 ? `${(value / 1e8).toFixed(1)}억` : value >= 1e4 ? `${Math.round(value / 1e4).toLocaleString("ko-KR")}만` : value.toLocaleString("ko-KR");
const tone = (candle: Candle) => candle[4] > candle[1] ? "up" : candle[4] < candle[1] ? "down" : "flat";

function niceTicks(min: number, max: number) {
  const rough = (max - min) / 4 || 1;
  const base = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * base).find((n) => n >= rough) ?? base * 10;
  const ticks = [];
  for (let value = Math.ceil(min / step) * step; value <= max; value += step) ticks.push(value);
  return ticks;
}

export function StockChart({ code, name }: { code: string; name: string }) {
  const [frame, setFrame] = useState<Timeframe>("day");
  const [loaded, setLoaded] = useState<{ key: string; candles: Candle[] | null }>({ key: "", candles: null });
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [zoom, setZoom] = useState<number | null>(null); // 화면에 보일 봉 개수. null이면 화면 폭에 맞춘 기본값
  const [offset, setOffset] = useState(0); // 최신 봉에서 과거로 밀린 봉 개수
  const pointers = useRef(new Map<number, number>());
  const gesture = useRef<{ x: number; offset: number; time: number; mode: "pan" | "read" | "pinch" | null; gap: number; count: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const key = `${code}-${frame}`;

  useEffect(() => {
    const controller = new AbortController();
    setHover(null);
    setZoom(null);
    setOffset(0);
    fetch(`/api/chart?code=${code}&tf=${frame}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ candles: Candle[] }> : Promise.reject(new Error("chart")))
      .then((data) => setLoaded({ key, candles: data.candles }))
      .catch(() => { if (!controller.signal.aborted) setLoaded({ key, candles: null }); });
    return () => controller.abort();
  }, [code, frame, key]);

  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const ready = loaded.key === key;
  const candles = ready ? loaded.candles : null;
  const plotW = Math.max(0, width - AXIS_W);

  const view = useMemo(() => {
    if (!candles || plotW <= 0) return null;
    const maxCount = Math.min(candles.length, Math.max(MIN_COUNT, Math.floor(plotW / 3)));
    const minCount = Math.min(MIN_COUNT, maxCount);
    const count = Math.max(minCount, Math.min(maxCount, zoom ?? Math.max(30, Math.min(120, Math.floor(plotW / 6)))));
    const maxOffset = candles.length - count;
    const moved = Math.min(offset, maxOffset);
    const from = maxOffset - moved;
    const shown = candles.slice(from, from + count);
    const averages = AVERAGES.map(({ span, className }) => ({
      span, className,
      values: shown.map((_, i) => {
        const end = from + i + 1;
        return end < span ? null : candles.slice(end - span, end).reduce((sum, c) => sum + c[4], 0) / span;
      }),
    }));
    const lines = averages.flatMap((a) => a.values).filter((v) => v !== null);
    const low = Math.min(...shown.map((c) => c[3]), ...lines);
    const high = Math.max(...shown.map((c) => c[2]), ...lines);
    const pad = (high - low || high || 1) * 0.05;
    const min = Math.max(0, low - pad);
    const max = high + pad;
    const slot = plotW / count;
    const maxVolume = Math.max(...shown.map((c) => c[5]), 1);
    const x = (i: number) => slot * (i + 0.5);
    const y = (value: number) => TOP + (1 - (value - min) / (max - min)) * PRICE_H;
    const volumeY = (value: number) => HEIGHT - 26 - (value / maxVolume) * VOLUME_H;
    const labels: { i: number; text: string }[] = [];
    let lastX = -Infinity;
    shown.forEach((c, i) => {
      const part = frame !== "month" ? c[0].slice(0, 6) : c[0].slice(0, 4);
      const before = i ? (frame !== "month" ? shown[i - 1][0].slice(0, 6) : shown[i - 1][0].slice(0, 4)) : part;
      if (part !== before && x(i) - lastX > 46 && x(i) > 18 && x(i) < plotW - 18) {
        labels.push({ i, text: frame !== "month" ? (c[0].slice(4, 6) === "01" ? c[0].slice(0, 4) : `${Number(c[0].slice(4, 6))}월`) : c[0].slice(0, 4) });
        lastX = x(i);
      }
    });
    return { shown, averages, ticks: niceTicks(min, max), slot, x, y, volumeY, labels, count, minCount, maxCount, moved, maxOffset, before: candles[from - 1] };
  }, [candles, plotW, frame, zoom, offset]);

  const active = view ? Math.min(hover ?? view.count - 1, view.count - 1) : 0;
  const current = view?.shown[active];
  const previous = view ? (active ? view.shown[active - 1] : view.before) : undefined;
  const change = current && previous ? current[4] - previous[4] : null;
  const changeTone = !change ? "flat" : change > 0 ? "up" : "down";
  const unit = FRAMES.find((item) => item.key === frame)!.unit;

  const clampOffset = (value: number) => Math.max(0, Math.min(view?.maxOffset ?? 0, value));

  function move(bars: number) {
    if (!view) return;
    setHover(null);
    setOffset(clampOffset(view.moved + bars));
  }

  // 확대·축소해도 화면 가운데 봉이 그 자리에 있게 한다. 최신 화면에서는 최신 봉에 붙여 둔다.
  function resize(target: number) {
    if (!view || !candles) return;
    const next = Math.max(view.minCount, Math.min(view.maxCount, Math.round(target)));
    const shift = view.moved ? Math.round((view.count - next) / 2) : 0;
    setHover(null);
    setZoom(next);
    setOffset(Math.max(0, Math.min(candles.length - next, view.moved + shift)));
  }

  function pick(event: React.PointerEvent<SVGSVGElement>) {
    if (!view) return;
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    setHover(Math.max(0, Math.min(view.count - 1, Math.floor(x / view.slot))));
  }

  const pinchGap = () => { const [a, b] = [...pointers.current.values()]; return Math.max(20, Math.abs(a - b)); };

  function press(event: React.PointerEvent<SVGSVGElement>) {
    if (!view || (event.pointerType === "mouse" && event.button !== 0)) return;
    pointers.current.set(event.pointerId, event.clientX);
    event.currentTarget.setPointerCapture(event.pointerId);
    const pinch = pointers.current.size === 2;
    gesture.current = { x: event.clientX, offset: view.moved, time: event.timeStamp, mode: pinch ? "pinch" : null, gap: pinch ? pinchGap() : 0, count: view.count };
    if (pinch) setHover(null); else pick(event);
  }

  // 바로 밀면 기간 이동, 잠깐 누르고 있다가 움직이면 날짜별 시세 읽기, 두 손가락은 확대·축소
  function drag(event: React.PointerEvent<SVGSVGElement>) {
    const g = gesture.current;
    if (!view) return;
    if (!g || !pointers.current.has(event.pointerId)) { if (event.pointerType === "mouse") pick(event); return; }
    pointers.current.set(event.pointerId, event.clientX);
    if (g.mode === "pinch") { if (pointers.current.size === 2) resize(g.count * g.gap / pinchGap()); return; }
    const distance = event.clientX - g.x;
    if (!g.mode && Math.abs(distance) > 6) g.mode = event.pointerType !== "mouse" && event.timeStamp - g.time > 350 ? "read" : "pan";
    if (g.mode === "pan") { setHover(null); setOffset(clampOffset(g.offset + Math.round(distance / view.slot))); }
    if (g.mode === "read") pick(event);
  }

  function release(event: React.PointerEvent<SVGSVGElement>) {
    pointers.current.delete(event.pointerId);
    // 두 손가락 중 하나만 뗐을 때 남은 손가락이 화면을 튀게 하지 않도록 둘 다 뗄 때까지 기다린다
    if (!pointers.current.size) gesture.current = null;
  }

  function step(event: React.KeyboardEvent) {
    if (!view || !["ArrowLeft", "ArrowRight", "Escape", "+", "=", "-"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Escape") return setHover(null);
    if (event.key === "-") return resize(view.count * 1.4);
    if (event.key === "+" || event.key === "=") return resize(view.count / 1.4);
    const next = active + (event.key === "ArrowLeft" ? -1 : 1);
    if (next < 0) setOffset(clampOffset(view.moved + 1));
    else if (next >= view.count) setOffset(clampOffset(view.moved - 1));
    setHover(Math.max(0, Math.min(view.count - 1, next)));
  }

  return (
    <section className="chart-panel" aria-labelledby="chart-title">
      <header className="chart-heading">
        <div>
          <p className="eyebrow">PRICE CHART</p>
          <h3 id="chart-title">{name} 주가 차트</h3>
        </div>
        <div className="chart-frames" role="group" aria-label="차트 기간">
          {FRAMES.map((item) => <button key={item.key} aria-pressed={frame === item.key} className={frame === item.key ? "active" : ""} onClick={() => setFrame(item.key)}>{item.label}</button>)}
        </div>
      </header>

      <div className="chart-content">
        {view && current && <>
          <div className="chart-readout">
            <span>{dotted(current[0])}</span>
            <strong>{won(current[4])}원</strong>
            {change !== null && previous && <em className={changeTone}>{change > 0 ? "▲" : change < 0 ? "▼" : "–"} {won(Math.abs(change))} ({change > 0 ? "+" : ""}{(change / previous[4] * 100).toFixed(2)}%)</em>}
            <small>시 {won(current[1])}</small><small>고 {won(current[2])}</small><small>저 {won(current[3])}</small><small>거래량 {volumeText(current[5])}</small>
          </div>
          <div className="chart-legend">
            {view.averages.map((a) => a.values[active] !== null && <span key={a.span}><i className={a.className} />{a.span}{unit} 이동평균 {won(a.values[active]!)}</span>)}
          </div>
        </>}

        <div className="chart-box" ref={box} style={{ minHeight: HEIGHT }}>
          {!ready && <p className="chart-message">차트를 불러오는 중입니다.</p>}
          {ready && !candles && (
            <figure className="chart-fallback">
              {/* 자료 조회가 막히면 네이버가 제공하는 차트 그림으로 대신한다 */}
              <img src={`https://ssl.pstatic.net/imgfinance/chart/item/candle/${frame}/${code}.png`} alt={`${name} ${FRAMES.find((item) => item.key === frame)!.label} 차트 (네이버 증권)`} />
              <figcaption>자료를 불러오지 못해 네이버 증권 차트 그림을 표시합니다.</figcaption>
            </figure>
          )}
          {view && (
            <svg width={width} height={HEIGHT} role="img" tabIndex={0} aria-label={`${name} 최근 ${view.count}${unit} 캔들 차트. 좌우 화살표 키로 날짜를 옮기고 +와 - 키로 확대·축소할 수 있습니다.`}
              onPointerDown={press} onPointerMove={drag} onPointerUp={release} onPointerCancel={release} onPointerLeave={(event) => event.pointerType === "mouse" && setHover(null)} onKeyDown={step} onBlur={() => setHover(null)}>
              {view.ticks.map((tick) => <g key={tick}><line className="chart-grid" x1={0} x2={plotW} y1={view.y(tick)} y2={view.y(tick)} /><text className="chart-tick" x={plotW + 8} y={view.y(tick) + 4}>{won(tick)}</text></g>)}
              {view.labels.map((label) => <text key={label.i} className="chart-tick" x={view.x(label.i)} y={HEIGHT - 6} textAnchor="middle">{label.text}</text>)}
              <text className="chart-tick" x={plotW + 8} y={HEIGHT - 26 - VOLUME_H + 8}>거래량</text>
              <line className="chart-grid" x1={0} x2={plotW} y1={HEIGHT - 26} y2={HEIGHT - 26} />
              {view.shown.map((c, i) => {
                const body = Math.max(1, Math.min(12, view.slot - 2));
                const top = view.y(Math.max(c[1], c[4]));
                const left = view.x(i) - body / 2;
                return (
                  <g key={c[0]} className={`candle ${tone(c)}`}>
                    <line x1={view.x(i)} x2={view.x(i)} y1={view.y(c[2])} y2={view.y(c[3])} />
                    <rect x={left} width={body} y={top} height={Math.max(1, view.y(Math.min(c[1], c[4])) - top)} />
                    <rect className="volume" x={left} width={body} y={view.volumeY(c[5])} height={HEIGHT - 26 - view.volumeY(c[5])} />
                  </g>
                );
              })}
              {view.averages.map((a) => <polyline key={a.span} className={a.className} points={a.values.flatMap((v, i) => v === null ? [] : [`${view.x(i).toFixed(1)},${view.y(v).toFixed(1)}`]).join(" ")} />)}
              {hover !== null && <g className="chart-cross">
                <line x1={view.x(active)} x2={view.x(active)} y1={TOP} y2={HEIGHT - 26} />
                <line x1={0} x2={plotW} y1={view.y(current![4])} y2={view.y(current![4])} />
                <rect x={plotW + 2} y={view.y(current![4]) - 10} width={AXIS_W - 2} height={20} /><text x={plotW + 8} y={view.y(current![4]) + 4}>{won(current![4])}</text>
              </g>}
            </svg>
          )}
        </div>

        {view && <div className="chart-controls">
          <div role="group" aria-label="기간 이동">
            <button onClick={() => move(Math.ceil(view.count * 0.7))} disabled={view.moved >= view.maxOffset}>◀ 과거</button>
            <button onClick={() => move(-Math.ceil(view.count * 0.7))} disabled={!view.moved}>최근 ▶</button>
            <button onClick={() => move(-view.moved)} disabled={!view.moved}>오늘로</button>
          </div>
          <span>{dotted(view.shown[0][0])} ~ {dotted(view.shown[view.count - 1][0])}</span>
          <div role="group" aria-label="확대·축소">
            <button aria-label="축소, 더 긴 기간 보기" onClick={() => resize(view.count * 1.4)} disabled={view.count >= view.maxCount}>−</button>
            <button aria-label="확대, 더 짧은 기간 보기" onClick={() => resize(view.count / 1.4)} disabled={view.count <= view.minCount}>+</button>
          </div>
          <p>차트를 옆으로 밀면 지난 기간을 볼 수 있습니다. 한 번 누르면 그날 시세가 나옵니다.</p>
        </div>}

        {candles && <details className="chart-table"><summary>최근 10개 시세 표로 보기</summary><div><table>
          <thead><tr><th>날짜</th><th>시가</th><th>고가</th><th>저가</th><th>종가</th><th>거래량</th></tr></thead>
          <tbody>{candles.slice(-10).reverse().map((c) => <tr key={c[0]}><td>{dotted(c[0])}</td>{[1, 2, 3, 4].map((n) => <td key={n}>{won(c[n] as number)}</td>)}<td>{volumeText(c[5])}</td></tr>)}</tbody>
        </table></div></details>}
      </div>

      <footer className="chart-source">
        <p>자료: 네이버 증권 · 장중에는 몇 분 늦을 수 있습니다. 빨강 상승, 파랑 하락</p>
        <div><a href={`https://m.stock.naver.com/domestic/stock/${code}/total`} target="_blank" rel="noreferrer">네이버 증권 ↗</a><a href={`https://finance.daum.net/quotes/A${code}`} target="_blank" rel="noreferrer">다음 금융 ↗</a></div>
      </footer>
    </section>
  );
}
