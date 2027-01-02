"""Local PDF lifecycle: generated documents only; no personal cache access."""
import asyncio
import os
import pathlib
import shutil
import tempfile
import unittest
from unittest.mock import patch
from fastapi import HTTPException
from starlette.requests import Request
import main
import state
import visits
from catalog import CacheCatalog
from reader import Reader
from test_reader import _pdf


def pdf(pages, tag=''):
    return _pdf([b'<< /Type /Catalog /Pages 2 0 R >>',
        ('<< /Type /Pages /Kids [' + ' '.join(f'{i+3} 0 R' for i in range(pages)) + f'] /Count {pages} >>').encode(),
        *[f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {600+i} 800] /Tag ({tag}) >>'.encode() for i in range(pages)]])


class LocalFiles(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.catalog = CacheCatalog(self.root / 'cache')
        self.reader = Reader(self.catalog.root)
        self.patches = [patch.object(main, 'catalog', self.catalog), patch.object(main, 'reader', self.reader),
                        patch.object(state, 'DB_PATH', self.root / 'state.db')]
        for p in self.patches: p.start()
        self.path = self.root / 'draft.pdf'
        self.path.write_bytes(pdf(4))

    def tearDown(self):
        for p in reversed(self.patches): p.stop()
        if self.reader._pool is not None:
            self.reader._pool.shutdown()
        self.tmp.cleanup()

    def open(self, path=None):
        response = main._view_path(str(path or self.path))
        return response.headers['location'].split('/')[2]

    def test_changed_path_inherits_clamped_state_and_collects_derived_data(self):
        old = self.open()
        state.put(old, 'position', {'page': 4}, 100)
        state.put(old, 'marks', {'a': {'page': 3, 'ts': 101}}, 101)
        state.put(old, 'zoom', '1.5', 102)
        (self.catalog.root / old / 'ocr.json').write_text('derived')
        self.path.write_bytes(pdf(2))
        new = self.open()
        self.assertNotEqual(old, new)
        self.assertEqual(state.get_all(new)['position']['value']['page'], 2)
        self.assertEqual(state.get_all(new)['marks']['value']['a']['page'], 2)
        self.assertEqual(state.get_all(new)['zoom']['value'], '1.5')
        self.assertFalse((self.catalog.root / old).exists())

    def test_a_pin_saved_while_the_old_version_goes_reaches_the_new_one(self):
        def pin(name):
            return {'id': name, 'number': 1, 'page': 1, 'ts': 1}
        old = self.open()
        delete = self.catalog.delete

        def saved_meanwhile(hash_):
            state.put(hash_, 'pins', [pin('during')], 1)
            return delete(hash_)
        self.path.write_bytes(pdf(2))
        with patch.object(self.catalog, 'delete', saved_meanwhile):
            new = self.open()
        state.put(old, 'pins', [pin('after')], 1)
        self.assertEqual({p['id'] for p in state.get_all(new)['pins']['value']}, {'during', 'after'})

    def test_a_draft_replaced_by_a_document_already_here_leaves_that_one_alone(self):
        draft = self.open()
        reference = self.root / 'reference.pdf'
        reference.write_bytes(pdf(2))
        known = self.open(reference)
        state.put(known, 'marks', {'a': {'page': 2, 'ts': 1}}, 1)
        self.path.write_bytes(pdf(2))
        self.assertEqual(self.open(), known)
        state.put(draft, 'marks', {'a': {'page': 1, 'ts': 2}}, 2)
        self.assertEqual(state.get_all(known)['marks']['value']['a']['page'], 2)

    def test_a_copy_of_the_old_version_keeps_its_state_to_itself(self):
        def pins(hash_):
            return [p['id'] for p in state.get_all(hash_)['pins']['value'] if 'id' in p]
        copy = self.root / 'copy.pdf'
        copy.write_bytes(self.path.read_bytes())
        shared = self.open()
        self.assertEqual(self.open(copy), shared)
        state.put(shared, 'pins', [{'id': 'a', 'number': 1, 'page': 1, 'ts': 1}], 1)
        self.path.write_bytes(pdf(2))
        new = self.open()
        state.put(shared, 'pins', [{'removed': 'a', 'ts': 2}], 2)
        self.assertEqual((pins(shared), pins(new)), ([], ['a']))
        # The last file with those bytes changes as well, and then one has them again.
        copy.write_bytes(pdf(3))
        third = self.open(copy)
        copy.write_bytes(pdf(4))
        self.assertEqual(self.open(copy), shared)
        state.put(shared, 'pins', [{'id': 'b', 'number': 1, 'page': 1, 'ts': 3}], 3)
        self.assertEqual((pins(shared), pins(third)), (['b'], []))

    def test_a_new_version_keeps_its_name_and_reading_history(self):
        with patch.object(visits, 'DB_PATH', self.root / 'visits.db'):
            visits.init()
            self.catalog.activity = visits
            old = self.open()
            self.catalog.rename(old, 'Thesis, chapter 2')
            for _ in range(2): visits.record(old, 'reader')
            before = visits.all_frecency()[old]
            self.path.write_bytes(pdf(2))
            new = self.open()
            self.assertNotEqual(old, new)
            self.assertEqual(self.catalog.entry_name(new), 'Thesis, chapter 2')
            self.assertEqual(visits.all_frecency(), {new: before})
            # A copy elsewhere keeps the old version, with its own history.
            copy = self.root / 'copy.pdf'; copy.write_bytes(self.path.read_bytes())
            self.assertEqual(self.open(copy), new)
            self.path.write_bytes(pdf(3))
            third = self.open()
            self.assertEqual(self.catalog.entry_name(third), 'Thesis, chapter 2')
            self.assertEqual(list(visits.all_frecency()), [new])

    def test_visits_are_kept_again_after_the_cache_is_thrown_away(self):
        with patch.object(visits, 'DB_PATH', self.catalog.root / 'visits.db'):
            self.catalog.root.mkdir()
            visits.init()
            visits.record(self.open(), 'reader')
            shutil.rmtree(self.catalog.root)
            visits.record(self.open(), 'reader')
            self.assertEqual(visits.summary()['total_visits'], 1)

    def test_a_moved_file_names_its_next_version_after_itself(self):
        old = self.open()
        moved = self.root / 'final.pdf'; self.path.rename(moved)
        self.assertEqual(self.open(moved), old)
        moved.write_bytes(pdf(2))
        self.assertEqual(self.catalog.entry_name(self.open(moved)), 'final')

    def test_a_moved_or_copied_file_is_called_what_it_is_called_now(self):
        old = self.open()
        def titles():
            row, = [r for r in self.catalog.finder_entries({}) if r['hash'] == old]
            entry, = [e for e in self.catalog.list_entries() if e['hash'] == old]
            return {main._reader_title(old, self.catalog.source_pdf(old)), row['title'], row['name'], entry['name']}
        self.assertEqual(titles(), {'draft'})
        moved = self.root / 'final.pdf'; self.path.rename(moved)
        self.assertEqual(self.open(moved), old)
        self.assertEqual(titles(), {'final'})
        copy = self.root / 'submitted.pdf'; copy.write_bytes(moved.read_bytes())
        self.assertEqual(self.open(copy), old)
        self.assertEqual(titles(), {'submitted'})
        # A name chosen with :rename stays, wherever the file goes.
        self.catalog.rename(old, 'Thesis')
        self.assertEqual(self.open(moved), old)
        self.assertEqual(titles(), {'Thesis'})

    def test_a_moved_file_keeps_the_title_of_its_document(self):
        old = self.open()
        meta = {'title': 'A Study of Invented Things', 'heading': None}
        with patch.object(self.reader, 'meta', return_value=meta):
            source = self.catalog.source_pdf(old)
            self.assertEqual(main._reader_title(old, source), meta['title'])
            moved = self.root / 'final.pdf'; self.path.rename(moved)
            self.assertEqual(self.open(moved), old)
            self.assertEqual(main._reader_title(old, source), meta['title'])

    def test_a_date_given_as_name_is_shown_and_a_hash_is_not(self):
        old = self.open()
        source = self.catalog.source_pdf(old)
        (self.catalog.root / old / 'meta.json').write_text('{"title": "A Study of Invented Things"}')
        def titles():
            row, = self.catalog.finder_entries({})
            return main._reader_title(old, source), row['title']
        with patch.object(self.reader, 'meta', return_value={'title': 'A Study of Invented Things'}):
            main.rename_entry(old, main.RenameRequest(name='20261231'))
            self.assertEqual(titles(), ('20261231',) * 2)
            # A converted entry without a file name is called by its hash.
            self.catalog.mappings_path.write_text(f'1\t{self.path}\t{old}\t\n')
            self.assertEqual(self.catalog.entry_name(old), old)
            self.assertEqual(titles(), ('A Study of Invented Things',) * 2)

    def test_a_file_can_be_given_the_name_it_had_before_it_moved(self):
        old = self.open()
        moved = self.root / 'final.pdf'; self.path.rename(moved)
        self.assertEqual(self.open(moved), old)
        self.assertTrue(main.rename_entry(old, main.RenameRequest(name='draft'))['renamed'])
        self.assertEqual(self.catalog.entry_name(old), 'draft')
        moved.write_bytes(pdf(2))
        new = self.open(moved)
        self.assertEqual(self.catalog.entry_name(new), 'draft')
        # The name of the file itself is no choice: it follows the file again.
        main.rename_entry(new, main.RenameRequest(name='final'))
        submitted = self.root / 'submitted.pdf'; moved.rename(submitted)
        self.assertEqual(self.catalog.entry_name(self.open(submitted)), 'submitted')

    def test_a_copy_is_called_after_itself_once_the_first_file_has_a_new_version(self):
        old = self.open()
        copy = self.root / 'submitted.pdf'; copy.write_bytes(self.path.read_bytes())
        self.assertEqual(self.open(copy), old)
        self.path.write_bytes(pdf(2))
        self.assertEqual(self.catalog.entry_name(self.open()), 'draft')
        self.assertEqual(self.catalog.entry_name(old), 'submitted')
        copy.write_bytes(pdf(3))
        self.assertEqual(self.catalog.entry_name(self.open(copy)), 'submitted')

    def test_open_tab_snapshot_does_not_change_before_validated_reopen(self):
        old = self.open()
        snapshot = self.catalog.source_pdf(old)
        original = snapshot.read_bytes()
        stamp = self.catalog.local_stamp(self.path)
        self.path.write_bytes(pdf(2))
        self.assertEqual(snapshot.read_bytes(), original)
        self.assertEqual(main.local_file_check(str(self.path), stamp)['status'], 'changed')
        self.assertEqual(main.local_file_current(old)['path'], str(self.path))
        self.open()  # the new version replaces the entry
        with self.assertRaises(HTTPException) as gone:
            main.local_file_current(old)
        self.assertEqual(gone.exception.status_code, 404)

    def test_a_touched_or_identically_saved_file_is_not_a_new_version(self):
        old = self.open()
        stamp = self.catalog.local_stamp(self.path)
        os.utime(self.path, ns=(1, 1))
        touched = main.local_file_check(str(self.path), stamp, old)
        self.assertEqual(touched, {'status': 'unchanged', 'stamp': self.catalog.local_stamp(self.path)})
        replacement = self.root / 'copy.pdf'
        replacement.write_bytes(self.path.read_bytes())
        replacement.replace(self.path)
        self.assertEqual(main.local_file_check(str(self.path), stamp, old)['status'], 'unchanged')
        (self.root / 'first.pdf').write_bytes(self.path.read_bytes())
        # Another tab opened the next version; this one still shows the old.
        self.path.write_bytes(pdf(2))
        self.open()
        self.assertEqual(main.local_file_check(str(self.path), stamp, old)['status'], 'changed')
        # Its bytes are back, but its entry has been collected.
        os.replace(self.root / 'first.pdf', self.path)
        self.assertEqual(main.local_file_check(str(self.path), stamp, old)['status'], 'changed')

    def test_other_bytes_of_the_same_size_and_time_are_a_new_version(self):
        self.path.write_bytes(pdf(4, 'a')); os.utime(self.path, ns=(1, 1))
        old = self.open()
        stamp = self.catalog.local_stamp(self.path)
        self.assertEqual(main.local_file_check(str(self.path), '', old)['status'], 'unchanged')
        self.path.write_bytes(pdf(4, 'b')); os.utime(self.path, ns=(1, 1))
        self.assertEqual(main.local_file_check(str(self.path), stamp, old)['status'], 'changed')

    def test_other_path_reference_keeps_snapshot_and_does_not_inherit_unrelated_state(self):
        old = self.open()
        other = self.root / 'other.pdf'; other.write_bytes(self.path.read_bytes())
        self.assertEqual(self.open(other), old)
        self.path.write_bytes(pdf(2))
        new = self.open()
        self.assertTrue((self.catalog.root / old).exists())
        self.assertEqual(self.catalog.source_pdf(old).read_bytes(), other.read_bytes())
        unrelated = self.root / 'unrelated.pdf'; unrelated.write_bytes(pdf(1, 'unrelated'))
        identity = self.open(unrelated)
        self.assertEqual(state.get_all(identity), {})
        state.put(identity, 'zoom', '2', 12)
        state.put(new, 'zoom', '3', 15)
        self.path.write_bytes(unrelated.read_bytes())
        self.assertEqual(self.open(), identity)
        self.assertEqual(state.get_all(identity)['zoom']['value'], '2')

    def test_raw_and_query_share_entry(self):
        old = self.open()
        request = Request({'type': 'http', 'query_string': self.path.as_uri().encode(), 'headers': []})
        raw = main.view_file_raw(request)
        self.assertIn('/r/' + old + '/', raw.headers['location'])

    def test_moved_renamed_and_symlink_preserve_identity_and_file_url(self):
        old = self.open()
        moved = self.root / 'renamed.pdf'; self.path.rename(moved)
        self.assertEqual(self.open(moved), old)
        alias = self.root / 'alias.pdf'; alias.symlink_to(moved)
        self.assertEqual(self.open(alias), old)
        self.assertIn(str(alias), [e['path'] for e in self.catalog.extension_entries()])
        self.catalog.set_disabled(old, True)
        self.assertTrue(self.catalog.is_disabled(self.catalog.local_entry(alias)))
        self.assertEqual(self.catalog.native_source(old).value, alias)

    def test_disabled_unregistered_symlink_raw_route_keeps_original_url(self):
        old = self.open()
        self.catalog.set_disabled(old, True)
        alias = self.root / 'disabled alias.pdf'; alias.symlink_to(self.path)
        request = Request({'type': 'http', 'scheme': 'http', 'server': ('localhost', 7444),
            'path': '/view-file-raw', 'query_string': alias.as_uri().encode(), 'headers': []})
        with patch.object(main, '_queue_navigate_signal') as navigate, patch.object(main, '_queue_extension_sync_signal'):
            main.view_file_raw(request)
        self.assertEqual(navigate.call_args.args[1], alias.as_uri())
        self.assertIn(str(alias), [e['path'] for e in self.catalog.extension_entries()])

    def test_a_path_or_address_that_cannot_be_is_refused(self):
        closed = self.root / 'closed'
        closed.mkdir(mode=0)
        bad = 'http://[::1/x.pdf'
        body = Request({'type': 'http', 'method': 'POST', 'headers': []}, unittest.mock.AsyncMock(
            return_value={'type': 'http.request', 'body': b'{no json', 'more_body': False}))
        paths = {'below a file': f'{self.path}/x.pdf', 'no such user': '~nouser-here/x.pdf', 'NUL': 'a\0b.pdf',
                 'closed folder': str(closed / 'x.pdf')}
        for name, visit in {
            **{f'native, {name}': lambda path=path: main.native_pdf(None, path, None) for name, path in paths.items()},
            **{f'view, {name}': lambda path=path: main.view(path, None) for name, path in paths.items()},
            **{f'check, {name}': lambda path=path: main.local_file_check(path) for name, path in paths.items()},
            'native address': lambda: main.native_pdf(None, None, bad),
            'raw file address': lambda: main.view_file_raw(
                Request({'type': 'http', 'method': 'GET', 'headers': [], 'query_string': b'file://[x/a.pdf'})),
            'locate': lambda: main.extension_locate(main.ExtensionLocateRequest(url=bad), None),
            'locate file': lambda: main.extension_locate(main.ExtensionLocateRequest(url='file://[x/a.pdf'), None),
            'claim': lambda: main.extension_open(main.ExtensionOpenRequest(url=bad)),
            'toggle': lambda: main.extension_toggle(main.ExtensionToggleRequest(url=bad), None),
            'file access': lambda: asyncio.run(main.extension_file_access(body)),
        }.items():
            with self.subTest(name):
                with self.assertRaises(HTTPException) as refused:
                    visit()
                self.assertIn(refused.exception.status_code, (400, 404))

    def test_a_pdf_left_to_chrome_stays_there_when_it_is_renamed(self):
        old = self.open()
        self.catalog.set_disabled(old, True)
        renamed = self.root / 'final.pdf'; self.path.rename(renamed)
        for _ in range(2):
            response = main._view_path(str(renamed))
            self.assertEqual((response.status_code, response.media_type), (200, 'application/pdf'))

    def test_deleted_file_keeps_open_snapshot_and_poll_reports_missing(self):
        old = self.open(); data = self.path.read_bytes(); self.path.unlink()
        self.assertEqual(self.catalog.source_pdf(old).read_bytes(), data)
        self.assertEqual(main.local_file_check(str(self.path))['status'], 'missing')
        with self.assertRaises(HTTPException) as error: self.open()
        self.assertEqual(error.exception.status_code, 404)

    def test_truncated_and_mutating_files_never_replace_snapshot(self):
        old = self.open()
        self.path.write_bytes(b'%PDF-1.7\n')
        with self.assertRaises(HTTPException) as error: self.open()
        self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.catalog.local_entry(self.path), old)
        self.path.write_bytes(pdf(2))
        validate = self.reader._run

        def change_during_validation(*args):
            result = validate(*args)
            self.path.write_bytes(pdf(3))
            return result

        with patch.object(self.reader, '_run', side_effect=change_during_validation):
            with self.assertRaises(HTTPException): self.open()
        self.assertEqual(self.catalog.local_entry(self.path), old)
        self.path.write_bytes(b'%PDF-1.7\nnot a valid PDF\n%%EOF')
        with self.assertRaises(HTTPException): self.open()
        self.assertEqual(self.catalog.local_entry(self.path), old)

    def test_unicode_and_long_path(self):
        parent = self.root
        for i in range(6): parent /= ('long-' + str(i)) * 20
        parent.mkdir(parents=True)
        name = parent / 'Résumé 数学 # & %.pdf'; name.write_bytes(pdf(1))
        hash_ = self.open(name)
        self.assertEqual(self.catalog.local_entry(name), hash_)
        self.assertEqual(main.local_file_check(str(name), self.catalog.local_stamp(name))['status'], 'unchanged')

    def test_file_access_hint(self):
        async def body(): return {'allowed': False}
        class R: json = staticmethod(body)
        with patch.object(main, '_file_scheme_access', None):
            asyncio.run(main.extension_file_access(R()))
            self.assertFalse(main.healthz()['file_scheme_access'])
            self.assertIn('Allow access to file URLs', main.healthz()['file_access_hint'])
