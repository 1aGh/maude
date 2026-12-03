/*
 * run-as-builder — run the canvas build worker as the one fixed `canvasbuild` uid.
 *
 * V1 gate, cell-build-worker-isolation T2 + T4 (.ai/plans/notes/cell-build-worker-isolation.md §2-§3).
 * In a cell the hub, the studio child and every secret-holding process run as `node`. A canvas
 * build parses source a co-member wrote, so it runs as a DIFFERENT uid that owns nothing and can
 * signal nothing, with no network and no way back up.
 *
 * Installed root:node 0750 with exactly `cap_setuid,cap_setgid=ep` (infra/cell/Dockerfile). Only
 * uid `node` may run it. NO ARGUMENT CHOOSES THE UID: the target is compiled in, so the two
 * capabilities cannot be turned into "become root" or "become node".
 *
 *   run-as-builder /abs/program args...   drop to canvasbuild, seccomp allowlist, NNP, exec
 *   run-as-builder --kill <pid>           drop to canvasbuild, SIGKILL that pid (a builder process)
 *   run-as-builder --reap                 drop to canvasbuild, SIGKILL every canvasbuild process
 *   run-as-builder --print-filter         print the seccomp filter (PFC) and exit; drops nothing
 *
 * FAIL CLOSED. Any step that does not succeed exits non-zero BEFORE exec, and the sandbox host
 * treats that as a failed build — never as a reason to run the build as `node` instead. Under a
 * container started with `no-new-privileges` the kernel ignores the file capabilities, setgroups
 * fails with EPERM, and the build fails here: that is the intended, compatible behaviour.
 *
 * The seccomp filter is an ALLOWLIST (G-D5 attacker S2): a default-deny list of the syscalls a
 * Bun canvas build actually makes (strace of a real build in the cell image, 2026-12-03), with
 * libseccomp's architecture check (any foreign ABI — i386 `int 0x80`, x32, aarch32 — kills the
 * process), no socket of any family, no io_uring, no ptrace-class access to other processes, and
 * no namespace creation.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <linux/capability.h>
#include <sched.h>
#include <seccomp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <grp.h>

#define BUILDER_UID 10002
#define BUILDER_GID 10002

/* exit codes the sandbox host reports (never retried as another uid) */
enum { E_USAGE = 64, E_DROP = 65, E_REGAIN = 66, E_SECCOMP = 67, E_EXEC = 68, E_KILL = 69 };

static void die(int code, const char *what) {
  fprintf(stderr, "run-as-builder: %s: %s\n", what, strerror(errno));
  _exit(code);
}

/* The syscalls a canvas build makes. Names absent on this architecture are skipped. */
static const char *const ALLOW[] = {
  /* memory */
  "brk", "mmap", "mmap2", "munmap", "mremap", "mprotect", "madvise", "membarrier", "mincore",
  /* threads, scheduling, sync */
  "futex", "futex_waitv", "set_robust_list", "get_robust_list", "rseq", "set_tid_address",
  "gettid", "getpid", "getppid", "sched_yield", "sched_getaffinity", "sched_setaffinity",
  "sched_getparam", "sched_getscheduler", "getcpu", "exit", "exit_group", "wait4", "waitid",
  "restart_syscall", "arch_prctl", "prctl", "prlimit64", "getrlimit", "getrusage", "sysinfo",
  "uname", "getrandom", "capget",
  /* identity (read-only) */
  "getuid", "geteuid", "getgid", "getegid", "getresuid", "getresgid", "getgroups", "getpgrp",
  "getpgid", "getsid", "setsid", "setpgid", "umask",
  /* signals (DAC limits kill to canvasbuild's own processes) */
  "rt_sigaction", "rt_sigprocmask", "rt_sigreturn", "rt_sigtimedwait", "rt_sigsuspend",
  "rt_sigpending", "rt_sigqueueinfo", "sigaltstack", "kill", "tgkill", "tkill",
  /* time */
  "clock_gettime", "clock_getres", "clock_nanosleep", "nanosleep", "gettimeofday", "time",
  "timerfd_create", "timerfd_settime", "timerfd_gettime",
  /* event loop */
  "epoll_create", "epoll_create1", "epoll_ctl", "epoll_wait", "epoll_pwait", "epoll_pwait2",
  "eventfd", "eventfd2", "poll", "ppoll", "select", "pselect6", "pipe", "pipe2",
  /* files (DAC decides what is readable or writable) */
  "read", "write", "readv", "writev", "pread64", "pwrite64", "preadv", "pwritev", "preadv2",
  "pwritev2", "lseek", "open", "openat", "openat2", "close", "close_range", "dup", "dup2", "dup3",
  "fcntl", "ioctl", "flock", "fstat", "stat", "lstat", "newfstatat", "statx", "fstatfs", "statfs",
  "access", "faccessat", "faccessat2", "readlink", "readlinkat", "getdents", "getdents64",
  "getcwd", "chdir", "fchdir", "mkdir", "mkdirat", "unlink", "unlinkat", "rename", "renameat",
  "renameat2", "fallocate", "ftruncate", "fsync", "fdatasync", "copy_file_range", "sendfile",
  "memfd_create",
  /* the exec that starts the worker, and the clone that starts its threads (filtered below) */
  "execve", "vfork",
};

/* Refused with EPERM rather than the default ENOSYS, so a failure reads as a refusal. */
static const char *const REFUSE[] = {
  "socket", "socketpair", "socketcall", "connect", "bind", "listen", "accept", "accept4",
  "sendto", "recvfrom", "sendmsg", "recvmsg", "sendmmsg", "recvmmsg", "shutdown",
  "io_uring_setup", "io_uring_enter", "io_uring_register",
  "ptrace", "process_vm_readv", "process_vm_writev", "process_madvise", "pidfd_getfd", "kcmp",
  "unshare", "setns", "bpf", "perf_event_open", "userfaultfd", "keyctl", "add_key", "request_key",
  "personality", "modify_ldt", "execveat",
};

#define NS_FLAGS                                                                               \
  (CLONE_NEWNS | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC | CLONE_NEWUTS |    \
   CLONE_NEWCGROUP)

static scmp_filter_ctx build_filter(void) {
  /* Default: ENOSYS, so a runtime probing an optional syscall falls back instead of failing. */
  scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ERRNO(ENOSYS));
  if (!ctx) return NULL;
  /* A syscall from any other ABI kills the process (also the libseccomp default; stated). */
  if (seccomp_attr_set(ctx, SCMP_FLTATR_ACT_BADARCH, SCMP_ACT_KILL_PROCESS) != 0) goto fail;
  for (size_t i = 0; i < sizeof ALLOW / sizeof *ALLOW; i++) {
    int nr = seccomp_syscall_resolve_name(ALLOW[i]);
    if (nr == __NR_SCMP_ERROR || nr < 0) continue;
    if (seccomp_rule_add(ctx, SCMP_ACT_ALLOW, nr, 0) != 0) goto fail;
  }
  for (size_t i = 0; i < sizeof REFUSE / sizeof *REFUSE; i++) {
    int nr = seccomp_syscall_resolve_name(REFUSE[i]);
    if (nr == __NR_SCMP_ERROR || nr < 0) continue;
    if (seccomp_rule_add(ctx, SCMP_ACT_ERRNO(EPERM), nr, 0) != 0) goto fail;
  }
  /* clone: threads and plain forks yes, any new namespace no — a namespace-flagged clone matches
   * no rule and gets the default refusal. clone3 passes its flags in memory the filter cannot
   * read, so it is not allowed at all (ENOSYS) and libc falls back to clone. Both argument
   * layouts in use (x86_64, aarch64) carry the flags in arg 0. */
  int clone_nr = seccomp_syscall_resolve_name("clone");
  if (seccomp_rule_add(ctx, SCMP_ACT_ALLOW, clone_nr, 1,
                       SCMP_A0(SCMP_CMP_MASKED_EQ, NS_FLAGS, 0)) != 0)
    goto fail;
  return ctx;
fail:
  seccomp_release(ctx);
  return NULL;
}

/* Become canvasbuild, irreversibly, or exit. Never returns on failure. */
static void drop_to_builder(void) {
  if (setgroups(0, NULL) != 0) die(E_DROP, "setgroups");
  if (setresgid(BUILDER_GID, BUILDER_GID, BUILDER_GID) != 0) die(E_DROP, "setresgid");
  if (setresuid(BUILDER_UID, BUILDER_UID, BUILDER_UID) != 0) die(E_DROP, "setresuid");

  /* The euid was never 0, so the kernel does NOT clear the file capabilities on this switch:
   * clear every set (and the ambient set) explicitly before anything else runs. */
  struct __user_cap_header_struct hdr = {.version = _LINUX_CAPABILITY_VERSION_3, .pid = 0};
  struct __user_cap_data_struct data[2];
  memset(data, 0, sizeof data);
  if (syscall(SYS_capset, &hdr, data) != 0) die(E_DROP, "capset");
  prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die(E_DROP, "PR_SET_NO_NEW_PRIVS");

  /* Prove it: every id is the builder's, and no way back to node or root remains. */
  uid_t r, e, s;
  gid_t rg, eg, sg;
  if (getresuid(&r, &e, &s) != 0 || r != BUILDER_UID || e != BUILDER_UID || s != BUILDER_UID ||
      getresgid(&rg, &eg, &sg) != 0 || rg != BUILDER_GID || eg != BUILDER_GID ||
      sg != BUILDER_GID || getgroups(0, NULL) != 0) {
    errno = EPERM;
    die(E_REGAIN, "ids after drop");
  }
  if (setresuid(0, 0, 0) == 0 || setresuid(1000, 1000, 1000) == 0 || setgid(0) == 0) {
    errno = EPERM;
    die(E_REGAIN, "a uid switch still succeeds after the drop");
  }
}

/* Live (not zombie) processes of the builder uid other than this one, or -1 if /proc is unreadable. */
static int live_builders(void) {
  DIR *d = opendir("/proc");
  if (!d) return -1;
  int live = 0;
  pid_t self = getpid();
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    char *end = NULL;
    long pid = strtol(e->d_name, &end, 10);
    if (!end || *end || pid <= 0 || pid == self) continue;
    char path[64];
    snprintf(path, sizeof path, "/proc/%ld/status", pid);
    FILE *f = fopen(path, "r");
    if (!f) continue; /* gone */
    char line[256];
    char state = '?';
    long uid = -1;
    while (fgets(line, sizeof line, f)) {
      if (strncmp(line, "State:", 6) == 0) sscanf(line + 6, " %c", &state);
      else if (strncmp(line, "Uid:", 4) == 0) sscanf(line + 4, " %ld", &uid);
    }
    fclose(f);
    if (uid == BUILDER_UID && state != 'Z' && state != 'X') live++;
  }
  closedir(d);
  return live;
}

static int parse_pid(const char *s, pid_t *out) {
  char *end = NULL;
  errno = 0;
  long v = strtol(s, &end, 10);
  if (errno || !end || *end || v <= 1 || v > 4194304) return -1;
  *out = (pid_t)v;
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: run-as-builder /abs/program [args...] | --kill <pid> | --reap\n");
    return E_USAGE;
  }

  if (strcmp(argv[1], "--print-filter") == 0) {
    scmp_filter_ctx ctx = build_filter();
    if (!ctx) return E_SECCOMP;
    int rc = seccomp_export_pfc(ctx, STDOUT_FILENO);
    seccomp_release(ctx);
    return rc == 0 ? 0 : E_SECCOMP;
  }

  if (strcmp(argv[1], "--kill") == 0) {
    pid_t pid;
    if (argc != 3 || parse_pid(argv[2], &pid) != 0) return E_USAGE;
    drop_to_builder();
    /* As canvasbuild the kernel lets this reach canvasbuild's processes only. */
    if (kill(pid, SIGKILL) != 0 && errno != ESRCH) die(E_KILL, "kill");
    return 0;
  }

  if (strcmp(argv[1], "--reap") == 0) {
    if (argc != 2) return E_USAGE;
    drop_to_builder();
    /* kill(-1) as a non-root uid signals every process of that uid except this one. Its return
     * value cannot say whether any was left (it counts the processes it may NOT signal too), so
     * each pass is checked against /proc, until no live builder process remains — a process that
     * forked while being killed is caught on the next pass. */
    for (int pass = 0; pass < 100; pass++) {
      kill(-1, SIGKILL);
      int live = live_builders();
      if (live == 0) return 0;
      if (live < 0) die(E_KILL, "reading /proc");
      struct timespec ts = {0, 20 * 1000 * 1000};
      nanosleep(&ts, NULL);
    }
    errno = EAGAIN;
    die(E_KILL, "builder processes keep reappearing");
  }

  if (argv[1][0] != '/') {
    fprintf(stderr, "run-as-builder: the program must be an absolute path\n");
    return E_USAGE;
  }

  /* Build the filter while still able to allocate freely, then drop, then load it last: the
   * filter must not stop the drop itself (setresuid, capset are not on the allowlist). */
  scmp_filter_ctx ctx = build_filter();
  if (!ctx) {
    errno = EINVAL;
    die(E_SECCOMP, "seccomp_init");
  }
  /* No inherited descriptor beyond stdio reaches the build. */
  syscall(SYS_close_range, 3, ~0U, 0);
  drop_to_builder();
  if (seccomp_load(ctx) != 0) die(E_SECCOMP, "seccomp_load");
  seccomp_release(ctx);
  execv(argv[1], argv + 1);
  die(E_EXEC, "execv");
  return E_EXEC;
}
