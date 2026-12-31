"""Install a Landlock filesystem policy before starting Node and its workers."""
import ctypes as c
import json
import os
import platform
import stat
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
    # ctypes requires explicit "ms" layout for the packed 12-byte Landlock rule.
    _layout_ = "ms"
    _pack_ = 1
    _fields_ = [("allowed_access", c.c_uint64), ("parent_fd", c.c_int32)]


if libc.syscall(CREATE_RULESET, 0, 0, VERSION) < 3:
    sys.exit("Workspace isolation requires Landlock ABI 3+ (file truncation protection)")
policy = json.loads(sys.argv[1])
growth_test = policy.get("growthTest", False)
EXECUTE, READ_FILE, READ_DIR = 1, 1 << 2, 1 << 3
mask = c.c_uint64(writes | READ_FILE | READ_DIR | (EXECUTE if growth_test else 0))
ruleset = check(libc.syscall(CREATE_RULESET, c.byref(mask), c.sizeof(mask), 0))


def allow(target, access, *, device=None):
    fd = os.open(target, os.O_PATH | os.O_NOFOLLOW)
    try:
        if os.path.realpath("/proc/self/fd/" + str(fd)) != target:
            raise PermissionError("Refusing redirected filesystem rule")
        if device is not None:
            info = os.fstat(fd)
            if not stat.S_ISCHR(info.st_mode) or info.st_rdev != device:
                raise PermissionError("Unexpected GPU device")
        rule = PathRule(access, fd)
        check(libc.syscall(ADD_RULE, ruleset, PATH_BENEATH, c.byref(rule), 0))
    finally:
        os.close(fd)


def allow_jetson_cuda(optional):
    # Tegra assigns device numbers dynamically. Check the opened node against
    # the root-owned character device and never grant camera, debug or power access.
    for node in (
        "/dev/nvmap", "/dev/nvhost-as-gpu", "/dev/nvhost-gpu", "/dev/nvhost-ctrl-gpu", "/dev/nvhost-tsg-gpu",
        "/dev/nvgpu/igpu0/as", "/dev/nvgpu/igpu0/channel", "/dev/nvgpu/igpu0/ctrl", "/dev/nvgpu/igpu0/tsg",
    ):
        try:
            info = os.lstat(node)
        except OSError:
            continue
        if info.st_uid == 0 and stat.S_ISCHR(info.st_mode):
            optional(node, READ_FILE | WRITE_FILE, info.st_rdev)

    # JetPack keeps cuBLAS and the CUDA runtime outside /usr/lib. Resolve
    # /usr/local/cuda but reject aliases outside a versioned toolkit directory.
    import re
    for target in ("aarch64-linux", "sbsa-linux"):
        libs = os.path.realpath(f"/usr/local/cuda/targets/{target}/lib")
        if re.fullmatch(r"/usr/local/cuda(?:-[0-9]+(?:\.[0-9]+)*)?/targets/(?:aarch64|sbsa)-linux/lib", libs):
            optional(libs, READ_FILE)


def allow_vulkan(optional):
    import glob

    # Enumerating /dev/dri does not grant access to display or control nodes.
    optional("/etc/vulkan/icd.d", READ_FILE | READ_DIR)
    optional("/sys/class/drm", READ_DIR)
    optional("/dev/dri", READ_DIR)
    for node in glob.iglob("/dev/dri/renderD*"):
        number = node.removeprefix("/dev/dri/renderD")
        minor = int(number) if number.isdecimal() else 0
        if not 128 <= minor < (1 << 20) or number != str(minor):
            continue
        if not optional(node, READ_FILE | WRITE_FILE, os.makedev(226, minor)):
            continue
        # libdrm follows sysfs links from the render node to the GPU's PCI ID.
        gpu = os.path.realpath(f"/sys/dev/char/226:{number}/device")
        if gpu.startswith("/sys/devices/"):
            optional(gpu + "/drm", READ_FILE | READ_DIR)
            for field in ("uevent", "vendor", "device", "subsystem_vendor", "subsystem_device", "revision", "class"):
                optional(gpu + "/" + field, READ_FILE)


def allow_voice_gpu():
    """Allow GPU discovery and compute only for the local runtime and GPU synthesis."""
    def optional(target, access, device=None):
        try:
            allow(target, access, device=device)
            return True
        except OSError:
            # A missing driver or unplugged device must not prevent CPU startup.
            return False

    if platform.machine() == "aarch64":
        allow_jetson_cuda(optional)
    else:
        allow_vulkan(optional)

    # No /dev enumeration or modesetting access is needed for compute.
    if optional("/dev/nvidiactl", READ_FILE | WRITE_FILE, os.makedev(195, 255)):
        for index in range(254):
            optional(f"/dev/nvidia{index}", READ_FILE | WRITE_FILE, os.makedev(195, index))
        optional("/proc/driver/nvidia/gpus", READ_FILE | READ_DIR)
        optional("/proc/driver/nvidia/version", READ_FILE)
        optional("/proc/driver/nvidia/params", READ_FILE)
        # UVM has a dynamically assigned character-device major number.
        if not os.path.exists("/dev/nvidia-uvm") or not optional("/proc/devices", READ_FILE):
            return
        try:
            with open("/proc/devices", encoding="ascii") as devices:
                for line in devices:
                    fields = line.split()
                    if len(fields) == 2 and fields[1] == "nvidia-uvm":
                        optional("/dev/nvidia-uvm", READ_FILE | WRITE_FILE, os.makedev(int(fields[0]), 0))
                        break
        except (OSError, ValueError):
            pass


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
    if policy.get("voiceGpu") is True:
        allow_voice_gpu()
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
