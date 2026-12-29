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
policy = json.loads(sys.argv[1])
growth_test = policy.get("growthTest", False)
EXECUTE, READ_FILE, READ_DIR = 1, 1 << 2, 1 << 3
mask = c.c_uint64(writes | READ_FILE | READ_DIR | (EXECUTE if growth_test else 0))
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


def limit_growth_test():
    """Give the verification process only the syscalls needed by Node's test runner."""
    import errno
    import resource
    import termios

    for kind, limit in [(resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 128),
                        (resource.RLIMIT_CPU, 120), (resource.RLIMIT_DATA, 1 << 30)]:
        hard = resource.getrlimit(kind)[1]
        if hard != resource.RLIM_INFINITY:
            limit = min(limit, hard)
        resource.setrlimit(kind, (limit, limit))
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:2])

    # Default-deny includes sockets, process creation, signals to other
    # processes and metadata changes that Landlock alone does not cover.
    sec = c.CDLL("libseccomp.so.2")
    sec.seccomp_init.restype = c.c_void_p
    sec.seccomp_init.argtypes = [c.c_uint32]
    sec.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
    sec.seccomp_load.argtypes = [c.c_void_p]
    sec.seccomp_release.argtypes = [c.c_void_p]
    sec.seccomp_rule_add_array.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint, c.c_void_p]
    ALLOW, ERRNO = 0x7fff0000, 0x00050000
    ctx = sec.seccomp_init(ERRNO | errno.EPERM)
    if not ctx:
        raise RuntimeError("Cannot initialize test sandbox")

    class Compare(c.Structure):
        _fields_ = [("arg", c.c_uint), ("op", c.c_int), ("a", c.c_uint64), ("b", c.c_uint64)]

    def rule(name, action=ALLOW, condition=None):
        number = sec.seccomp_syscall_resolve_name(name.encode())
        if number < 0:
            return  # Architecture-specific or unknown calls stay denied.
        if sec.seccomp_rule_add_array(ctx, action, number, int(condition is not None),
                                     c.byref(condition) if condition is not None else None) != 0:
            raise RuntimeError("Cannot restrict test syscall")

    try:
        for name in """
            execve exit exit_group arch_prctl set_tid_address set_robust_list rseq
            read readv pread64 write writev close close_range lseek openat fcntl
            fstat newfstatat statx stat lstat access faccessat faccessat2 readlink
            readlinkat getcwd getdents64 dup dup2 dup3 pipe pipe2 eventfd2
            getsockopt getsockname getpeername
            epoll_create1 epoll_ctl epoll_wait epoll_pwait epoll_pwait2 poll ppoll
            mmap mprotect munmap mremap madvise brk membarrier
            getuid geteuid getgid getegid getpid getppid gettid getrandom
            uname sysinfo sched_getaffinity sched_getparam sched_getscheduler sched_yield getrlimit getrusage
            clock_gettime clock_getres clock_nanosleep nanosleep gettimeofday times
            futex futex_waitv rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack
        """.split():
            rule(name)
        # libuv/V8 need threads. Use the legacy clone interface so seccomp
        # can check CLONE_THREAD in the first argument (SCMP_CMP_MASKED_EQ).
        rule("clone3", ERRNO | errno.ENOSYS)
        rule("clone", ALLOW, Compare(0, 7, 0x10000, 0x10000))
        rule("prlimit64", ALLOW, Compare(0, 4, 0, 0))  # SCMP_CMP_EQ, self only
        # libuv makes the inherited stdio pipes non-blocking.
        rule("ioctl", ALLOW, Compare(1, 4, termios.FIONBIO, 0))
        if sec.seccomp_load(ctx) != 0:
            raise RuntimeError("Cannot install test sandbox")
    finally:
        sec.seccomp_release(ctx)


system = [
    "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/usr/local/bin", "/usr/local/lib",
    "/lib", "/lib64", "/bin", "/etc/ld.so.cache", "/etc/localtime", "/etc/ssl/certs", "/etc/ssl/openssl.cnf",
    "/etc/hosts", "/etc/resolv.conf", "/etc/host.conf", "/etc/nsswitch.conf", "/etc/gai.conf",
    "/etc/services", "/etc/protocols", "/etc/passwd", "/etc/group", "/etc/os-release",
    "/dev/random", "/dev/urandom", "/dev/zero", "/proc/cpuinfo", "/proc/meminfo", "/proc/stat",
    "/proc/sys/kernel/random/uuid", "/proc/sys/kernel/osrelease", "/sys/devices/system/cpu"
]
if growth_test:
    # Only the disposable snapshot is visible as application data. Do not
    # grant the ordinary runtime's writable roots, devices or executable dirs.
    allow(os.getcwd(), READ_FILE | READ_DIR)
    allow(sys.argv[2], READ_FILE | EXECUTE)
    for loader in ["/lib64/ld-linux-x86-64.so.2", "/lib/ld-linux-aarch64.so.1"]:
        if os.path.exists(loader):
            allow(os.path.realpath(loader), READ_FILE | EXECUTE)
    system = ["/usr/lib", "/usr/lib64", "/lib", "/lib64", "/etc/ld.so.cache",
              "/dev/null", "/dev/urandom", "/dev/random"]
else:
    for root in policy["roots"]:
        allow(root, writes | READ_FILE | READ_DIR)
    for device in ["/dev/null", "/dev/tty"]:
        allow(device, WRITE_FILE | READ_FILE)
    for target in policy["read"]:
        allow(target, READ_FILE | (READ_DIR if os.path.isdir(target) else 0))
for target in [os.path.realpath(p) for p in system if os.path.exists(p)]:
    allow(target, READ_FILE | (READ_DIR if os.path.isdir(target) else 0))
check(libc.prctl(NO_NEW_PRIVS, 1, 0, 0, 0))
check(libc.syscall(RESTRICT_SELF, ruleset, 0))
os.close(ruleset)
if growth_test:
    limit_growth_test()
os.execv(sys.argv[2], sys.argv[2:])
