"""Install a Landlock filesystem policy before starting Node and its workers."""
import ctypes as c
import json
import os
import platform
import sys

# Linux UAPI numbers on the supported architectures. ABI 3 covers truncate.
if sys.platform != "linux" or platform.machine() not in ("x86_64", "aarch64"):
    sys.exit("Workspace isolation requires Linux x86_64/aarch64 with Landlock ABI 3+")
libc = c.CDLL(None, use_errno=True)
CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
VERSION, PATH_BENEATH, NO_NEW_PRIVS = 1, 1, 38
WRITE_FILE, TRUNCATE = 1 << 1, 1 << 14
# Handle WRITE_FILE and all operations from REMOVE_DIR through TRUNCATE.
writes = WRITE_FILE | sum(1 << i for i in range(4, 15))


def check(code):
    if code < 0:
        err = c.get_errno()
        raise OSError(err, os.strerror(err))
    return code


class PathRule(c.Structure):
    _pack_ = 1
    _fields_ = [("allowed_access", c.c_uint64), ("parent_fd", c.c_int32)]


if libc.syscall(CREATE_RULESET, 0, 0, VERSION) < 3:
    sys.exit("Workspace isolation requires Landlock ABI 3+ (file truncation protection)")
READ_FILE, READ_DIR = 1 << 2, 1 << 3
mask = c.c_uint64(writes | READ_FILE | READ_DIR)
ruleset = check(libc.syscall(CREATE_RULESET, c.byref(mask), c.sizeof(mask), 0))


def allow(target, access):
    fd = os.open(target, os.O_PATH | os.O_NOFOLLOW)
    try:
        if os.path.realpath("/proc/self/fd/" + str(fd)) != target:
            sys.exit("Refusing redirected filesystem rule")
        rule = PathRule(access, fd)
        check(libc.syscall(ADD_RULE, ruleset, PATH_BENEATH, c.byref(rule), 0))
    finally:
        os.close(fd)


policy = json.loads(sys.argv[1])
for root in policy["roots"]:
    allow(root, writes | READ_FILE | READ_DIR)
for device in ["/dev/null", "/dev/tty"]:
    allow(device, WRITE_FILE | READ_FILE)
system = [
    "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/usr/local/bin", "/usr/local/lib",
    "/lib", "/lib64", "/bin", "/etc/ld.so.cache", "/etc/localtime", "/etc/ssl/certs", "/etc/ssl/openssl.cnf",
    "/etc/hosts", "/etc/resolv.conf", "/etc/host.conf", "/etc/nsswitch.conf", "/etc/gai.conf",
    "/etc/services", "/etc/protocols", "/etc/passwd", "/etc/group", "/etc/os-release",
    "/dev/random", "/dev/urandom", "/dev/zero", "/proc/cpuinfo", "/proc/meminfo", "/proc/stat",
    "/proc/sys/kernel/random/uuid", "/proc/sys/kernel/osrelease", "/sys/devices/system/cpu"
]
for target in policy["read"] + [os.path.realpath(p) for p in system if os.path.exists(p)]:
    allow(target, READ_FILE | (READ_DIR if os.path.isdir(target) else 0))
check(libc.prctl(NO_NEW_PRIVS, 1, 0, 0, 0))
check(libc.syscall(RESTRICT_SELF, ruleset, 0))
os.close(ruleset)
os.execv(sys.argv[2], sys.argv[2:])
