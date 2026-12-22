"""Read a candidate tree through directory descriptors without following links.

This helper receives no credentials and writes no files. It emits JSON records to
its parent, which checks file bytes for credentials before creating the snapshot.
"""
import base64
import json
import os
import re
import stat
import sys

EXCLUDED = re.compile(
    r"^(?:\.git(?:config|modules|-credentials)?|\.env(?:\..*)?|\.npmrc|"
    r"\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.ssh|\.aws|\.azure|\.docker|"
    r"\.kube|\.gnupg|\.omega|\.tirion|\.codex|\.claude|\.config|\.local|"
    r"oauth(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|"
    r"id_rsa(?:\..*)?|id_ed25519(?:\..*)?)$|\.(?:pem|key|p12|pfx|keystore)$",
    re.IGNORECASE,
)
MAX_BYTES = 256 * 1024 * 1024


class UnsafeSnapshot(Exception):
    pass


def open_root(root):
    if not os.path.isabs(root) or not hasattr(os, 'O_NOFOLLOW') or not hasattr(os, 'O_DIRECTORY'):
        raise UnsafeSnapshot('unsafe')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/', flags)
    try:
        for part in root.split('/'):
            if not part:
                continue
            if part in ('.', '..'):
                raise UnsafeSnapshot('unsafe')
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def snapshot(root, expected_dev, expected_ino, emit):
    total = 0
    root_fd = open_root(root)
    try:
        root_stat = os.fstat(root_fd)
        if (root_stat.st_dev, root_stat.st_ino) != (expected_dev, expected_ino):
            raise UnsafeSnapshot('changed')

        def walk(directory_fd, parts):
            nonlocal total
            for name in sorted(os.listdir(directory_fd)):
                if EXCLUDED.search(name):
                    continue
                before = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
                if stat.S_ISLNK(before.st_mode):
                    raise UnsafeSnapshot('symlink')
                is_dir = stat.S_ISDIR(before.st_mode)
                if not is_dir and not stat.S_ISREG(before.st_mode):
                    raise UnsafeSnapshot('unsafe')
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                if is_dir:
                    flags |= os.O_DIRECTORY
                child = os.open(name, flags, dir_fd=directory_fd)
                try:
                    current = os.fstat(child)
                    if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
                        raise UnsafeSnapshot('changed')
                    entry = parts + [name]
                    if is_dir:
                        if not stat.S_ISDIR(current.st_mode):
                            raise UnsafeSnapshot('changed')
                        emit({'directory': entry})
                        walk(child, entry)
                    else:
                        if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
                            raise UnsafeSnapshot('unsafe')
                        chunks = []
                        while True:
                            chunk = os.read(child, 1024 * 1024)
                            if not chunk:
                                break
                            total += len(chunk)
                            if total > MAX_BYTES:
                                raise UnsafeSnapshot('size')
                            chunks.append(chunk)
                        emit({'file': entry, 'executable': bool(current.st_mode & 0o111),
                              'data': base64.b64encode(b''.join(chunks)).decode('ascii')})
                finally:
                    os.close(child)
        walk(root_fd, [])
    finally:
        os.close(root_fd)


def main():
    try:
        snapshot(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]),
                 lambda item: print(json.dumps(item, ensure_ascii=True), flush=True))
    except UnsafeSnapshot as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
    except (OSError, ValueError, IndexError):
        print('unsafe', file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
