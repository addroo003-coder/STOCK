#!/usr/bin/env python3
"""
기업분석 "AI 작성" 메모 도구.

데이터 구조
  data/ai_notes/*.txt      해석 문장 원본 (Claude 예약 작업이 매주 고침. 형식은 docs/ai-analysis-guide.md)
  data/ai_metrics.json     실적·주가·목표주가 문단 (refresh 가 평일마다 자동 갱신)

명령
  refresh [--force]   숫자 갱신. 마지막 평일 16:30(KST) 이후 이미 갱신했으면 건너뜀 (GitHub Actions 용)
  review [--max N]    다시 써야 할 종목을 골라 자료와 함께 출력 (예약 작업용)
  show 종목 [종목..]  특정 종목의 자료 출력
  stamp 종목 [종목..] 고친 종목에 작성일·기준 실적·기준 주가를 기록
  check               메모 형식 검사. 문제가 있으면 종료 코드 1
"""
import argparse
import html
import json
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NOTES_DIR = ROOT / "data" / "ai_notes"
METRICS_PATH = ROOT / "data" / "ai_metrics.json"
COMPANIES_PATH = ROOT / "data" / "companies.json"
API = "https://m.stock.naver.com"
KST = timezone(timedelta(hours=9))
DIRECTIONS = ("긍정", "중립", "부정")
# I 소개 / P 핵심 / M 모멘텀 / R 리스크 / C 확인할 것 / Z 정리 / S 참고자료 / D 작성일 / B 기준(분기|주가)
REQUIRED = "IPMRCZD"
KEYS = "IPMRCZSDB"


def companies() -> dict:
    data = json.loads(COMPANIES_PATH.read_text(encoding="utf-8"))["companies"]
    return {c["name"]: c for c in data}


def load_metrics() -> dict:
    if METRICS_PATH.exists():
        return json.loads(METRICS_PATH.read_text(encoding="utf-8"))
    return {"refreshed_at": "", "stocks": {}}


# ---------- 메모 읽기 ----------

def parse_notes(names) -> tuple[list, list]:
    """(정상 메모 목록, 문제 목록). 형식이 틀린 메모는 건너뛰어 사이트 갱신이 멈추지 않게 한다."""
    notes, problems, seen = [], [], set()
    for path in sorted(NOTES_DIR.glob("*.txt")):
        for block in re.split(r"^@", path.read_text(encoding="utf-8"), flags=re.M)[1:]:
            head, *lines = [l.strip() for l in block.strip().split("\n") if l.strip()]
            parts = head.split("|", 2)
            name = parts[0]
            errors = []
            if len(parts) != 3 or parts[1] not in DIRECTIONS or not parts[2]:
                errors.append("첫 줄은 @종목명|긍정/중립/부정|제목 형식이어야 합니다")
            if name not in names:
                errors.append("companies.json 에 없는 종목명입니다")
            if name in seen:
                errors.append("같은 종목이 두 번 있습니다")
            fields = {k: [] for k in KEYS}
            for line in lines:
                if len(line) > 2 and line[0] in KEYS and line[1] == " ":
                    fields[line[0]].append(line[2:])
                else:
                    errors.append(f"알 수 없는 줄: {line[:40]}")
            missing = [k for k in REQUIRED if not fields[k]]
            if missing:
                errors.append(f"빠진 항목: {', '.join(missing)}")
            if len(fields["P"]) > 5:
                errors.append("P 는 5줄까지입니다")
            if fields["D"] and not re.fullmatch(r"\d{4}-\d\d-\d\d", fields["D"][0]):
                errors.append("D 는 YYYY-MM-DD 형식이어야 합니다")
            if errors:
                problems.append(f"{path.name} / {name}: " + "; ".join(errors))
                continue
            seen.add(name)
            notes.append({"company": name, "direction": parts[1], "title": parts[2], "fields": fields, "path": path})
    return notes, problems


def site_items() -> list:
    """build_company_analysis.py 가 쓰는 형태로 메모와 숫자를 합친다."""
    if not NOTES_DIR.exists():
        return []
    co = companies()
    notes, problems = parse_notes(co)
    for p in problems:
        print(f"::warning::AI 메모 형식 오류로 건너뜀 - {p}")
    stocks = load_metrics()["stocks"]
    items = []
    for n in notes:
        f = n["fields"]
        code = co[n["company"]]["stock_code"]
        bullets = lambda rows: "\n".join("- " + r for r in rows)
        body = [" ".join(f["I"])]
        if stocks.get(code, {}).get("text"):
            body.append("■ 실적·밸류에이션\n" + stocks[code]["text"])
        body += [
            "■ 핵심 포인트\n" + "\n".join("①②③④⑤"[i] + " " + p for i, p in enumerate(f["P"])),
            "■ 기대 모멘텀\n" + bullets(f["M"]),
            "■ 리스크\n" + bullets(f["R"]),
            "■ 확인할 것\n" + bullets(f["C"]),
            "■ 정리\n" + " ".join(f["Z"]),
        ]
        if f["S"]:
            body.append("■ 참고자료\n" + bullets(f["S"]))
        items.append({
            "company": n["company"], "title": n["title"], "body": "\n\n".join(body), "direction": n["direction"],
            "url": f"{API}/domestic/stock/{code}/total", "date": f["D"][0],
        })
    return items


# ---------- 네이버 증권 ----------

def get(path: str):
    for attempt in range(3):
        try:
            req = urllib.request.Request(API + path, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception:
            time.sleep(1 + attempt)
    return None


def num(s):
    try:
        return float(str(s).replace(",", ""))
    except ValueError:
        return None


def won(v) -> str:
    v = round(v)
    sign, v = ("-" if v < 0 else ""), abs(v)
    if v >= 10000:
        return f"{sign}{v // 10000}조" + (f" {v % 10000:,}억원" if v % 10000 else "원")
    return f"{sign}{v:,}억원"


def series(fin) -> list:
    info = (fin or {}).get("financeInfo") or {}
    rows = {r["title"]: r["columns"] for r in info.get("rowList") or []}
    val = lambda title, key: num((rows.get(title, {}).get(key) or {}).get("value") or "")
    return [
        {"key": t["key"], "est": t["isConsensus"] == "Y", "rev": val("매출액", t["key"]), "op": val("영업이익", t["key"])}
        for t in info.get("trTitleList") or []
    ]


def op_text(v) -> str:
    return f"영업손실 {won(-v)}" if v < 0 else f"영업이익 {won(v)}"


def yoy(now, before) -> str:
    if before <= 0:
        return "흑자전환" if now > 0 else "적자 축소" if now > before else "적자 확대" if now < before else "적자 지속"
    return "적자전환" if now < 0 else f"{(now / before - 1) * 100:+.0f}%"


def metric(integ, quarter, annual, basic) -> dict:
    q, out = series(quarter), []
    label = lambda k: f"{k[:4]}년 {int(k[4:]) // 3}분기"
    actual = [x for x in q if not x["est"] and x["rev"] is not None and x["op"] is not None]
    if actual:
        x = actual[-1]
        text = f"{label(x['key'])} 매출 {won(x['rev'])}, {op_text(x['op'])}"
        if x["op"] > 0 and x["rev"] > 0:
            text += f"(영업이익률 {x['op'] / x['rev'] * 100:.1f}%)"
        prev = next((y for y in q if y["key"] == str(int(x["key"]) - 100)), None)
        if prev and prev["rev"] and prev["op"] is not None:
            text += f". 전년 동기 대비 매출 {yoy(x['rev'], prev['rev'])}, 영업이익 {yoy(x['op'], prev['op'])}"
        out.append(text + ".")
    est = [x for x in q if x["est"] and x["rev"] and x["op"] is not None]
    if est:
        out.append(f"{label(est[0]['key'])} 시장 전망(컨센서스)은 매출 {won(est[0]['rev'])}, {op_text(est[0]['op'])}.")
    a = series(annual)
    year_act = [x for x in a if not x["est"] and x["rev"] and x["op"] is not None]
    year_est = [x for x in a if x["est"] and x["rev"] and x["op"] is not None]
    if year_act:
        y = year_act[-1]
        text = f"연간으로는 {y['key'][:4]}년 매출 {won(y['rev'])}, {op_text(y['op'])}"
        if year_est:
            e = year_est[0]
            text += f" → {e['key'][:4]}년 전망 매출 {won(e['rev'])}, {op_text(e['op'])}"
        out.append(text + ".")
    info = {x["key"]: x["value"] for x in integ.get("totalInfos", [])}
    deal = (integ.get("dealTrendInfos") or [{}])[0]
    price = num(deal.get("closePrice") or "")
    high = num(info.get("52주 최고") or "")
    if price:
        d = deal["bizdate"]
        text = f"{int(d[4:6])}/{int(d[6:])} 종가 {price:,.0f}원, 시가총액 {info.get('시총')}원"
        if high:
            text += f", 52주 최고가 대비 {(price / high - 1) * 100:+.0f}%"
        out.append(text + ".")
    est_year = year_est[0]["key"][:4] if year_est else None
    ratios = []
    for name, key in (("PER", "PER"), (f"{est_year}년 예상 PER" if est_year else "예상 PER", "추정PER"), ("PBR", "PBR")):
        v = info.get(key)
        if v and v != "N/A" and not v.startswith("-"):
            ratios.append(f"{name} {v}")
    if ratios:
        out.append(", ".join(ratios) + ".")
    target = num((integ.get("consensusInfo") or {}).get("priceTargetMean") or "")
    if target and price:
        out.append(f"증권사 평균 목표주가 {target:,.0f}원(현재가 대비 {(target / price - 1) * 100:+.0f}%).")
    basic = basic or {}
    status = []
    if (basic.get("tradeStopType") or {}).get("name") not in (None, "TRADING"):
        status.append("거래정지")
    if basic.get("isManagement"):
        status.append("관리종목")
    if status:
        out.insert(0, f"⚠ {'·'.join(status)} 상태입니다.")
    return {
        "text": " ".join(out), "quarter": actual[-1]["key"] if actual else "", "price": price, "target": target,
        "status": status, "name": basic.get("stockName") or "",
    }


def fetch_metric(code: str):
    base = f"/api/stock/{code}/"
    integ, q, a, basic = (get(base + p) for p in ("integration", "finance/quarter", "finance/annual", "basic"))
    # 하나라도 못 받으면 반쪽 문단이 되므로 이전 값을 유지한다
    if not integ or q is None or a is None or not basic:
        return None
    return metric(integ, q, a, basic)


def last_close(now: datetime) -> datetime:
    """가장 최근 평일 16:30(KST)."""
    t = now.replace(hour=16, minute=30, second=0, microsecond=0)
    if t > now:
        t -= timedelta(days=1)
    while t.weekday() >= 5:
        t -= timedelta(days=1)
    return t


def cmd_refresh(args):
    data = load_metrics()
    now = datetime.now(KST)
    if not args.force and data["refreshed_at"] and datetime.fromisoformat(data["refreshed_at"]) >= last_close(now):
        print(f"숫자 갱신 건너뜀 (마지막 갱신 {data['refreshed_at']})")
        return
    co = list(companies().values())
    with ThreadPoolExecutor(6) as ex:
        results = list(ex.map(lambda c: fetch_metric(c["stock_code"]), co))
    failed = [c["name"] for c, r in zip(co, results) if not r]
    for c, r in zip(co, results):
        if r:
            data["stocks"][c["stock_code"]] = r
    if failed:
        print(f"::warning::숫자 갱신 실패 {len(failed)}종목 (이전 값 유지): {', '.join(failed[:20])}")
    if len(failed) <= len(co) * 0.1:  # 많이 실패했으면 다음 실행에서 다시 시도
        data["refreshed_at"] = now.isoformat(timespec="seconds")
    METRICS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"숫자 갱신 {len(co) - len(failed)}/{len(co)}종목")


# ---------- 다시 쓸 종목 고르기 ----------

MAJOR = re.compile(r"공급계약|유상증자|전환사채|신주인수권부사채|합병|분할|감자|회생|거래정지|상장폐지|관리종목|최대주주 ?변경|"
                   r"타법인|영업양수|영업양도|소송|품목허가|임상|기술이전|특허|횡령|배임|투자판단|주식소각")


def disclosures(code: str) -> list:
    rows = get(f"/api/stock/{code}/disclosure?pageSize=30&page=1") or []
    return [(r["datetime"][:10], r["title"]) for r in rows]


def reasons(note, m, discs) -> list:
    """(점수, 이유) 목록"""
    out = []
    quarter, price = ((note["fields"]["B"] or ["|"])[0].split("|") + [""])[:2]
    if m.get("status") and "거래정지" not in note["title"] + " ".join(note["fields"]["P"]):
        out.append((100, "·".join(m["status"])))
    if m.get("quarter", "") > quarter:
        out.append((60, f"새 분기 실적 {m['quarter']}"))
    base = num(price)
    if base and m.get("price"):
        move = (m["price"] / base - 1) * 100
        if abs(move) >= 20:
            out.append((min(50, abs(move)), f"작성 후 주가 {move:+.0f}%"))
    major = [t for d, t in discs if d > note["fields"]["D"][0] and MAJOR.search(t)]
    if major:
        out.append((20 + 5 * min(len(major), 4), f"주요 공시 {len(major)}건"))
    age = (datetime.now(KST).date() - datetime.strptime(note["fields"]["D"][0], "%Y-%m-%d").date()).days
    if age >= 90:
        out.append((25, f"작성 후 {age}일 지남"))
    return out


def dossier(note, company, m, discs):
    code = company["stock_code"]
    f = note["fields"]
    since = f["D"][0]
    print(f"\n{'=' * 8} {note['company']} ({code}) | 파일 {note['path'].name} | 작성일 {since}")
    print("[현재 숫자]", m.get("text", "없음"))
    print(f"[현재 메모] {note['direction']} | {note['title']}")
    for k in "IPMRCZ":
        for line in f[k]:
            print(f"  {k} {line}")
    print("[작성일 이후 공시]")
    for d, t in [x for x in discs if x[0] >= since][:12]:
        print(f"  {d} {t}")
    print("[증권사 리포트]")
    for r in (get(f"/api/research/stock/{code}?pageSize=3") or [])[:3]:
        text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html.unescape(r.get("previewContent") or "")))
        print(f"  {r['writeDate']} {r['brokerName']}: {r['title']} — {text[:300]}")
    print("[작성일 이후 뉴스] (이름이 비슷한 다른 회사 기사가 섞일 수 있음)")
    # 네이버 증권의 회사명이 우리 쪽 이름과 다를 수 있어(사명 변경) 둘 다로 찾는다
    names = {company["name"], m.get("name") or company["name"], *company.get("aliases", [])}
    shown = set()
    for page in (1, 2, 3):
        groups = get(f"/api/news/stock/{code}?pageSize=50&page={page}") or []
        for g in groups:
            i = g["items"][0]
            title = html.unescape(i.get("titleFull") or i["title"])
            date = f"{i['datetime'][:4]}-{i['datetime'][4:6]}-{i['datetime'][6:8]}"
            if date < since or title in shown or not any(n in title for n in names) or len(shown) >= 14:
                continue
            shown.add(title)
            print(f"  {i['officeName']} ({date}) {title} | {html.unescape(i['body'])[:160]}")


def cmd_review(args):
    co = companies()
    notes, _ = parse_notes(co)
    stocks = load_metrics()["stocks"]
    with ThreadPoolExecutor(6) as ex:
        discs = list(ex.map(lambda n: disclosures(co[n["company"]]["stock_code"]), notes))
    picked = []
    for n, d in zip(notes, discs):
        why = reasons(n, stocks.get(co[n["company"]]["stock_code"], {}), d)
        if why:
            picked.append((sum(w[0] for w in why), n, d, [w[1] for w in why]))
    picked.sort(key=lambda x: -x[0])
    print(f"다시 볼 종목 {len(picked)}개 중 {min(len(picked), args.max)}개:")
    for _, n, _, why in picked[:args.max]:
        print(f"- {n['company']}: {', '.join(why)}")
    missing = sorted(set(co) - {n["company"] for n in notes})
    if missing:
        print("메모가 없는 종목(새로 작성):", ", ".join(missing))
    if not args.list:
        for _, n, d, _ in picked[:args.max]:
            dossier(n, co[n["company"]], stocks.get(co[n["company"]]["stock_code"], {}), d)


def cmd_show(args):
    co = companies()
    notes = {n["company"]: n for n in parse_notes(co)[0]}
    stocks = load_metrics()["stocks"]
    for name in args.names:
        c = co[name]
        note = notes.get(name) or {
            "company": name, "direction": "-", "title": "(메모 없음)", "path": NOTES_DIR / "새로작성.txt",
            "fields": {**{k: [] for k in KEYS}, "D": [(datetime.now(KST) - timedelta(days=90)).strftime("%Y-%m-%d")]},
        }
        dossier(note, c, stocks.get(c["stock_code"], {}), disclosures(c["stock_code"]))


def cmd_stamp(args):
    co, stocks = companies(), load_metrics()["stocks"]
    today = datetime.now(KST).strftime("%Y-%m-%d")
    left = set(args.names)
    for path in NOTES_DIR.glob("*.txt"):
        parts = re.split(r"^(?=@)", path.read_text(encoding="utf-8"), flags=re.M)
        changed = False
        for i, block in enumerate(parts):
            name = block[1:].split("|", 1)[0] if block.startswith("@") else None
            if name not in left:
                continue
            m = stocks.get(co[name]["stock_code"], {})
            body = re.sub(r"^[DB] .*\n?", "", block, flags=re.M).strip()
            parts[i] = f"{body}\nD {today}\nB {m.get('quarter', '')}|{int(m['price']) if m.get('price') else ''}\n\n"
            left.discard(name)
            changed = True
        if changed:
            path.write_text("".join(parts), encoding="utf-8")
    if left:
        sys.exit(f"메모를 찾지 못함: {', '.join(sorted(left))}")


def cmd_check(args):
    co = companies()
    notes, problems = parse_notes(co)
    for p in problems:
        print("오류:", p)
    print(f"정상 {len(notes)}개, 오류 {len(problems)}개, 메모 없는 종목 {len(set(co) - {n['company'] for n in notes})}개")
    sys.exit(1 if problems else 0)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(required=True)
    s = sub.add_parser("refresh"); s.add_argument("--force", action="store_true"); s.set_defaults(fn=cmd_refresh)
    s = sub.add_parser("review"); s.add_argument("--max", type=int, default=40)
    s.add_argument("--list", action="store_true", help="목록만 출력"); s.set_defaults(fn=cmd_review)
    for name, fn in (("show", cmd_show), ("stamp", cmd_stamp)):
        s = sub.add_parser(name); s.add_argument("names", nargs="+"); s.set_defaults(fn=fn)
    sub.add_parser("check").set_defaults(fn=cmd_check)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
