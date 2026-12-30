"""Fetching a remote PDF into an entry's `_source/` directory.

The reader opens a URL by fetching its current bytes on each open. This is a plain HTTP
GET with no cookies: a host that wants a sign-in answers with an HTML page,
which fails the PDF check here and leaves the caller to fall back.
"""
from __future__ import annotations

import hashlib
import json
import filecmp
import email.message
import http.client
import os
import pathlib
import re
import urllib.error
import urllib.parse
import urllib.request

MAX_BYTES = 512 * 1024 * 1024
TIMEOUT_SEC = 60
USER_AGENT = "Mozilla/5.0 (Macintosh) pdf_viewer"


# Like Chrome's own viewer and PDFium, allow bytes before the header (a blank
# line or a byte order mark from the script that served the file).
HEADER_WINDOW = 1024


class SourceError(Exception):
    pass


def is_pdf(head: bytes) -> bool:
    return b"%PDF" in head[:HEADER_WINDOW]


def never_pdf(head: bytes) -> bool:
    """Whether these first bytes, perhaps not all of the window yet, already
    rule a PDF out: a page (sign-in, error), or a full window without header."""
    markup = head.lstrip(b"\xef\xbb\xbf \t\r\n").startswith(b"<")
    return not is_pdf(head) and (markup or len(head) >= HEADER_WINDOW)


def filename_for(url: str, content_disposition: str = "") -> str:
    """Content-Disposition filename, else the URL's last path segment."""
    name = None
    if content_disposition:
        try:  # the bytes of a header are read as latin-1; many servers send UTF-8
            content_disposition = content_disposition.encode("latin-1").decode("utf-8")
        except UnicodeError:
            pass
        message = email.message.Message()
        message["content-disposition"] = content_disposition
        try:
            name = message.get_filename()
        except (LookupError, TypeError, ValueError):  # a header no parser can read
            name = None
    if not name:
        name = urllib.parse.urlparse(url).path.rsplit("/", 1)[-1]
    name = urllib.parse.unquote(name or "").strip()
    name = re.sub(r"[\x00-\x1f/\\]+", "_", name).lstrip(".")
    extension = name[-4:] if name.lower().endswith(".pdf") else ".pdf"
    stem = name[:-4] if name.lower().endswith(".pdf") else name
    # Capped before the extension goes back on: stored_pdfs finds it by that.
    # A file system allows 255 bytes, which a name in another script passes sooner.
    stem = stem[:196].encode("utf-8", "ignore")[:251].decode("utf-8", "ignore")
    return (stem or "document") + extension


def stored_pdfs(target_dir: pathlib.Path) -> list[pathlib.Path]:
    """The PDFs in an entry's `_source/`. A name keeps the case its server
    gave it (`REPORT.PDF`), and glob is case-sensitive on macOS too."""
    return sorted(target_dir.glob("*.[pP][dD][fF]"))


def _publish(tmp: pathlib.Path, target_dir: pathlib.Path, name: str) -> str:
    """Replace the stored revision atomically; identical bytes keep derived caches.

    Keep the existing filename so a changed Content-Disposition cannot leave
    two PDFs behind and make the catalog choose the older one.
    """
    existing = stored_pdfs(target_dir)
    target = existing[0] if existing else target_dir / name
    if target.exists() and filecmp.cmp(tmp, target, shallow=False):
        tmp.unlink()
    else:
        tmp.replace(target)
        (target_dir.parent / "meta.json").unlink(missing_ok=True)
    return target.name


def save(body: bytes, url: str, content_disposition: str, target_dir: pathlib.Path) -> str:
    """Store PDF bytes fetched elsewhere (the browser, through the extension)
    into target_dir and return the filename, with the same checks as a
    download."""
    if not is_pdf(body[:HEADER_WINDOW]):
        raise SourceError("bytes are not a PDF (a sign-in page?)")
    if len(body) > MAX_BYTES:
        raise SourceError("source larger than 512 MB")
    name = filename_for(url, content_disposition)
    target_dir.mkdir(parents=True, exist_ok=True)
    tmp = target_dir / f".save.{os.getpid()}.tmp"
    try:
        tmp.write_bytes(body)
        name = _publish(tmp, target_dir, name)
    finally:
        if tmp.exists():
            tmp.unlink()
    return name


def conditional_headers(target_dir: pathlib.Path, url: str, scope: str = "direct") -> dict:
    """Validators apply only to this exact URL, fetch context and stored revision."""
    try:
        record = json.loads((target_dir / f"validators-{scope}.json").read_text())
        pdf = target_dir / record["filename"]
        if pdf.parent != target_dir or pdf.suffix.lower() != ".pdf":
            return {}
        stat = pdf.stat()
        if record["url"] != hashlib.sha256(url.encode()).hexdigest() or record["stamp"] != [stat.st_mtime_ns, stat.st_size]:
            return {}
        return {key: value for key, value in record["headers"].items()
                if key in ("If-None-Match", "If-Modified-Since") and isinstance(value, str)
                and value and len(value) < 8192 and "\r" not in value and "\n" not in value}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {}


def remember_validators(target_dir: pathlib.Path, url: str, filename: str,
                        etag: str = "", modified: str = "", scope: str = "direct") -> None:
    path = target_dir / f"validators-{scope}.json"
    if not etag and not modified:
        path.unlink(missing_ok=True)
        return
    stat = (target_dir / filename).stat()
    record = {"url": hashlib.sha256(url.encode()).hexdigest(), "filename": filename,
              "stamp": [stat.st_mtime_ns, stat.st_size],
              "headers": {"If-None-Match": etag, "If-Modified-Since": modified}}
    path = target_dir / f"validators-{scope}.json"
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(record))
    tmp.replace(path)


def download(url: str, target_dir: pathlib.Path) -> str:
    """Download a PDF into target_dir and return its filename."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise SourceError("not an http(s) URL")
    validators = conditional_headers(target_dir, url)
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/pdf,*/*", "Cache-Control": "no-cache", **validators})
    # A failed download (the common sign-in page) leaves no empty entry
    # directory behind: those are created only for a PDF, and removed again
    # if the download fails after all.
    created = [d for d in (target_dir.parent, target_dir) if not d.exists()]
    tmp = target_dir / f".download.{os.getpid()}.tmp"
    stored = False
    try:
        try:
            response = urllib.request.urlopen(request, timeout=TIMEOUT_SEC)
        except urllib.error.HTTPError as error:
            if error.code == 304 and validators and conditional_headers(target_dir, url) == validators:
                error.close()
                return stored_pdfs(target_dir)[0].name
            raise
        with response:
            head = response.read(HEADER_WINDOW)
            if not is_pdf(head):
                raise SourceError("response is not a PDF (a sign-in page?)")
            target_dir.mkdir(parents=True, exist_ok=True)
            size, chunk = 0, head
            with tmp.open("wb") as out:
                while chunk:
                    size += len(chunk)
                    if size > MAX_BYTES:
                        raise SourceError("source larger than 512 MB")
                    out.write(chunk)
                    chunk = response.read(1 << 20)
            if response.length:  # bytes the server promised and never sent
                raise SourceError("the connection closed before the whole PDF arrived")
            name = filename_for(url, response.headers.get("Content-Disposition", ""))
        name = _publish(tmp, target_dir, name)
        remember_validators(target_dir, url, name, response.headers.get("ETag", ""),
                            response.headers.get("Last-Modified", ""))
        stored = True
        return name
    except (http.client.HTTPException, OSError, ValueError) as error:
        raise SourceError(str(error)) from error
    finally:
        if tmp.exists():
            tmp.unlink()
        if not stored:
            for directory in reversed(created):
                try:
                    directory.rmdir()
                except OSError:
                    pass


class Upload:
    """A PDF arriving in pieces (the extension's chunked upload) into
    target_dir. `%PDF` must be near the start; the whole stays under
    MAX_BYTES. Nothing is visible under target_dir until finish(); abort()
    removes the partial file and any directory this upload created."""

    def __init__(self, target_dir: pathlib.Path, tag: str):
        self.target_dir = target_dir
        self.size = 0
        self._created = [d for d in (target_dir.parent, target_dir) if not d.exists()]
        self._tmp = target_dir / f".upload.{tag}.{os.getpid()}.tmp"
        self._head = b""
        self.aborted = False

    def append(self, chunk: bytes) -> None:
        if self.aborted:
            raise SourceError("upload abandoned")
        if len(self._head) < HEADER_WINDOW:
            self._head += chunk[:HEADER_WINDOW - len(self._head)]
            if never_pdf(self._head):
                raise SourceError("bytes are not a PDF (a sign-in page?)")
        if self.size + len(chunk) > MAX_BYTES:
            raise SourceError("source larger than 512 MB")
        self.target_dir.mkdir(parents=True, exist_ok=True)
        with self._tmp.open("ab") as out:
            out.write(chunk)
        self.size += len(chunk)

    def matches(self, stored: pathlib.Path) -> bool:
        return self.size > 0 and filecmp.cmp(self._tmp, stored, shallow=False)

    def pages(self, measure, stored: pathlib.Path | None = None) -> list:
        """Page sizes of the complete upload (or of the identical `stored`
        copy), read before it can replace a stored copy or enter the library.
        Raises for a PDF that PDFium cannot open: it asks for a password, or
        is damaged."""
        if not is_pdf(self._head):
            raise SourceError("bytes are not a PDF (a sign-in page?)")
        try:
            sizes = measure(stored or self._tmp)
        except Exception as error:
            raise SourceError(f"the reader cannot open this PDF: {error}") from error
        if not sizes:
            raise SourceError("PDF without pages")
        return sizes

    def finish(self, url: str, content_disposition: str) -> str:
        if not is_pdf(self._head):
            self.abort()
            raise SourceError("bytes are not a PDF (a sign-in page?)")
        name = filename_for(url, content_disposition)
        name = _publish(self._tmp, self.target_dir, name)
        return name

    def abort(self) -> None:
        self.aborted = True
        try:
            self._tmp.unlink()
        except OSError:
            pass
        for directory in reversed(self._created):
            try:
                directory.rmdir()
            except OSError:
                pass
