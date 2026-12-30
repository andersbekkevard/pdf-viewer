"""Privacy, bounded ingestion, redirect correlation and aggregate contracts."""
import asyncio
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import opens

class OpensTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.patch=patch.object(opens,'DB_PATH',Path(self.temp.name)/'opens.db')
        self.patch.start(); self.addCleanup(self.patch.stop)

    def test_summary_and_privacy(self):
        opens.record('a','abcdef','url','reader',ms=20)
        opens.record('b',None,'file','fallback','not-found',30)
        opens.timing('abcdef',dict(load_id='a'*32,first_page_ms=120,text_ms=180,errors=['type-error']))
        s=opens.summary()['1']
        self.assertEqual(s['opens'],2)
        self.assertEqual(s['reader_share'],.5)
        self.assertEqual(s['p95_first_page_ms'],120)
        self.assertEqual(s['fallback_by_class']['not-found']['share'],.5)
        with opens.connect() as db:
            columns=[r[1] for r in db.execute('PRAGMA table_info(opens)')]
        self.assertFalse(set(columns)&{'url','path','name','host'})

    def test_ingestion_rejects_text_and_nonfinite(self):
        for value in (float('nan'),float('inf'),-1,True,'private'):
            with self.assertRaises(ValueError):
                opens.timing('abcdef',dict(load_id='a'*32,first_page_ms=value))
        with self.assertRaises(ValueError):
            opens.timing('abcdef',dict(load_id='a'*32,errors=['private error message']))

    def test_beacon_updates_one_load(self):
        for ms in (None,42,None):
            opens.timing('abcdef',dict(load_id='a'*32,first_page_ms=ms))
        self.assertEqual(opens.summary()['1']['timing_samples'],1)

    def test_not_pdf_is_not_assumed_to_be_a_session(self):
        token=opens._hint.set({})
        try:
            opens.hint(ValueError('response is not a PDF (a sign-in page?)'))
            self.assertEqual(opens._hint.get()['failure'],'not-a-pdf')
        finally:
            opens._hint.reset(token)

    def test_direct_relay_call_has_no_telemetry_side_effect(self):
        @opens.relay
        async def relay(hash_):return True
        with patch.object(opens,'record') as record:
            self.assertTrue(asyncio.run(relay('abcdef')))
            record.assert_not_called()

    def test_write_failure_is_nonfatal(self):
        with patch.object(opens,'connect',side_effect=sqlite3.OperationalError):
            opens.record('a',None,'url','error')

    def request(self,path,query='',status=200,location=''):
        """Answer one GET behind the middleware; the Location the browser gets."""
        class Catalog:
            root=Path(self.temp.name)
            def source_pdf(self,hash_):return None
        async def app(scope,receive,send):
            await send(dict(type='http.response.start',status=status,
                            headers=[(b'location',location.encode())] if location else []))
            await send(dict(type='http.response.body',body=b''))
        messages=[]
        async def send(m):messages.append(m)
        async def receive():return {}
        asyncio.run(opens.OpenMiddleware(app,Catalog())(
            dict(type='http',method='GET',path=path,query_string=query.encode()),receive,send))
        return dict(messages[0]['headers']).get(b'location',b'').decode()

    def rows(self):
        with opens.connect() as db:
            return db.execute('SELECT route,outcome,class,hash FROM opens ORDER BY ts').fetchall()

    def test_redirect_then_shell_is_one_attempt(self):
        for query,target,route in (('url=https://private.invalid/x.pdf','/r/abcdef/','url'),
                                   ('path=/private/x.pdf','/r/abcdef/?local=%2Fprivate%2Fx.pdf&stamp=1%3A2','file')):
            with self.subTest(route):
                location=self.request('/read',query,307,target)
                self.assertTrue(location.startswith(target))
                self.assertEqual(self.rows()[-1],(route,'pending',None,'abcdef'))
                self.request('/r/abcdef/',location.split('?')[1])
                # What the open reader then asks for is not another open.
                for part in ('ocr','icon','dest'):
                    self.request('/r/abcdef/'+part)
                self.assertEqual(self.rows()[-1],(route,'reader',None,'abcdef'))
        s=opens.summary()['1']
        self.assertEqual(s['opens'],2)
        self.assertEqual(s['reader_share'],1)

    def test_a_document_that_is_gone_is_not_a_failure_of_pdfium(self):
        for status,class_ in ((404,'not-found'),(502,'pdfium-failed')):
            self.request('/r/abcdef/',status=status)
            self.assertEqual(self.rows()[-1],('cached reopen','error',class_,'abcdef'))

    def test_a_web_address_with_an_item_called_path_is_not_a_local_file(self):
        self.request('/view-raw','https://private.invalid/dl?id=3&path=foo',307,'/r/abcdef/')
        self.assertEqual(self.rows()[-1][0],'url')
