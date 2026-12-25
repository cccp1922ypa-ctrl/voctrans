#!/usr/bin/env python3
"""Fetch today's official Xinhua category headlines for the static study page.

Run by .github/workflows/update-news.yml at 05:30 UTC (13:30 Asia/Shanghai)
and can also be run manually: python scripts/fetch_news.py
"""
from __future__ import annotations

import json
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin
from urllib.request import Request, urlopen

CHINA_TZ = timezone(timedelta(hours=8))
SOURCES = {
    "politics": ("https://www.news.cn/politics/index.html", "政治", 6),
    "economy": ("https://www.news.cn/fortune/index.htm", "经济", 6),
    "international": ("https://www.news.cn/world/index.html", "国际", 6),
    "military": ("https://www.news.cn/milpro/index.htm", "军事", 6),
    "technology": ("https://www.news.cn/tech/index.html", "科技", 6),
}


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


def fetch_html(url: str) -> str:
    request = Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (compatible; OsokaNewsBot/1.0; +https://github.com/cccp1922ypa-ctrl/voctrans)",
            "Accept": "text/html,application/xhtml+xml",
            "Cache-Control": "no-cache",
        },
    )
    with urlopen(request, timeout=25) as response:
        raw = response.read()
    return raw.decode("utf-8", errors="replace")


def collect_category(key: str, today: str) -> list[dict[str, str]]:
    url, label, limit = SOURCES[key]
    html = fetch_html(url)
    parser = LinkCollector()
    parser.feed(html)
    compact = today.replace("-", "")
    best: dict[str, str] = {}
    for href, title in parser.links:
        absolute = urljoin(url, href).split("#", 1)[0]
        if not absolute.startswith(("http://", "https://")):
            continue
        if "news.cn/" not in absolute and "xinhuanet.com/" not in absolute:
            continue
        if not re.search(r"/" + compact + r"/(?:[A-Za-z0-9_-]+/)*c\.html$", absolute):
            continue
        clean = title.strip(" \t\u3000|｜·•")
        if len(clean) < 5 or len(clean) > 120:
            continue
        if not best.get(absolute) or len(clean) > len(best[absolute]):
            best[absolute] = clean
    return [
        {
            "title": title,
            "url": article_url,
            "category": key,
            "categoryName": label,
            "source": "新华网",
            "publishedAt": today,
        }
        for article_url, title in list(best.items())[:limit]
    ]


def main() -> int:
    now = datetime.now(CHINA_TZ)
    today = now.strftime("%Y-%m-%d")
    all_items: list[dict[str, str]] = []
    errors: list[str] = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = {key: pool.submit(collect_category, key, today) for key in SOURCES}
        for key, future in futures.items():
            try:
                items = future.result()
            except Exception as exc:  # keep other categories if one page is temporarily down
                errors.append(f"{key}: {exc}")
                continue
            all_items.extend(items)
            print(f"{SOURCES[key][1]} {len(items)} 条")
    if not all_items:
        print("No today's articles fetched: " + "; ".join(errors), file=sys.stderr)
        return 1
    payload = {
        "schema": 1,
        "date": today,
        "schedule": "13:30 Asia/Shanghai",
        "updatedAt": now.isoformat(timespec="seconds"),
        "source": "新华网（www.news.cn）",
        "note": "项目仅链接并标题摘录官方报道，版权归原作者及新华网所有。",
        "items": all_items,
    }
    target = Path(__file__).resolve().parent.parent / "news.json"
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"{today}: {len(all_items)} 条 -> {target}")
    if errors:
        print("部分栏目暂不可用：" + "; ".join(errors), file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
