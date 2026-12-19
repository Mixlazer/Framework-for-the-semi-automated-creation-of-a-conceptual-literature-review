"""Original arXiv illustrations. Accept only assets from the paper's own HTML directory."""

import base64
import re
from functools import lru_cache
from html.parser import HTMLParser
from http.client import HTTPException
from urllib.parse import urljoin
from urllib.request import Request

from . import providers, sources

ROOT = "https://arxiv.org/html/"
LIMIT = sources.CatalogLimit(1)
ERRORS = (OSError, ValueError, HTTPException)


class Illustrations(HTMLParser):
    def __init__(self, ident):
        super().__init__()
        self.page = ROOT + ident
        version = "" if re.search(r"v\d+$", ident) else r"(?:v\d+)?"
        self.path = re.compile(re.escape(self.page) + version + r"/[\w./+~-]+\.(?:png|jpe?g|svg)", re.I)
        self.items = []
        self.paragraphs = []
        self.paragraph = None
        self.bibliography = False
        self.annotation = False
        self.depth = 0
        self.caption = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = (attrs.get("class") or "").split()
        if tag in ("annotation", "annotation-xml"):
            self.annotation = True
        if "ltx_bibliography" in classes:
            self.bibliography = True
        if tag == "p" and not self.depth and not self.bibliography and "ltx_p" in classes:
            self.paragraph = []
        if tag == "figure":
            self.depth += 1
            if self.depth == 1 and "ltx_figure" in classes:
                self.anchor = attrs.get("id") or ""
                self.caption, self.assets = [], []
                self.inside = False
        if self.caption is None:
            return
        if tag == "figcaption":
            self.inside = True
        if tag in ("object", "img") and not self.inside:
            path = attrs.get("data" if tag == "object" else "src") or ""
            url = urljoin(self.page, path)
            if self.path.fullmatch(url) and url not in self.assets:
                self.assets.append(url)

    def handle_data(self, text):
        # MathML also serializes a hidden TeX annotation, e.g. Z would become ZZ.
        if self.annotation:
            return
        if self.paragraph is not None and not self.depth:
            self.paragraph.append(text)
        if self.caption is not None and self.inside:
            self.caption.append(text)

    def handle_endtag(self, tag):
        if tag in ("annotation", "annotation-xml"):
            self.annotation = False
        if tag == "p" and self.paragraph is not None:
            text = " ".join("".join(self.paragraph).split())
            if 65 <= len(text) <= 4000:
                self.paragraphs.append(text)
            self.paragraph = None
        if tag == "figcaption":
            self.inside = False
        if tag != "figure" or not self.depth:
            return
        self.depth -= 1
        if self.depth or self.caption is None:
            return
        caption = " ".join("".join(self.caption).split())
        self.caption = None
        match = re.match(r"(?:Figure|Fig\.?)\s*(\d{1,3})\s*[:.]\s*(.+)", caption, re.I)
        if not match or not 1 <= len(self.assets) <= 3:
            return
        number = int(match[1])
        if number in (f["number"] for f in self.items) or len(self.items) >= 4:
            return
        url = ROOT + self.assets[0][len(ROOT) :].split("/")[0]
        if re.fullmatch(r"[\w.-]+", self.anchor):
            url += "#" + self.anchor
        self.items.append({"number": number, "caption": match[2][:1000], "url": url, "assets": self.assets})


def fetch(url, size):
    if not url.startswith(ROOT):
        raise ValueError("Expected an arXiv HTML asset")
    request = Request(url, headers={"User-Agent": "ConceptualReview/0.3"})  # noqa: S310 - fixed HTTPS origin
    return LIMIT.call(lambda: providers.read_http_bytes(request, 5, size))


@lru_cache(maxsize=64)
def _index(ident):
    parser = Illustrations(ident)
    parser.feed(fetch(parser.page, 4_000_000).decode("utf-8", "replace"))
    parser.close()
    return parser.items, list(dict.fromkeys(parser.paragraphs))


def material(ident):
    if not isinstance(ident, str) or not re.fullmatch(r"\d{4}\.\d{4,5}(?:v\d+)?", ident):
        return [], []
    try:
        return _index(ident)
    except ERRORS:
        return [], []


def index(ident):
    return material(ident)[0]


@lru_cache(maxsize=16)
def image(url):
    data = fetch(url, 1_500_000)
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "png"
    elif data.startswith(b"\xff\xd8\xff"):
        mime = "jpeg"
    elif re.match(rb"\s*(?:<\?xml[^>]*>\s*)?<svg\b", data) and not re.search(
        rb"<!DOCTYPE|<!ENTITY|<script|<foreignObject|\son\w+\s*=|(?:href|src)\s*=\s*['\"](?!#)", data, re.I
    ):
        # SVG is only ever decoded as an isolated image, never inserted into the page DOM.
        mime = "svg+xml"
    else:
        raise ValueError("Unsupported illustration")
    return "data:image/" + mime + ";base64," + base64.b64encode(data).decode("ascii")


def for_card(ident):
    figures = []
    for item in index(ident):
        try:
            images = [image(url) for url in item["assets"]]
        except ERRORS:
            continue
        figures.append({k: item[k] for k in ("number", "caption", "url")} | {"images": images})
    return {"figures": figures}
