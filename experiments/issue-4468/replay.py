"""Replay the 2.63.3 review selection on disposable Linux checkouts.

Pass the checkout to test and an empty output directory. Install each
checkout's locked dependencies without lifecycle scripts first. To check old
assertions against a new source tree, overlay the listed test files only.
Never use a production checkout, socket, home, or credential directory.
"""

import ctypes
import errno
import os
from pathlib import Path
import resource
import shutil
import socket
import sys

# Block new IPv4 and IPv6 sockets in the test process and all descendants.
# Keep Unix pipes for the test runner. Fail before running if unavailable.
def offline():
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    policy = ctypes.c_void_p(lib.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    syscall = lib.seccomp_syscall_resolve_name(b"socket")
    if not policy or syscall < 0:
        raise RuntimeError("No seccomp socket filter available")

    class Equality(ctypes.Structure):
        _fields_ = [("index", ctypes.c_uint), ("op", ctypes.c_int),
                    ("a", ctypes.c_uint64), ("b", ctypes.c_uint64)]

    for family in (socket.AF_INET, socket.AF_INET6):
        check = Equality(0, 4, family, 0)  # SCMP_CMP_EQ
        if lib.seccomp_rule_add_array(policy, 0x50000 | errno.ENETUNREACH,
                                      syscall, 1, ctypes.byref(check)):
            raise RuntimeError("Failed to define socket restriction")
    if lib.seccomp_load(policy):
        raise RuntimeError("Failed to activate socket restriction")
    lib.seccomp_release(policy)


if __name__ == "__main__":
    checkout, output = (Path(arg).resolve() for arg in sys.argv[1:3])
    names = Path(__file__).with_name("release-files.txt").read_text().splitlines()
    if sys.argv[3:]:
        names = [name for name in names if name in sys.argv[3:]]
        if len(names) != len(sys.argv[3:]):
            raise ValueError("Unknown or duplicate test file")
    node = shutil.which("node")
    output.mkdir(mode=0o700)
    for name in ("home", "temp"):
        (output / name).mkdir(mode=0o700)
    env = {"PATH": os.environ["PATH"], "HOME": str(output / "home"),
           "TMPDIR": str(output / "temp"), "LANG": "C.UTF-8",
           "npm_config_offline": "true", "NODE_OPTIONS": "--max-old-space-size=192"}
    reporter = Path(__file__).resolve().with_name("cases.mjs")
    os.chdir(checkout)
    files = ["tests/" + name for name in names]
    missing = [name for name in files if not Path(name).is_file()]
    (output / "missing").write_text("\n".join(missing))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_STACK, (8 << 20, 8 << 20))
    offline()
    with (output / "results.tap").open("xb") as log:
        os.dup2(log.fileno(), 1)
        os.dup2(log.fileno(), 2)
        os.execve(node, [node, "--test", "--test-reporter=tap", "--test-reporter-destination=stdout",
                        "--test-reporter=" + str(reporter),
                        "--test-reporter-destination=" + str(output / "cases.jsonl"),
                        "--test-concurrency=1",
                        *[name for name in files if name not in missing]], env)
