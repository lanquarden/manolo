"""Offline inventory only. See docs/retention.md before use."""
import json
import os
import re
import stat
import sys
from contextlib import contextmanager

ROOT = 'manolo-retention-snapshot'
LIMIT = 100_000
DEPTH = 48
ROWS = 4096
TASKS = {'task-workspaces', 'task-worktrees'}
TREES = {
    'task-repos': 'mirror or unique Git objects', 'base-manolo': 'checkout and local changes',
    'rollout-backups': 'rollback evidence', 'chrome': 'browser runtime',
    'chromedeps': 'browser dependencies', '.local': 'stock data and toolchains',
    '.config': 'configuration and plugins', 'manolo': 'project and install state',
}
LEDGERS = {'harness.sqlite' + end for end in ('', '-wal', '-shm', '-journal')}
CACHES = {'.npm': '_cacache', '.cache': 'mise'}


class Refuse(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Refuse(reason)


def metadata(target, parent=None):
    mask = os.STATX_TYPE | os.STATX_INO | os.STATX_MNT_ID | os.STATX_SIZE | os.STATX_CTIME
    options = {} if parent is None else dict(dir_fd=parent, follow_symlinks=False)
    result = os.statx(target, mask, flags=os.AT_NO_AUTOMOUNT, **options)
    require(result.stx_mask & mask == mask, 'missing metadata')
    return result


def identity(info):
    return (info.stx_mnt_id, info.stx_dev, info.stx_ino, info.stx_ctime_ns)


def same_mount(info, root):
    require(identity(info)[:2] == identity(root)[:2], 'mount boundary')


@contextmanager
def directory(parent, name, before):
    require(stat.S_ISDIR(before.stx_mode), 'expected directory')
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NOATIME | os.O_RDONLY
    fd = os.open(name, flags, dir_fd=parent)
    try:
        require(identity(metadata(fd)) == identity(before), 'directory changed')
        yield fd
        require(identity(metadata(fd)) == identity(before), 'directory changed')
    finally:
        os.close(fd)


def snapshot(path):
    parts = path.split('/')
    require(len(parts) >= 4 and parts[0] == '' and parts[-1] == ROOT and
            not any(p in ('', '.', '..') for p in parts[1:]), 'invalid snapshot path')
    # Resolve each ancestor without symlinks. Never enumerate the parent.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_PATH
    fd = os.open('/', flags)
    try:
        for part in parts[1:-1]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        root = metadata(ROOT, fd)
        same_mount(root, metadata(fd))
        with directory(fd, ROOT, root) as data:
            return inventory(data, root)
    finally:
        os.close(fd)


def policy(parts, info):
    name = parts[0]
    if name in LEDGERS:
        require(stat.S_ISREG(info.stx_mode), 'expected ledger file')
        return name, 'ledger or recovery state'
    if name in TREES:
        return name, TREES[name]
    if name in TASKS:
        if len(parts) == 1:
            return name, 'task container'
        key = parts[1]
        require(re.fullmatch(r'(?:task-)?[0-9]{1,12}', key), 'unknown task label')
        return name + '/' + key, 'state unverified: possible active, ignored or unpushed work'
    if name in CACHES:
        if len(parts) == 1:
            return name, 'cache container'
        require(parts[1] == CACHES[name], 'unknown cache path')
        return name + '/' + parts[1], 'possible cache; regeneration and ownership unverified'
    raise Refuse('unknown snapshot entry')


def inventory(data, root):
    rows = {}
    count = 0

    def walk(fd, prefix):
        nonlocal count
        with os.scandir(fd) as entries:
            for entry in entries:
                count += 1
                require(count <= LIMIT, 'entry limit')
                parts = (*prefix, entry.name)
                require(len(parts) <= DEPTH, 'depth limit')
                info = metadata(entry.name, fd)
                same_mount(info, root)
                label, reason = policy(parts, info)
                row = rows.setdefault(label, dict(path=label, retain=reason, bytes=0, files=0))
                require(len(rows) <= ROWS, 'report limit')
                if stat.S_ISDIR(info.stx_mode):
                    with directory(fd, entry.name, info) as child:
                        walk(child, parts)
                else:
                    require(stat.S_ISREG(info.stx_mode), 'link or special file')
                    if parts[0] not in LEDGERS:
                        containers = 2 if parts[0] in TASKS or parts[0] in CACHES else 1
                        require(len(parts) > containers, 'unexpected file layout')
                    row['bytes'] += info.stx_size
                    row['files'] += 1
    walk(data, ())
    require(count, 'empty snapshot')
    return dict(entries=count, logicalBytes=sum(r['bytes'] for r in rows.values()),
                retained=[rows[k] for k in sorted(rows)], remove=[], reclaimableBytes=0)


def main(args):
    require('--prune' not in args, 'prune disabled')
    require(len(args) == 3 and args[0] in ('--report', '--dry-run') and
            args[1] == '--stopped-snapshot', 'expected --report or --dry-run and --stopped-snapshot PATH')
    require(sys.platform == 'linux' and hasattr(os, 'statx'), 'Linux Python 3.15+ required')
    print(json.dumps(snapshot(args[2]), indent=2))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Refuse as error:
        sys.exit(f'Refused: {error}')
    except (OSError, ValueError, AttributeError, NotImplementedError):
        sys.exit('Refused: metadata unavailable or unsafe path')
