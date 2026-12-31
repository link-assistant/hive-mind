"""Signal only workers carrying this task's private marker, using stable handles."""
import json
import os
import signal
import time


def owned(pid, marker):
    with open(f'/proc/{pid}/environ', 'rb') as stream:
        return marker in stream.read().split(b'\0')


def scan(marker, sig=None):
    count = denied = 0
    for name in os.listdir('/proc'):
        if not name.isdecimal():
            continue
        pid = int(name)
        if pid <= 1 or pid == os.getpid():
            continue
        try:
            # Avoid opening descriptors for unrelated processes. Other users'
            # environments are normally inaccessible on a shared host.
            try:
                if not owned(pid, marker):
                    continue
            except PermissionError:
                if os.stat(f'/proc/{pid}').st_uid == os.geteuid():
                    # Zombies have no environment and cannot own work.
                    with open(f'/proc/{pid}/stat', 'rb') as status:
                        if status.read().rsplit(b') ', 1)[-1][:1] not in (b'Z', b'X'):
                            denied += 1
                continue
            if sig is None:
                count += 1
                continue
            fd = os.pidfd_open(pid)
            try:
                if owned(pid, marker):
                    signal.pidfd_send_signal(fd, sig)
                    count += 1
            finally:
                os.close(fd)
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            denied += 1
    return count, denied


def cleanup(marker):
    if not marker or int(os.readlink('/proc/self')) != os.getpid():
        raise ValueError('Cannot verify worker ownership')
    marker = b'HIVE_MIND_TASK_OWNER=' + marker
    term, denied = scan(marker, signal.SIGTERM)
    forced = remaining = 0
    if term:
        time.sleep(0.25)
        forced, blocked = scan(marker, signal.SIGKILL)
        denied = max(denied, blocked)
        for _ in range(5):
            remaining, blocked = scan(marker)
            denied = max(denied, blocked)
            if not remaining:
                break
            time.sleep(0.05)
    return dict(term=term, forced=forced, remaining=remaining, denied=denied)


if __name__ == '__main__':
    print(json.dumps(cleanup(os.environb[b'HIVE_CLEANUP_OWNER'])))
