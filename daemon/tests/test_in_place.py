"""In-place opens (/extension/locate, /extension/address): generated documents only."""
import asyncio
import base64
import json
import pathlib
import tempfile
import time
import unittest
import urllib.parse
from unittest.mock import patch

from fastapi import BackgroundTasks, HTTPException

import main
import sources
import state
from catalog import CacheCatalog, url_hash
from reader import Reader
from test_local_files import pdf
from test_reader import _pdf


def section_pdf(in_gap=False):
    # Place the page stream in the gap or the tail without moving its
    # dictionary and font out of the two available sections.
    data = b'BT /F1 16 Tf 20 200 Td (First page) Tj ET'
    obj = b'<< /Length %d >>\nstream\n' % len(data) + data + b'\nendstream'
    blank = b'<< /Length 2097152 >>\nstream\n' + b'x' * 2097152 + b'\nendstream'
    return _pdf([
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] '
        b'/Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        blank, obj, blank if in_gap else b'null',
    ])


class _Request:
    base_url = 'http://127.0.0.1:7435/'


class _Stream:
    def __init__(self, url, *pieces, **options):
        self.headers = {'content-type': 'application/pdf',
                        'x-pdfv-stream': urllib.parse.quote(json.dumps({'url': url, **options}))}
        self.pieces = pieces

    async def stream(self):
        for piece in self.pieces:
            if isinstance(piece, Exception):
                raise piece
            yield piece


class InPlace(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name).resolve()
        self.catalog = CacheCatalog(self.root / 'cache')
        self.reader = Reader(self.catalog.root)
        self.patches = [patch.object(main, 'catalog', self.catalog), patch.object(main, 'reader', self.reader),
                        patch.object(main, 'CACHE_DIR', self.catalog.root),
                        patch.object(state, 'DB_PATH', self.root / 'state.db')]
        for p in self.patches: p.start()
        self.path = self.root / 'Lecture notes.pdf'
        self.path.write_bytes(pdf(3))

    def tearDown(self):
        for p in reversed(self.patches): p.stop()
        self.reader._opening_threads.shutdown()  # still writing what it read
        if self.reader._pool is not None:
            self.reader._pool.shutdown()
        self.tmp.cleanup()

    def locate(self, url):
        return main.extension_locate(main.ExtensionLocateRequest(url=url), _Request())

    def store_remote(self, url):
        hash_ = url_hash(url)
        source = self.catalog.root / hash_ / '_source'
        source.mkdir(parents=True)
        (source / 'paper.pdf').write_bytes(pdf(2))
        self.catalog.register(hash_, url, 'paper')
        return hash_

    def test_response_stream_preserves_bytes_query_and_browser_validators_without_fetching(self):
        url = 'https://example.com/paper?download=1&signature=x%2By'
        body = pdf(3)
        request = _Stream(url, body[:2], body[2:], disposition='inline; filename="New Paper.pdf"',
                          etag='"revision-1"', viewport='900x2', page=2)
        with patch.object(sources, 'download', side_effect=AssertionError('duplicate request')):
            tasks = BackgroundTasks()
            answer = asyncio.run(main.extension_stream(request, tasks))
        hash_ = url_hash(url)
        self.assertEqual(answer['hash'], hash_)
        self.assertIn('/p/2/', answer['preload'])
        self.assertIn('id="pf3"', answer['shell'])
        self.assertEqual(len(tasks.tasks), 1)
        stored = self.catalog.source_pdf(hash_)
        self.assertEqual(stored.name, 'New Paper.pdf')
        self.assertEqual(stored.read_bytes(), body)
        self.assertEqual(self.catalog.source_ref(hash_), url)
        self.assertEqual(sources.conditional_headers(stored.parent, url, 'browser'), {'If-None-Match': '"revision-1"'})
        self.assertEqual(sources.conditional_headers(stored.parent, url, 'direct'), {})
        self.assertEqual(sources.conditional_headers(stored.parent, url + '2', 'browser'), {})
        original = stored.stat().st_mtime_ns
        asyncio.run(main.extension_stream(_Stream(url, body), BackgroundTasks()))
        self.assertEqual(stored.stat().st_mtime_ns, original)
        self.assertEqual(sources.conditional_headers(stored.parent, url, 'browser'), {})
        replacement = pdf(2)
        asyncio.run(main.extension_stream(_Stream(url, replacement), BackgroundTasks()))
        self.assertEqual(stored.read_bytes(), replacement)
        self.assertEqual(len(list(stored.parent.glob('*.pdf'))), 1)

    def test_text_kept_from_an_earlier_revision_does_not_count_as_ready(self):
        url = 'https://example.org/thesis.pdf'

        def opened(body):
            request = _Stream(url, body, viewport='1200x2')
            return asyncio.run(main.extension_stream(request, BackgroundTasks()))['warm']
        self.assertFalse(opened(pdf(3)))
        hash_ = url_hash(url)
        source = self.catalog.source_pdf(hash_)
        self.reader.shell(hash_, source, main._reader_title(hash_, source))
        self.assertTrue(opened(pdf(3)))
        self.assertFalse(opened(pdf(4)))

    def test_known_revision_opens_from_its_headers_and_nothing_less_does(self):
        url, body = 'https://example.org/notes.pdf?v=1', pdf(3)
        headers = {'etag': '"one"', 'modified': 'Fri, 12 Apr 2024 23:47:34 GMT'}
        revisit = lambda **change: main.extension_revisit(main.RevisitRequest(
            **{'url': url, 'viewport': '1200x2', 'size': len(body), **headers, **change}), BackgroundTasks())
        self.assertEqual(revisit(), {})  # nothing stored
        asyncio.run(main.extension_stream(_Stream(url, body, **headers), BackgroundTasks()))
        answer = revisit(page=2)
        self.assertIn('id="pf3"', answer['shell'])
        self.assertIn('/p/2/', answer['preload'])
        for change in ({'etag': '"two"'}, {'etag': ''}, {'etag': '', 'modified': ''}, {'viewport': ''},
                       {'url': 'https://example.org/notes.pdf?v=2'}, {'url': 'ftp://example.org/notes.pdf'}):
            with self.subTest(change=change):
                self.assertEqual(revisit(**change), {})
        stored = self.catalog.source_pdf(url_hash(url))
        stored.write_bytes(pdf(4))  # not the bytes those headers described
        self.assertEqual(revisit(), {})

        # Without a tag the date needs the length as well.
        dated = {'modified': headers['modified']}
        asyncio.run(main.extension_stream(_Stream(url, body, **dated), BackgroundTasks()))
        self.assertIn('shell', revisit(etag=''))
        self.assertEqual(revisit(etag='', size=len(body) + 1), {})
        self.assertEqual(revisit(etag='', size=None), {})
        self.catalog.set_disabled(url_hash(url), True)
        self.assertEqual(revisit(etag=''), {})

    def test_opening_again_needs_no_pdfium_worker(self):
        self.locate_ready()
        fresh = Reader(self.catalog.root)  # a restarted daemon
        with patch.object(main, 'reader', fresh), \
                patch.object(fresh, '_submit', side_effect=AssertionError('used a worker')):
            answer = main.extension_locate(main.ExtensionLocateRequest(url=self.path.as_uri(), viewport='1200x2'), _Request())
        self.assertIn('id="pf3"', answer['shell'])
        self.assertTrue(answer['png'])

    def test_kept_structure_is_exact_and_belongs_to_one_revision(self):
        hash_, first = self.locate_ready()
        path = self.catalog.root / hash_ / 'reader' / 'structure.json'
        source = self.catalog.source_pdf(hash_)
        again = Reader(self.catalog.root)
        again.recall(hash_, source)
        self.assertEqual(again.sizes(source), self.reader._run(main.pdfium_doc.page_sizes, str(source)))
        self.assertEqual(json.loads(path.read_text())['outline'],
                         self.reader._run(main.pdfium_doc.outline, str(source)))
        for broken in ('', '[]', '{}', json.dumps({**json.loads(path.read_text()), 'sizes': [None]}),
                       json.dumps({**json.loads(path.read_text()), 'stamp': ['old']})):
            path.write_text(broken)
            self.assertIsNone(again._structure(hash_, source), broken)

    def locate_ready(self):
        """Open the local file and wait until everything a reopen reads is stored."""
        for _ in range(100):
            answer = main.extension_locate(main.ExtensionLocateRequest(url=self.path.as_uri(), viewport='1200x2'), _Request())
            entry = self.catalog.root / answer['hash'] / 'reader'
            if answer.get('png') and (entry / 'structure.json').is_file() and (entry / 'text' / '0.json').is_file():
                return answer['hash'], answer
            time.sleep(.05)
        self.fail('the first open never settled')

    def test_stream_refuses_invalid_sources_and_never_replaces_a_disabled_file(self):
        url = 'https://example.com/paper'
        hash_ = self.store_remote(url)
        old = self.catalog.source_pdf(hash_).read_bytes()
        missing = _Stream(url, pdf(5))
        del missing.headers['x-pdfv-stream']
        for request in [missing, _Stream('file:///tmp/foo.pdf', pdf(2)), _Stream(url + '#page=3', pdf(2)),
                        _Stream('https://user:pw@example.com/paper', pdf(2)), _Stream(url, b'login'), _Stream(url)]:
            with self.assertRaises(HTTPException):
                asyncio.run(main.extension_stream(request, BackgroundTasks()))
        self.catalog.set_disabled(hash_, True)
        with self.assertRaises(HTTPException) as error:
            asyncio.run(main.extension_stream(_Stream(url, pdf(1)), BackgroundTasks()))
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.catalog.source_pdf(hash_).read_bytes(), old)

    def test_a_stream_the_reader_cannot_open_is_never_published(self):
        url = 'https://example.com/locked'
        key = b'<' + b'5a' * 32 + b'>'
        locked = pdf(2).replace(b'/Root 1 0 R', b'/Root 1 0 R /ID [<00> <00>] /Encrypt << /Filter /Standard '
                                b'/V 1 /R 2 /P -4 /O ' + key + b' /U ' + key + b' >>')
        for body in (locked, pdf(2)[:200]):
            with self.assertRaises(HTTPException):
                asyncio.run(main.extension_stream(_Stream(url, body), BackgroundTasks()))
            self.assertFalse((self.catalog.root / url_hash(url)).exists())
        self.assertEqual(self.catalog.extension_entries(), [])
        # Nor does it replace a copy that can be read.
        good = pdf(3)
        asyncio.run(main.extension_stream(_Stream(url, good), BackgroundTasks()))
        with self.assertRaises(HTTPException):
            asyncio.run(main.extension_stream(_Stream(url, locked), BackgroundTasks()))
        self.assertEqual(self.catalog.source_pdf(url_hash(url)).read_bytes(), good)
        # Bytes before the header are common in script-made PDFs.
        answer = asyncio.run(main.extension_stream(_Stream(url, b'\r\n' + good), BackgroundTasks()))
        self.assertEqual(answer['hash'], url_hash(url))

    def test_abandoned_streams_leave_no_partial_file(self):
        url = 'https://example.com/slow.pdf'
        with self.assertRaises(HTTPException):
            asyncio.run(main.extension_stream(_Stream(url, b'%PDF' + bytes(1024 * 1024), ConnectionError()),
                                              BackgroundTasks()))
        with patch.object(sources, 'MAX_BYTES', 16), self.assertRaises(HTTPException):
            asyncio.run(main.extension_stream(_Stream(url, pdf(1)), BackgroundTasks()))
        self.assertFalse((self.catalog.root / url_hash(url)).exists())

    def test_landing_matches_the_full_page_without_publishing_a_partial_entry(self):
        data = section_pdf()
        url = 'https://arxiv.org/pdf/2311.12345'
        key = url_hash(url)
        parts = (data[:main._WINDOW], data[-main._WINDOW:])
        request = _Stream(url, *parts, total=len(data), viewport='900x2', page=1)
        answer = asyncio.run(main.extension_landing(request))
        self.assertEqual(answer['hash'], key)
        self.assertEqual(answer['landing'], 1)
        self.assertIn('First page', answer['shell'])
        self.assertFalse((self.catalog.root / key).exists())
        self.assertIsNone(self.catalog.source_ref(key))
        original = self.root / 'full.pdf'
        original.write_bytes(data)
        self.assertEqual(base64.b64decode(answer['png']), self.reader._run(main.pdfium_doc.render_png, str(original), 0, 800))
        tail = 640 * 1024
        window = _Stream(url, parts[0], data[-tail:], total=len(data), tailBytes=tail, viewport='900x2')
        self.assertEqual(asyncio.run(main.extension_landing(window))['png'], answer['png'])
        prefix = 128 * 1024
        window = _Stream(url, data[:prefix], data[-tail:], total=len(data), headBytes=prefix,
                         tailBytes=tail, viewport='900x2')
        self.assertEqual(asyncio.run(main.extension_landing(window))['png'], answer['png'])
        self.assertIsNone(self.catalog.source_ref(key))
        self.store_remote(url)
        self.assertEqual(asyncio.run(main.extension_landing(request)), {})

    def test_illustrated_page_limit_is_independent_of_the_pdf_prefix_length(self):
        # A compressed illustration in a tiny prefix can become several
        # megabytes of pixels on a Retina screen. Keep the message bounded.
        url = 'https://arxiv.org/pdf/2201.00567'
        data = section_pdf()
        head = 32 * 1024
        request = _Stream(url, data[:head], data[-main._WINDOW:], total=len(data),
                          headBytes=head, viewport='1352x2', page=1)
        page = self.reader.landing_page([(0, data)], len(data), 0, 1352, 2)
        limit = 4 * main._WINDOW
        with patch.object(self.reader, 'landing_page', return_value=page._replace(image=b'x' * limit)):
            answer = asyncio.run(main.extension_landing(request))
            self.assertEqual(base64.b64decode(answer['png']), b'x' * limit)
        with patch.object(self.reader, 'landing_page', return_value=page._replace(image=b'x' * (limit + 1))):
            self.assertEqual(asyncio.run(main.extension_landing(request)), {})
        self.assertIsNone(self.catalog.source_ref(url_hash(url)))

    def test_distant_outline_does_not_gate_the_cover_or_hide_a_missing_resource(self):
        gap = b'<< /Length 2097152 >>\nstream\n' + b'x' * 2097152 + b'\nendstream'
        content = b'BT /F1 16 Tf 20 200 Td (Title page) Tj ET'
        body = b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream'
        url = 'https://arxiv.org/pdf/2311.00234'

        def document(missing):
            return _pdf([
                b'<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>',
                b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
                b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] '
                b'/Resources << /Font << /F1 4 0 R >> >> /Contents 8 0 R >>',
                b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
                b'<< /Type /Outlines /First 7 0 R /Last 7 0 R /Count 1 >>', gap,
                b'<< /Title (Late outline) /Parent 5 0 R /Dest [3 0 R /Fit] >>',
                body, gap if missing else b'null',
            ])

        def attempt(data, sizes=True, outline=True):
            request = _Stream(url, data[:main._WINDOW], data[-main._WINDOW:],
                              total=len(data), page=1, viewport='900x2',
                              deferSizes=sizes, deferOutline=outline)
            return asyncio.run(main.extension_landing(request))

        data = document(True)
        first = attempt(data, outline=False)
        self.assertTrue(first['outline'])
        self.assertEqual(attempt(data, sizes=False), first)
        wanted = attempt(data)
        self.assertEqual(wanted['outlineNeed'], first['need'])
        self.assertGreater(wanted['need'], first['need'])
        self.assertNotIn('png', wanted)
        # Keep the outline in the gap but include the entire page stream.
        cut = data.index(b'8 0 obj')
        part = _Stream(url, data[:main._WINDOW], data[-main._WINDOW:], data[cut:cut + 1024],
                       total=len(data), page=1, viewport='900x2', deferSizes=True, deferOutline=True,
                       extra=[[cut, 1024]])
        answer = asyncio.run(main.extension_landing(part))
        self.assertTrue(answer['outlinePending'])
        self.assertFalse(answer['figuresPending'])
        self.assertIn('Title page', answer['shell'])
        self.assertNotIn('Late outline', answer['shell'])
        full = attempt(document(False))
        self.assertFalse(full['outlinePending'])
        self.assertIn('Late outline', full['shell'])
        self.assertEqual(answer['png'], full['png'])
        self.assertIsNone(self.catalog.source_ref(url_hash(url)))

    def test_figure_uses_original_bytes_but_never_publishes_the_document(self):
        unit = main._WINDOW
        url = 'https://arxiv.org/pdf/2201.03001'
        image = (b'\x00\x99\xee' * (2048 * 1536))
        content = b'q 200 0 0 150 20 20 cm /Im Do Q BT /F1 16 Tf 20 200 Td (A large figure) Tj ET'
        pad = lambda n: b'<< /Length %d >>\nstream\n' % n + b'x' * n + b'\nendstream'
        source = _pdf([
            b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources '
            b'<< /XObject << /Im 5 0 R >> /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
            (b'<< /Type /XObject /Subtype /Image /Width 2048 /Height 1536 /ColorSpace /DeviceRGB '
             b'/BitsPerComponent 8 /Length %d >>\nstream\n' % len(image)) + image + b'\nendstream',
            b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream',
            pad(4 * unit),
        ])
        limit = source.index(b'6 0 obj') - 8192

        async def run():
            for enabled in (False, True):
                request = _Stream(url, source[:unit], source[-unit:], source[limit:limit + 16384],
                                  total=len(source), viewport='800x2', deferSizes=True, previewFigures=True,
                                  finishFigures=enabled, extra=[[limit, 16384]])
                answer = await main.extension_landing(request)
                self.assertTrue(answer['figuresPending'])
                self.assertEqual('figure' in answer, enabled)
                self.assertNotIn('figureWidth', answer)
            ticket = answer['figure']['ticket']
            self.assertEqual(answer['figure']['limit'], limit)
            pos = answer['figure']['offset']
            while pos < limit:
                end = min(pos + 4 * unit, limit)
                frame = _Stream(url, source[pos:end], ticket=ticket, offset=pos)
                reply = await main.extension_figure(frame)
                if end < limit:
                    self.assertEqual(reply, {'offset': end})
                pos = end
            self.assertNotIn(ticket, main._figures)
            with self.assertRaises(HTTPException):
                await main.extension_figure(frame)
            self.assertNotEqual(reply['png'], answer['png'])
            return base64.b64decode(reply['png']), int(answer['preload'].rsplit('/', 1)[-1][:-4])

        with patch.object(main, '_figures', {}):
            png, width = asyncio.run(run())
        self.assertFalse((self.catalog.root / url_hash(url)).exists())
        self.path.write_bytes(source)
        self.assertEqual(png, self.reader._run(main.pdfium_doc.render_png, str(self.path), 0, width))
        # Delete a byte at the join. Rendering from incomplete data is forbidden.
        self.assertIsNone(self.reader.finish_figure(
            [source[:limit-1]], [(limit, source[limit:limit + 16384]), (len(source)-unit, source[-unit:])],
            len(source), width))

    def test_figure_tickets_refuse_cross_tab_truncation_replay_and_last_chunk_races(self):
        url = 'https://arxiv.org/pdf/2201.03002'
        job = main._Figure(url, 100, 500, 10, [b'%PDF'], [])
        other = main._Figure(url, 100, 500, 10, [b'%PDF'], [])

        def chunk(data=b'123456', address=url, **args):
            return _Stream(address, data, **({'ticket': 'active', 'offset': 4} | args))

        async def concurrent():
            yield b'123'
            self.assertEqual(await main.extension_figure(chunk()), {'png': 'cG5n'})
            yield b'456'

        async def run():
            for invalid in (chunk(ticket='unknown'), chunk(address=url + '1'), chunk(offset=0),
                            chunk(b'12345'), chunk(b'1234567')):
                with self.assertRaises(HTTPException):
                    await main.extension_figure(invalid)
            self.assertEqual(job.pieces, [b'%PDF'])
            late = chunk()
            late.stream = concurrent
            with self.assertRaises(HTTPException):
                await main.extension_figure(late)
            self.assertEqual(main._figures, {'other': other})
            self.assertEqual(other.pieces, [b'%PDF'])
            self.assertEqual(b''.join(job.pieces), b'%PDF123456')

        with patch.object(main, '_figures', {'active': job, 'other': other}), \
                patch.object(self.reader, 'finish_figure', return_value=b'png') as render:
            asyncio.run(run())
            render.assert_called_once()

    def test_only_empty_frames_can_defer_their_sizes_until_the_download_finishes(self):
        padding = b'<< /Length 2097152 >>\nstream\n' + b'x' * 2097152 + b'\nendstream'
        text = b'BT /F1 14 Tf 20 300 Td (Exact page) Tj ET'
        def sheet(width, height):
            return (b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] '
                    b'/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>' % (width, height))
        data = _pdf([
            b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R 9 0 R 7 0 R] /Count 3 >>',
            sheet(600, 800), b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
            b'<< /Length %d >>\nstream\n' % len(text) + text + b'\nendstream',
            padding, sheet(390, 540), padding, sheet(510, 710),
        ])
        url = 'https://arxiv.org/pdf/2210.09999'
        def early(page, defer):
            request = _Stream(url, data[:main._WINDOW], data[-main._WINDOW:], viewport='720x2',
                              total=len(data), page=page, deferSizes=defer)
            return asyncio.run(main.extension_landing(request))
        self.assertIn('need', early(1, False))
        self.assertIn('need', early(3, True))
        first = early(1, True)
        self.assertIn('Exact page', first['shell'])
        second = early(2, True)
        self.assertIn('/p/2/1041.png', second.get('preload', ''), list(second))
        self.assertIn('width:510px;height:710px', second['shell'])
        self.assertNotIn('width:390px', second['shell'])
        self.assertFalse((self.catalog.root / url_hash(url)).exists())
        full = asyncio.run(main.extension_stream(_Stream(url, data, page=2, viewport='720x2'), BackgroundTasks()))
        self.assertIn('width:390px;height:540px', full['shell'])
        stored = self.catalog.source_pdf(url_hash(url))
        self.assertEqual(base64.b64decode(second['png']),
                         self.reader._run(main.pdfium_doc.render_png, str(stored), 1, 1041))

    def test_jump_reads_a_longer_original_or_three_small_sections_but_never_both(self):
        url = 'https://arxiv.org/pdf/2210.09999'
        unit = main._WINDOW
        prefix = b'%PDF-1.4'.ljust(6 * unit, b'x')
        tail = b'%%EOF'.rjust(1024, b'x')
        blocks = [(2 * unit, 1024), (3 * unit, 1024), (6 * unit, 1024)]

        def attempt(total, head, extra, page=3):
            request = _Stream(url, prefix[:head], tail, *(b'a' * length for _, length in extra),
                              page=page, total=total, headBytes=head, tailBytes=len(tail), extra=extra)
            return asyncio.run(main.extension_landing(request))

        with patch.object(main, '_landing', return_value={'landing': 3}) as render:
            self.assertEqual(attempt(7 * unit, len(prefix), []), {'landing': 3})
            self.assertEqual(render.call_args.args[-1], [(0, prefix), (7 * unit - len(tail), tail)])
            self.assertEqual(attempt(9 * unit, unit, blocks), {'landing': 3})
            supplied = render.call_args.args[-1][2:]
            self.assertEqual([(base, len(data)) for base, data in supplied], blocks)
            for total, head, extra, page in [
                (7 * unit, 2 * unit, [], 1),
                (7 * unit, len(prefix) + 1, [], 3),
                (7 * unit, 2 * unit, blocks[1:], 3),
                (9 * unit, 2 * unit, [], 3),
                (9 * unit, unit, blocks, 1),
                (7 * unit, unit, blocks, 3),
                (9 * unit, unit, blocks + [(7 * unit, 1024)], 3),
                (9 * unit, unit, [(2 * unit, 2 * unit), (6 * unit, 1)], 3),
                (9 * unit, unit, blocks[:2] + [(3 * unit + 512, 1024)], 3),
            ]:
                with self.subTest(total=total, head=head, extra=extra, page=page), self.assertRaises(HTTPException):
                    attempt(total, head, extra, page)
            self.assertEqual(render.call_count, 2)
        self.assertFalse((self.catalog.root / url_hash(url)).exists())

    def test_long_cover_prefix_requires_only_sections_in_the_last_megabyte(self):
        url = 'https://arxiv.org/pdf/2222.12345'
        unit = main._WINDOW
        size = 8 * unit
        prefix = b'%PDF-1.4'.ljust(4 * unit + 1, b'x')
        tail = b'%%EOF'.rjust(128 * 1024, b'x')
        boundary = size - unit
        extra = [(boundary, unit - len(tail))]

        def attempt(head=4 * unit, intervals=extra, total=size, page=1):
            request = _Stream(url, prefix[:head], tail, *(b'x' * n for _, n in intervals),
                              page=page, total=total, headBytes=head, tailBytes=len(tail), extra=intervals)
            return asyncio.run(main.extension_landing(request))

        with patch.object(main, '_landing', return_value={'landing': 1}) as render:
            self.assertEqual(attempt(), {'landing': 1})
            sections = render.call_args.args[-1]
            self.assertEqual(sum(len(data) for _, data in sections), 5 * unit)
            self.assertEqual(sections[0], (0, prefix[:-1]))
            self.assertEqual(attempt(intervals=[(boundary, 1024), (boundary + 2048, 1024)], page=0),
                             {'landing': 1})
            for options in [dict(head=4 * unit + 1), dict(intervals=[]), dict(page=2),
                            dict(intervals=[(boundary - 1, 1024)]), dict(intervals=[(boundary, unit)]),
                            dict(intervals=[(boundary, 1024), (boundary + 512, 1024)]),
                            dict(total=size - 1, intervals=[(boundary, 1024)])]:
                with self.subTest(**options), self.assertRaises(HTTPException):
                    attempt(**options)
            self.assertEqual(render.call_count, 2)
        self.assertFalse((self.catalog.root / url_hash(url)).exists())

    def test_landing_rejects_missing_resources_and_never_fills_the_gap_with_zeros(self):
        data = section_pdf(in_gap=True)
        url = 'https://arxiv.org/pdf/2311.12345'
        parts = (data[:main._WINDOW], data[-main._WINDOW:])
        request = _Stream(url, *parts, total=len(data), viewport='900x2')
        needed = asyncio.run(main.extension_landing(request))
        self.assertNotIn('shell', needed)
        deferred = _Stream(url, *parts, total=len(data), viewport='900x2', deferSizes=True)
        self.assertEqual(asyncio.run(main.extension_landing(deferred)), needed)
        offset = needed['need']
        self.assertTrue(main._WINDOW <= offset < len(data) - main._WINDOW)
        extra = data[offset:offset + 4096]
        request = _Stream(url, *parts, extra, total=len(data), viewport='900x2', extra=[[offset, len(extra)]])
        self.assertIn('First page', asyncio.run(main.extension_landing(request))['shell'])
        self.assertFalse((self.catalog.root / url_hash(url)).exists())
        for bad in (_Stream(url, *parts, b'x', total=len(data)), _Stream(url, parts[0], total=len(data)),
                    _Stream(url, *parts, total=len(data), tailBytes=0),
                    _Stream(url, *parts, total=len(data), headBytes=0),
                    _Stream(url, *parts, total=len(data), headBytes=main._WINDOW + 1),
                    _Stream(url, *parts, total=len(data), tailBytes=main._WINDOW + 1),
                    _Stream(url, *parts, total=len(data), tailBytes=-5),
                    _Stream(url, *parts, total=len(data), tailBytes=640 * 1024),
                    _Stream(url, *parts, total=sources.MAX_BYTES + 1), _Stream(url, *parts, total=10),
                    _Stream(url, *parts, total=len(data), page=-1), _Stream('file:///a', *parts, total=len(data)),
                    _Stream(url, *parts, total=len(data), extra=[[0, 128]]),
                    _Stream(url, *parts, total=len(data), extra=[[offset, 64], [offset + 32, 64]]),
                    _Stream(url, *parts, total=len(data), extra=[[offset, -10]]),
                    _Stream(url, *parts, total=len(data), extra=[[offset, 0]]),
                    _Stream(url, *parts, total=len(data), extra=[[offset, 1]] * 3)):
            with self.assertRaises(HTTPException):
                asyncio.run(main.extension_landing(bad))
        self.catalog.set_disabled(url_hash(url), True)
        with self.assertRaises(HTTPException) as error:
            asyncio.run(main.extension_landing(request))
        self.assertEqual(error.exception.status_code, 409)

    def test_local_file_address_answers_its_reader(self):
        answer = self.locate(self.path.as_uri() + '#page=2')
        self.assertRegex(answer['reader'], r'^/r/[a-f0-9]{16}/\?local=')
        self.assertEqual(answer['hash'], answer['reader'].split('/')[2])
        self.assertEqual(main.extension_address(answer['hash']), {'url': self.path.as_uri(), 'disabled': False})

    def test_disabled_local_file_is_left_to_the_browser_with_the_marker(self):
        hash_ = self.locate(self.path.as_uri())['hash']
        self.catalog.set_disabled(hash_, True)
        answer = self.locate(self.path.as_uri())
        self.assertEqual(answer, {'native': self.path.as_uri() + '?_pdfvw=passthrough'})
        self.assertTrue(main.extension_address(hash_)['disabled'])

    def test_locate_with_viewport_honors_saved_and_explicit_pages(self):
        url = self.path.as_uri()
        legacy = self.locate(url)
        self.assertEqual(set(legacy), {'reader', 'hash'})
        hash_ = legacy['hash']
        source = self.catalog.source_pdf(hash_)
        self.reader.text_range(hash_, source, 0)
        state.put(hash_, 'position', {'page': 3}, 100)
        state.put(hash_, 'zoom', '1.5', 101)
        for requested, landing in ((0, 3), (2, 2)):
            width = (599 + landing) * 3
            bitmap = self.reader.raster(hash_, source, landing, width)
            tasks = BackgroundTasks()
            request = main.ExtensionLocateRequest(url=url, page=requested, viewport='1200x2')
            answer = main.extension_locate(request, _Request(), tasks)
            self.assertEqual(answer['hash'], hash_)
            self.assertIn(f'/p/{landing}/{width}.png', answer['preload'])
            self.assertIn(answer['preload'].rsplit('/', 1)[0] + '/', answer['shell'])
            self.assertEqual(base64.b64decode(answer['png']), bitmap.read_bytes())
            self.assertEqual(len(tasks.tasks), 1)
            self.assertEqual(tasks.tasks[0].args, (hash_, 'reader'))
        self.assertFalse(self.reader.shell_path(hash_).exists())

    def test_reopening_a_tiled_page_preloads_only_its_overview(self):
        url = self.path.as_uri()
        hash_ = self.locate(url)['hash']
        source = self.catalog.source_pdf(hash_)
        for zoom in ('3.35', '9.8'):
            page, width = main._first_raster(hash_, source, '1352x2', 1, {'zoom': {'value': zoom}})
            self.assertEqual(page, 1)
            self.assertEqual(width, 1224)  # floor(sqrt(2M * 600 / 800))
            self.assertLess(width * width * 800 / 600, 2_000_000)

    def test_failed_inline_shell_falls_back_without_recording_two_visits(self):
        url = self.path.as_uri()
        expected = self.locate(url)
        tasks = BackgroundTasks()
        request = main.ExtensionLocateRequest(url=url, viewport='invalid')
        with patch.object(self.reader, 'opening_shell', side_effect=OSError('retry')):
            self.assertEqual(main.extension_locate(request, _Request(), tasks), expected)
        self.assertFalse(tasks.tasks)

    def test_unusable_legacy_position_cannot_block_open(self):
        url = self.path.as_uri()
        hash_ = self.locate(url)["hash"]
        request = main.ExtensionLocateRequest(url=url, viewport="1200x2")
        for i, value in enumerate((None, "old", {"page": "bad"}, {"page": 2 ** 80})):
            state.put(hash_, "position", value, 100 + i)
            answer = main.extension_locate(request, _Request(), BackgroundTasks())
            self.assertIn("/p/1/", answer["preload"])
            self.assertIn("shell", answer)
            self.assertTrue(main._LocateResponse(answer).body)

    def test_a_deleted_local_file_is_read_from_its_snapshot(self):
        hash_ = self.locate(self.path.as_uri())['hash']
        snapshot = self.catalog.cached_source(hash_)
        self.path.unlink()
        self.assertEqual(main.extension_address(hash_), {'url': None, 'disabled': False})
        self.assertEqual(self.catalog.native_source(hash_).value, snapshot)
        self.assertIn(hash_, main._native_browser_url_for_hash(hash_, _Request()))
        # Opened from another folder too: that file still has its address.
        copy = self.root / 'Copy.pdf'
        self.path.write_bytes(pdf(3))
        copy.write_bytes(pdf(3))
        self.assertEqual({self.locate(p.as_uri())['hash'] for p in (copy, self.path)}, {hash_})
        self.path.unlink()
        self.assertEqual(main.extension_address(hash_)['url'], copy.as_uri())

    def test_turning_the_reader_off_keeps_the_address_of_a_link(self):
        link = self.root / 'Course'
        link.symlink_to(self.root, target_is_directory=True)
        opened = (link / self.path.name).as_uri()
        self.assertEqual(main.extension_address(self.locate(opened)['hash'])['url'], opened)
        answer = main.extension_toggle(main.ExtensionToggleRequest(url=opened), _Request())
        self.assertTrue(answer['disabled'])
        self.assertEqual(answer['target_url'], opened)

    def test_the_toolbar_button_in_chromes_viewer_never_turns_the_reader_off(self):
        url = 'https://papers.test/pdf/2401.00003'
        hash_ = self.store_remote(url)
        def toggle(native):
            main.extension_toggle(main.ExtensionToggleRequest(url=url, native=native), _Request())
            return self.catalog.is_disabled(hash_)
        self.assertEqual([toggle(True), toggle(True), toggle(False), toggle(True)], [False, False, True, False])

    def test_the_original_pdf_is_never_an_old_copy_from_the_browsers_cache(self):
        web = 'https://papers.test/pdf/2401.00004'
        hash_ = self.store_remote(web)
        local = self.locate(self.path.as_uri())['hash']
        self.catalog.set_disabled(local, True)
        for name, response in {
            'hash': main.native_pdf(hash_, None, None), 'url': main.native_pdf(None, None, web),
            'path': main.native_pdf(None, str(self.path), None), 'disabled': main._view_path(str(self.path)),
        }.items():
            with self.subTest(name):
                self.assertEqual(response.media_type, 'application/pdf')
                self.assertEqual(response.headers.get('cache-control'), 'no-cache')

    def test_missing_local_file_is_left_to_the_browser(self):
        answer = self.locate((self.root / 'gone.pdf').as_uri())
        self.assertNotIn('reader', answer)
        self.assertTrue(answer['native'].endswith('?_pdfvw=passthrough'))

    def test_stored_remote_document_revalidates_before_answering(self):
        url = 'https://papers.test/pdf/2401.00001'
        hash_ = self.store_remote(url)
        with patch.object(main.sources, 'download', return_value='paper.pdf') as download:
            answer = self.locate(url + '?download=1#page=4')
        download.assert_called_once_with(url + '?download=1', self.catalog.root / hash_ / '_source')
        self.assertEqual(answer, {'reader': f'/r/{hash_}/', 'hash': hash_})
        self.assertEqual(main.extension_address(hash_)['url'], url + '?download=1')

    def test_a_document_the_browser_hands_over_later_opens_on_the_usual_origin(self):
        # The extension calls the daemon on 127.0.0.1; preferences and fonts are localhost's.
        url = 'https://gated.test/notes.pdf'
        with patch.object(main.sources, 'download', side_effect=sources.SourceError('sign-in page')), \
                patch.object(main, '_request_relay') as relay:
            self.assertEqual(self.locate(url), {'native': url + '?_pdfvw=passthrough'})
        self.assertEqual(relay.call_args.args[-1], 'http://localhost:7435')

    def test_disabled_remote_document_is_left_to_the_browser(self):
        url = 'https://papers.test/pdf/2401.00002'
        self.catalog.set_disabled(self.store_remote(url), True)
        self.assertEqual(self.locate(url), {'native': url + '?_pdfvw=passthrough'})

    def test_only_web_and_file_addresses_are_located(self):
        for url in ('chrome://settings', 'ftp://host/a.pdf', 'file://otherhost/a.pdf'):
            with self.assertRaises(HTTPException):
                self.locate(url)


if __name__ == '__main__':
    unittest.main()
