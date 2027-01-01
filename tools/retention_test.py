import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import retention as tool


class Inventory(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / tool.ROOT
        self.root.mkdir()

    def file(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'private fixture')
        return path

    def cli(self, mode='--report', root=None, fails=False):
        result = subprocess.run([sys.executable, '-B', tool.__file__, mode,
                                 '--stopped-snapshot', root or self.root],
                                capture_output=True, text=True)
        if fails:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, '')
            self.assertTrue(result.stderr.startswith('Refused:'))
            self.assertNotIn('private', result.stderr)
            self.assertNotIn(str(self.root), result.stderr)
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('private', result.stdout)
        self.assertNotIn(str(self.root), result.stdout)
        return json.loads(result.stdout)

    def test_preserve_everything_without_content_or_timestamp_changes(self):
        paths = ['task-workspaces/task-1/.ignored-private', 'task-workspaces/2/in-flight',
                 'task-worktrees/3/.git/refs/heads/pushed', 'task-worktrees/3/unpushed',
                 '.cache/mise/private', '.npm/_cacache/private', '.local/share/pi/store.sqlite',
                 'manolo/project/state/private', '.config/private', 'rollout-backups/private',
                 'chrome/private', 'chromedeps/private', 'base-manolo/private', 'task-repos/private',
                 'harness.sqlite', 'harness.sqlite-wal', 'harness.sqlite-shm']
        files = [self.file(name) for name in paths]
        for path in files:
            path.chmod(0)
        nodes = [self.root, *self.root.rglob('*')]
        def manifest():
            return [(s.st_ino, s.st_size, s.st_mode, s.st_atime_ns, s.st_mtime_ns, s.st_ctime_ns)
                    for s in (p.stat() for p in nodes)]
        before = manifest()
        report = self.cli()
        self.assertEqual(self.cli('--dry-run'), report)
        self.cli('--prune', fails=True)
        self.assertEqual(before, manifest())
        self.assertEqual(report['logicalBytes'], len(files) * len(b'private fixture'))
        self.assertEqual((report['remove'], report['reclaimableBytes']), ([], 0))
        rows = {r['path']: r for r in report['retained']}
        self.assertEqual(rows['task-worktrees/3']['files'], 2)
        self.assertIn('unverified', rows['task-workspaces/2']['retain'])
        self.assertIn('cache', rows['.cache/mise']['retain'])

    def test_unknowns_no_partial_output(self):
        self.cli(fails=True)
        self.file('harness.sqlite')
        for name in ['private', '.cache/private', 'task-worktrees/private\nname',
                     'task-workspaces/123', 'chrome']:
            path = self.file(name)
            self.cli(fails=True)
            path.unlink()

    def test_symlinks_special_files_and_wrong_root(self):
        self.file('harness.sqlite')
        self.cli(root=self.root.parent, fails=True)
        self.cli(root=str(self.root) + '/../' + tool.ROOT, fails=True)
        alias = self.root.parent / 'alias'
        alias.symlink_to(self.root.parent)
        self.cli(root=alias / tool.ROOT, fails=True)
        link = self.root / 'manolo'
        link.symlink_to(self.root)
        self.cli(fails=True)
        link.unlink()
        link.mkdir()
        os.mkfifo(link / 'private')
        self.cli(fails=True)

    def test_mount_id_even_on_same_device(self):
        from types import SimpleNamespace
        def info(mount):
            return SimpleNamespace(stx_dev=1, stx_mnt_id=mount, stx_ino=5, stx_ctime_ns=0)
        with self.assertRaisesRegex(tool.Refuse, 'mount boundary'):
            tool.same_mount(info(1), info(2))

    def test_limits_and_io_failure(self):
        self.file('manolo/project/private')
        self.file('harness.sqlite')
        for limit in ('DEPTH', 'ROWS', 'LIMIT'):
            with patch.object(tool, limit, 1), self.assertRaisesRegex(tool.Refuse, 'limit'):
                tool.snapshot(str(self.root))
        with patch.object(os, 'scandir', side_effect=PermissionError), self.assertRaises(PermissionError):
            tool.snapshot(str(self.root))


if __name__ == '__main__':
    unittest.main()
