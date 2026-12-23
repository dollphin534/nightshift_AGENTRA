"""Focused tests for the descriptor-based snapshot helper."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


SCRIPT = Path(__file__).resolve().parents[1] / 'src' / 'snapshot.py'
spec = importlib.util.spec_from_file_location('snapshot_helper', SCRIPT)
snapshot_helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(snapshot_helper)


@unittest.skipUnless(hasattr(os, 'O_NOFOLLOW') and hasattr(os, 'O_DIRECTORY'),
                     'descriptor traversal requires POSIX open flags')
class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        # On macOS the temporary directory may itself be under a symlink.
        self.root = Path(os.path.realpath(self.temp.name))

    def capture(self, root=None, identity=None):
        root = self.root if root is None else root
        info = os.stat(root)
        identity = identity or (info.st_dev, info.st_ino)
        records = []
        snapshot_helper.snapshot(str(root), *identity, records.append)
        return records

    def assert_unsafe(self, message, root=None, identity=None):
        with self.assertRaisesRegex(snapshot_helper.UnsafeSnapshot, '^' + message + '$'):
            self.capture(root, identity)

    def test_valid_tree_sorted_binary_empty_and_executable(self):
        (self.root / 'z').mkdir()
        (self.root / 'z' / 'empty').write_bytes(b'')
        executable = self.root / 'a'
        executable.write_bytes(b'\x00\xffhello\n')
        executable.chmod(0o700)
        (self.root / 'plain').write_bytes(b'data')
        (self.root / 'plain').chmod(0o600)
        self.assertEqual(self.capture(), [
            {'file': ['a'], 'executable': True,
             'data': base64.b64encode(b'\x00\xffhello\n').decode('ascii')},
            {'file': ['plain'], 'executable': False, 'data': 'ZGF0YQ=='},
            {'directory': ['z']},
            {'file': ['z', 'empty'], 'executable': False, 'data': ''},
        ])

    def test_excluded_names_are_skipped_before_inspection_at_each_level(self):
        for name in ('.env', '.ENV.production', '.git', 'credentials.json',
                     'secret.KEY', 'id_rsa.pub', '.ssh'):
            (self.root / name).symlink_to('missing')
        (self.root / 'nested').mkdir()
        (self.root / 'nested' / '.npmrc').write_text('ignored')
        (self.root / 'nested' / 'secretsauce').write_text('kept')
        self.assertEqual(self.capture(), [
            {'directory': ['nested']},
            {'file': ['nested', 'secretsauce'], 'executable': False, 'data': 'a2VwdA=='},
        ])

    def test_symlink_file_directory_and_dangling_rejected(self):
        (self.root / 'target').mkdir()
        for target in ('target', 'missing'):
            link = self.root / 'link'
            link.symlink_to(target)
            self.assert_unsafe('symlink')
            link.unlink()
        (self.root / 'regular').write_bytes(b'x')
        (self.root / 'link').symlink_to('regular')
        self.assert_unsafe('symlink')

    def test_hardlink_rejected(self):
        original = self.root / 'original'
        original.write_bytes(b'x')
        try:
            os.link(original, self.root / 'other')
        except OSError as error:
            self.skipTest('hardlinks unavailable: {}'.format(error))
        self.assert_unsafe('unsafe')

    @unittest.skipUnless(hasattr(os, 'mkfifo'), 'FIFO unavailable')
    def test_special_file_rejected(self):
        os.mkfifo(self.root / 'pipe')
        self.assert_unsafe('unsafe')

    def test_size_limit_is_cumulative_and_inclusive(self):
        (self.root / 'a').write_bytes(b'123')
        (self.root / 'b').write_bytes(b'45')
        with mock.patch.object(snapshot_helper, 'MAX_BYTES', 5):
            self.assertEqual(len(self.capture()), 2)
        with mock.patch.object(snapshot_helper, 'MAX_BYTES', 4):
            self.assert_unsafe('size')

    def test_root_identity_and_unsafe_paths(self):
        info = os.stat(self.root)
        self.assert_unsafe('changed', identity=(info.st_dev, info.st_ino + 1))
        for path in ('relative', str(self.root / '..'), str(self.root / '.')):
            # pathlib normalizes '.', so use a literal path instead below.
            if path == str(self.root):
                continue
            with self.assertRaises(snapshot_helper.UnsafeSnapshot):
                snapshot_helper.open_root(path)
        with self.assertRaises(snapshot_helper.UnsafeSnapshot):
            snapshot_helper.open_root(str(self.root) + '/.')
        link = self.root.parent / (self.root.name + '-link')
        link.symlink_to(self.root)
        self.addCleanup(link.unlink)
        with self.assertRaises(OSError):
            snapshot_helper.open_root(str(link))

    def test_entry_identity_race_detected(self):
        (self.root / 'entry').write_bytes(b'data')
        real_fstat = os.fstat
        calls = []

        def changed_fstat(fd):
            result = real_fstat(fd)
            calls.append(fd)
            if len(calls) == 2:
                values = list(result)
                values[stat.ST_INO] += 1
                return os.stat_result(values)
            return result

        with mock.patch.object(snapshot_helper.os, 'fstat', side_effect=changed_fstat):
            self.assert_unsafe('changed')
        self.assertEqual(len(calls), 2)

    def test_cli_success_and_error_reporting(self):
        (self.root / 'hello').write_bytes(b'hi')
        info = os.stat(self.root)
        def run(*args):
            return subprocess.run([sys.executable, str(SCRIPT), *args],
                                  text=True, capture_output=True, check=False)
        result = run(str(self.root), str(info.st_dev), str(info.st_ino))
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stderr, '')
        self.assertEqual([json.loads(line) for line in result.stdout.splitlines()], [
            {'file': ['hello'], 'executable': False, 'data': 'aGk='}])
        for args, message in [
            ((str(self.root), str(info.st_dev), str(info.st_ino + 1)), 'changed'),
            ((str(self.root), 'bad', '1'), 'unsafe'),
            ((), 'unsafe'),
            ((str(self.root / 'missing'), '1', '1'), 'unsafe'),
        ]:
            result = run(*args)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, '')
            self.assertEqual(result.stderr, message + '\n')


if __name__ == '__main__':
    unittest.main()
