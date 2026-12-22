"""Verify an index lock with a Linux write lease when procfs hides handles."""

import fcntl
import os
import sys


def quarantine(path, backup, device, inode):
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        # A write lease requires that no other process has the file open.
        # Unsupported filesystems and blocked leases must leave it in place.
        try:
            fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
        except BlockingIOError:
            sys.exit("Another process holds index.lock")
        lock = os.fstat(fd)
        if (lock.st_dev, lock.st_ino) != (int(device), int(inode)) or not os.path.samestat(lock, os.lstat(path)):
            sys.exit("The lock changed during inspection")
        os.rename(path, backup)
    finally:
        os.close(fd)


if __name__ == "__main__":
    quarantine(*sys.argv[1:])
