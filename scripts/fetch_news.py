#!/usr/bin/env python3
"""Build a balanced daily news digest from official public sources.

Sources: Xinhua category pages and China News Service RSS feeds.  Each category
is ranked by headline significance instead of simply taking the first links,
then sources are interleaved so one outlet cannot crowd out the others.
"""
from __future__ import annotations

import email.utils
import json
import re
import sys
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.request import Request, urlopen

CHINA_TZ = timezone(timedelta(hours=8))
TARGET_PER_CATEGORY = 10
CATEGORY_ORDER = ["politics", "technology", "economy", "international", "military", "society", "education", "health", "culture", "sports"]
CATEGORY_LABELS = {"politics": "政治", "economy": "经济", "international": "国际", "military": "军事", "technology": "科技", "society": "社会", "education": "教育", "health": "健康", "culture": "文化", "sports": "体育"}
XINHUA_PAGES = {
    "politics": "https://www.news.cn/politics/index.html",
    "economy": "https://www.news.cn/fortune/index.htm",
    "international": "https://www.news.cn/world/index.html",
    "military": "https://www.news.cn/milpro/index.htm",
    "technology": "https://www.news.cn/tech/index.html",
    "education": "https://education.news.cn/index.html",
    "health": "https://www.news.cn/health/index.html",
    "culture": "https://www.news.cn/culture/index.html",
}
CHINANEWS_RSS = {
    "politics": "china.xml",
    "technology": "finance.xml",
    "economy": "finance.xml",
    "international": "world.xml",
    "military": "scroll-news.xml",
    "society": "society.xml",
    "education": "edu.xml",
    "health": "health.xml",
    "culture": "culture.xml",
    "sports": "sports.xml",
}
TECH_KEYWORDS = ("人工智能", "AI", "6G", "5G", "芯片", "半导体", "机器人", "航天", "卫星", "量子", "科技", "技术", "算力", "数据中心", "互联网", "智能制造", "低空经济", "生物医药", "新能源", "创新")
MIL_KEYWORDS = ("军事", "国防", "军队", "军人", "导弹", "战机", "军舰", "航母", "海军", "空军", "陆军", "空袭", "演习", "冲突", "交火", "武器", "停火", "兵力", "雷达", "无人机")
RSS_FRESH_HOURS = 36
IMPORTANCE = {
    "习近平": 14, "中共中央": 12, "国务院": 9, "全国人大": 8, "人大常委会": 8, "政治局": 9,
    "中央": 5, "国家": 4, "部署": 4, "会议": 3, "政策": 4, "发布": 3, "规划": 3, "条例": 3,
    "法律": 3, "草案": 3, "实施": 3, "改革": 3, "发展": 3, "增长": 3, "突破": 3, "创新": 3,
    "首次": 3, "首个": 3, "首部": 3, "重大": 4, "全国": 3, "全球": 3, "合作": 2, "峰会": 3,
    "民生": 3, "就业": 3, "教育": 2, "医疗": 3, "健康": 2, "科技": 2, "人工智能": 4, "航天": 4,
    "芯片": 3, "能源": 3, "粮食": 3, "安全": 3, "外交": 3, "经济": 2, "金融": 2, "消费": 2,
    "投资": 2, "住房": 3, "养老": 3, "生态": 3, "文化": 2, "遗产": 3, "体育": 2, "国防": 3,
    "军队": 3, "演习": 2, "科研": 3, "成果": 2, "整治": 2, "保障": 2, "服务": 2, "试点": 2,
}
SOFT_PENALTY = {
    "天气": -5, "气温": -5, "寒潮": -4, "降雪": -4, "降雨": -4, "星座": -6, "运势": -6,
    "彩票": -5, "八卦": -6, "特写": -2, "图集": -3, "视频": -1.5, "直播": -1.5, "广告": -6,
    "走失": -2, "车祸": -2, "火灾": -2, "嫌疑人": -2, "抓获": -2, "案件": -1.5,
}
SOFT_TITLE_RE = re.compile(r"天气|气温|寒潮|降雪|降雨|星座|运势|彩票|八卦|走失|车祸|嫌疑人")


class LinkCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.links: list[tuple[str, str]] = []
        self.href: str | None = None
        self.text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() == "a":
            self.href = dict(attrs).get("href") or ""
            self.text = []

    def handle_data(self, data: str) -> None:
        if self.href is not None:
            self.text.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "a" and self.href is not None:
            title = re.sub(r"\s+", " ", "".join(self.text)).strip()
            if title:
                self.links.append((self.href, title))
            self.href = None
            self.text = []


def fetch_text(url: str, accept: str, timeout: int = 25) -> str:
    request = Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; OsokaNewsBot/2.0; +https://github.com/cccp1922ypa-ctrl/voctrans)", "Accept": accept, "Cache-Control": "no-cache"})
    with urlopen(request, timeout=timeout) as response:
        return response.read().decode("utf-8", errors="replace")


def canonical_url(url: str) -> str:
    parts = urlsplit(url.strip())
    host = parts.netloc.lower()
    if host.startswith("www."):
        host = host[4:]
    if host == "chinanews.com":
        host = "chinanews.com.cn"
    return urlunsplit((parts.scheme.lower(), host, parts.path.rstrip("/"), "", ""))


def clean_title(title: str) -> str:
    title = re.sub(r"\s+", " ", title or "").strip(" \t\u3000|｜·•")
    title = re.sub(r"\s*[-_—|｜]\s*(?:新华网|中国新闻网|中新网)\s*$", "", title).strip()
    return title


def score_title(title: str, category: str) -> float:
    score = float(sum(weight for word, weight in IMPORTANCE.items() if word in title))
    score += sum(weight for word, weight in SOFT_PENALTY.items() if word in title)
    if category == "politics" and SOFT_TITLE_RE.search(title):
        score -= 8
    if category == "health" and any(k in title for k in ("健康", "医疗", "医院", "医生", "疾病", "药品", "医保", "疫苗", "养生", "中医")):
        score += 3
    if category == "education" and any(k in title for k in ("学校", "学生", "教师", "教育", "高校", "大学", "考试", "招生", "校园", "课程")):
        score += 3
    if category == "sports" and any(k in title for k in ("体育", "比赛", "联赛", "冠军", "运动", "奥运", "足球", "篮球", "乒乓", "羽毛球")):
        score += 2
    return score


def dedupe_candidates(candidates: list[dict], category: str) -> list[dict]:
    best: dict[str, dict] = {}
    for index, item in enumerate(candidates):
        title, url = clean_title(item.get("title", "")), canonical_url(item.get("url", ""))
        if len(title) < 5 or len(title) > 120 or not url.startswith(("http://", "https://")):
            continue
        item = {**item, "title": title, "url": url, "_order": index, "_score": score_title(title, category)}
        old = best.get(url)
        if not old or len(title) > len(old["title"]):
            best[url] = item
    return sorted(best.values(), key=lambda x: (-x["_score"], x["_order"]))


def collect_xinhua(key: str, now: datetime) -> list[dict]:
    url = XINHUA_PAGES[key]
    html = fetch_text(url, "text/html,application/xhtml+xml")
    parser = LinkCollector()
    parser.feed(html)
    today = now.strftime("%Y-%m-%d")
    allowed = {now.strftime("%Y%m%d"), (now - timedelta(days=1)).strftime("%Y%m%d")}
    candidates: list[dict] = []
    for href, title in parser.links:
        absolute = canonical_url(urljoin(url, href).split("#", 1)[0])
        if "news.cn/" not in absolute and "xinhuanet.com/" not in absolute:
            continue
        match = re.search(r"/(20\d{6})/(?:[A-Za-z0-9_-]+/)*c\.html$", absolute)
        if not match or match.group(1) not in allowed:
            continue
        date_text = match.group(1)
        candidates.append({"title": title, "url": absolute, "category": key, "categoryName": CATEGORY_LABELS[key], "source": "新华网", "publishedAt": date_text[:4] + "-" + date_text[4:6] + "-" + date_text[6:8]})
    return dedupe_candidates(candidates, key)


def parse_rss_date(raw: str) -> datetime | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        dt = email.utils.parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(CHINA_TZ)
    except (TypeError, ValueError, OverflowError):
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(raw[:19], fmt).replace(tzinfo=CHINA_TZ)
        except ValueError:
            continue
    return None


def collect_chinanews(key: str, now: datetime) -> list[dict]:
    required: tuple[str, ...] = ()
    if key == "technology":
        feeds, required = ["finance.xml", "scroll-news.xml"], TECH_KEYWORDS
    elif key == "military":
        feeds, required = ["scroll-news.xml", "world.xml"], MIL_KEYWORDS
    else:
        feeds = [CHINANEWS_RSS[key]]
    candidates: list[dict] = []
    for feed in feeds:
        url = "https://www.chinanews.com.cn/rss/" + feed
        text = fetch_text(url, "application/rss+xml,application/xml,text/xml,*/*")
        root = ET.fromstring(text.encode("utf-8"))
        for item in root.iter("item"):
            title = item.findtext("title") or ""
            link = (item.findtext("link") or "").strip()
            published = parse_rss_date(item.findtext("pubDate") or "")
            if not published or published > now + timedelta(minutes=5) or (now - published).total_seconds() > RSS_FRESH_HOURS * 3600:
                continue
            if required and not any(word.lower() in title.lower() for word in required):
                continue
            link = canonical_url(urljoin(url, link))
            if not link.startswith(("http://", "https://")):
                continue
            candidates.append({"title": title, "url": link, "category": key, "categoryName": CATEGORY_LABELS[key], "source": "中国新闻网", "publishedAt": published.strftime("%Y-%m-%d %H:%M")})
    return dedupe_candidates(candidates, key)


def interleave(groups: list[list[dict]], limit: int) -> list[dict]:
    output: list[dict] = []
    positions = [0] * len(groups)
    while len(output) < limit:
        added = False
        for index, group in enumerate(groups):
            if positions[index] < len(group) and len(output) < limit:
                output.append(group[positions[index]])
                positions[index] += 1
                added = True
        if not added:
            break
    return output


def main() -> int:
    now = datetime.now(CHINA_TZ)
    today = now.strftime("%Y-%m-%d")
    tasks: list[tuple[str, str, object]] = []
    with ThreadPoolExecutor(max_workers=10) as pool:
        for key in CATEGORY_ORDER:
            if key in XINHUA_PAGES:
                tasks.append((key, "新华网", pool.submit(collect_xinhua, key, now)))
            if key in CHINANEWS_RSS:
                tasks.append((key, "中国新闻网", pool.submit(collect_chinanews, key, now)))
        groups: dict[str, dict[str, list[dict]]] = {key: {} for key in CATEGORY_ORDER}
        errors: list[str] = []
        for key, source, future in tasks:
            try:
                groups[key][source] = future.result()
            except Exception as exc:
                errors.append(f"{CATEGORY_LABELS[key]}·{source}: {exc}")
    all_items: list[dict] = []
    seen_urls: set[str] = set()
    seen_titles: list[str] = []

    def title_key(title: str) -> str:
        t = re.sub(r"^【[^】]*】", "", title)
        t = re.sub(r"^(?:新华社(?:权威快报|消息|全媒\+)?|新华全媒\+|独家)[丨|｜:：]*", "", t)
        return re.sub(r"[\W_]+", "", t)

    def is_duplicate(t: str) -> bool:
        for old in seen_titles:
            if t == old or (min(len(t), len(old)) >= 12 and (t in old or old in t)):
                return True
            if min(len(t), len(old)) >= 12 and SequenceMatcher(None, t, old).ratio() >= 0.86:
                return True
        return False

    for key in CATEGORY_ORDER:
        source_groups = [groups[key][source] for source in ("新华网", "中国新闻网") if groups[key].get(source)]
        chosen = interleave(source_groups, TARGET_PER_CATEGORY)
        kept = 0
        for item in chosen:
            normalized_title = title_key(item["title"])
            if item["url"] in seen_urls or is_duplicate(normalized_title):
                continue
            seen_urls.add(item["url"])
            seen_titles.append(normalized_title)
            all_items.append({k: v for k, v in item.items() if not k.startswith("_")})
            kept += 1
        sources_text = "、".join(f"{source}{len(groups[key][source])}条" for source in ("新华网", "中国新闻网") if groups[key].get(source))
        print(f"{CATEGORY_LABELS[key]} 入选 {kept} 条（候选：{sources_text or '无'}）")
    if not all_items:
        print("No today's articles fetched: " + "; ".join(errors), file=sys.stderr)
        return 1
    payload = {
        "schema": 2,
        "date": today,
        "schedule": "13:30 Asia/Shanghai",
        "updatedAt": now.isoformat(timespec="seconds"),
        "source": "新华网、中国新闻网（官方公开渠道）",
        "selection": f"10 个栏目，每栏目最多 {TARGET_PER_CATEGORY} 条；多来源轮换并按标题重要性启发式排序，已按链接和标题去重。",
        "note": "项目仅链接并标题摘录官方公开报道，版权归原作者及来源媒体所有。",
        "items": all_items,
    }
    target = Path(__file__).resolve().parent.parent / "news.json"
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{today}: {len(all_items)} 条 -> {target}")
    if errors:
        print("部分来源暂不可用：" + "; ".join(errors), file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
