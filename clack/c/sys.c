/* System calls that the Clack standard library does not cover: ownership and identity checks, locks,
 * detached processes and framed descriptors. Errors are negative errno values. */
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <mach-o/dyld.h>
int proc_pidinfo(int, int, uint64_t, void *, int);
#endif
#include "clack_rt.h"

static char *cstr(const ClackString *s) {
    char *c = malloc(s->len + 1);
    memcpy(c, s->data, s->len);
    c[s->len] = 0;
    return c;
}
static int64_t fail(void) { return -(int64_t)errno; }
static void push(ClackVec *out, int64_t v) { clack_vec_push_raw(out, &v); }

ClackString ob_reason(int64_t n) { return clack_str_from_cstr(strerror((int)(-n))); }
int64_t ob_uid(void) { return (int64_t)getuid(); }
int64_t ob_pid(void) { return (int64_t)getpid(); }
int64_t ob_ppid(void) { return (int64_t)getppid(); }
int64_t ob_isatty(int64_t fd) { return isatty((int)fd); }
void ob_init(void) { signal(SIGPIPE, SIG_IGN); umask(077); }
void ob_nice(void) { if (nice(10) == -1) errno = 0; }

static int64_t ns_of(struct timespec t) { return (int64_t)t.tv_sec * 1000000000 + t.tv_nsec; }
int64_t ob_now_ms(void) { struct timespec t; clock_gettime(CLOCK_REALTIME, &t); return ns_of(t) / 1000000; }
int64_t ob_mono_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return ns_of(t) / 1000000; }
ClackString ob_stamp(void) {
    char b[64]; time_t t = time(NULL); struct tm tm;
    localtime_r(&t, &tm);
    strftime(b, sizeof b, "%Y-%m-%dT%H:%M:%S%z", &tm);
    return clack_str_from_cstr(b);
}
/* Seconds since the epoch of a "%Y-%m-%dT%H:%M:%S%z" stamp, or -1. */
int64_t ob_parse_stamp(const ClackString *s) {
    char *c = cstr(s); struct tm tm; memset(&tm, 0, sizeof tm);
    char *end = strptime(c, "%Y-%m-%dT%H:%M:%S%z", &tm);
    int64_t r = -1;
    if (end && !*end) { long off = tm.tm_gmtoff; r = (int64_t)timegm(&tm) - off; }
    free(c);
    return r;
}

/* out: kind (1 file, 2 folder, 3 socket, 4 link, 0 other), mode, uid, size, dev, ino, mtime ns, ctime ns, links */
int64_t ob_info(const ClackString *path, int64_t follow, ClackVec *out) {
    char *p = cstr(path); struct stat s;
    int rc = follow ? stat(p, &s) : lstat(p, &s);
    free(p);
    if (rc) return fail();
    push(out, S_ISREG(s.st_mode) ? 1 : S_ISDIR(s.st_mode) ? 2 : S_ISSOCK(s.st_mode) ? 3 : S_ISLNK(s.st_mode) ? 4 : 0);
    push(out, s.st_mode & 07777); push(out, s.st_uid); push(out, s.st_size); push(out, (int64_t)s.st_dev);
    push(out, (int64_t)s.st_ino);
#ifdef __APPLE__
    push(out, ns_of(s.st_mtimespec)); push(out, ns_of(s.st_ctimespec));
#else
    push(out, ns_of(s.st_mtim)); push(out, ns_of(s.st_ctim));
#endif
    push(out, (int64_t)s.st_nlink);
    return 0;
}

#define OB_PATH1(name, call) int64_t name(const ClackString *path) { char *p = cstr(path); int rc = call; int e = errno; free(p); return rc ? -(int64_t)e : 0; }
OB_PATH1(ob_unlink, unlink(p))
OB_PATH1(ob_rmdir, rmdir(p))
int64_t ob_mkdir(const ClackString *path, int64_t mode) { char *p = cstr(path); int rc = mkdir(p, (mode_t)mode); int e = errno; free(p); return rc ? -(int64_t)e : 0; }
int64_t ob_chmod(const ClackString *path, int64_t mode) { char *p = cstr(path); int rc = chmod(p, (mode_t)mode); int e = errno; free(p); return rc ? -(int64_t)e : 0; }
int64_t ob_rename(const ClackString *a, const ClackString *b) { char *x = cstr(a), *y = cstr(b); int rc = rename(x, y); int e = errno; free(x); free(y); return rc ? -(int64_t)e : 0; }
int64_t ob_link(const ClackString *a, const ClackString *b) { char *x = cstr(a), *y = cstr(b); int rc = link(x, y); int e = errno; free(x); free(y); return rc ? -(int64_t)e : 0; }
int64_t ob_utime_epoch(const ClackString *path) {
    char *p = cstr(path); struct timespec t[2] = {{0, 0}, {0, 0}};
    int rc = utimensat(AT_FDCWD, p, t, 0); int e = errno; free(p); return rc ? -(int64_t)e : 0;
}
ClackString ob_realpath(const ClackString *path) {
    char *p = cstr(path); char *r = realpath(p, NULL); free(p);
    ClackString out = clack_str_from_cstr(r ? r : "");
    free(r);
    return out;
}
ClackString ob_self_path(void) {
    char b[8192];
#ifdef __APPLE__
    uint32_t n = sizeof b;
    if (_NSGetExecutablePath(b, &n)) return clack_str_from_cstr("");
#else
    ssize_t n = readlink("/proc/self/exe", b, sizeof b - 1);
    if (n < 0) return clack_str_from_cstr("");
    b[n] = 0;
#endif
    char *r = realpath(b, NULL);
    ClackString out = clack_str_from_cstr(r ? r : b);
    free(r);
    return out;
}
/* Names of a folder joined by '/', which no name holds. */
ClackString ob_list(const ClackString *path) {
    char *p = cstr(path); DIR *d = opendir(p); free(p);
    size_t cap = 256, len = 0; char *b = malloc(cap); b[0] = 0;
    if (d) {
        struct dirent *e;
        while ((e = readdir(d))) {
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
            size_t n = strlen(e->d_name);
            while (len + n + 2 > cap) b = realloc(b, cap *= 2);
            if (len) b[len++] = '/';
            memcpy(b + len, e->d_name, n); len += n; b[len] = 0;
        }
        closedir(d);
    }
    ClackString out = clack_str_from_cstr(b);
    free(b);
    return out;
}

static int64_t write_fd(int fd, const uint8_t *data, size_t len) {
    size_t done = 0;
    while (done < len) {
        ssize_t n = write(fd, data + done, len - done);
        if (n < 0) { if (errno == EINTR) continue; return fail(); }
        done += (size_t)n;
    }
    return 0;
}
/* A new file only (never through a link), with the given mode. */
int64_t ob_write_new(const ClackString *path, const ClackVec *data, int64_t mode) {
    char *p = cstr(path);
    int fd = open(p, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, (mode_t)mode);
    free(p);
    if (fd < 0) return fail();
    fchmod(fd, (mode_t)mode);
    int64_t rc = write_fd(fd, (const uint8_t *)data->data, data->len);
    if (!rc && fsync(fd)) rc = fail();
    close(fd);
    return rc;
}
/* Reads a regular file without following a link; at most limit+1 bytes. */
int64_t ob_read_file(const ClackString *path, int64_t limit, ClackVec *out) {
    char *p = cstr(path);
    int fd = open(p, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    free(p);
    if (fd < 0) return fail();
    struct stat s;
    if (fstat(fd, &s) || !S_ISREG(s.st_mode)) { close(fd); return -EINVAL; }
    uint8_t b[65536];
    while ((int64_t)out->len <= limit) {
        size_t want = (size_t)(limit + 1) - out->len;
        ssize_t n = read(fd, b, want < sizeof b ? want : sizeof b);
        if (n < 0) { if (errno == EINTR) continue; int64_t r = fail(); close(fd); return r; }
        if (!n) break;
        clack_vec_reserve(out, out->len + (size_t)n);
        memcpy((uint8_t *)out->data + out->len, b, (size_t)n);
        out->len += (size_t)n;
    }
    close(fd);
    return 0;
}
/* One chunk at an offset, for bounded uploads. */
int64_t ob_read_at(const ClackString *path, int64_t offset, int64_t count, ClackVec *out) {
    char *p = cstr(path); int fd = open(p, O_RDONLY | O_CLOEXEC | O_NONBLOCK); free(p);
    if (fd < 0) return fail();
    clack_vec_reserve(out, (size_t)count + 1);
    while ((int64_t)out->len < count) {
        ssize_t n = pread(fd, (uint8_t *)out->data + out->len, (size_t)count - out->len, (off_t)(offset + (int64_t)out->len));
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        out->len += (size_t)n;
    }
    close(fd);
    return 0;
}

/* An exclusive advisory lock; the descriptor, or a negative errno. */
int64_t ob_lock(const ClackString *path, int64_t nonblock) {
    char *p = cstr(path);
    int fd = open(p, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
    free(p);
    if (fd < 0) return fail();
    struct stat s;
    if (fstat(fd, &s) || !S_ISREG(s.st_mode) || s.st_uid != getuid() || (s.st_mode & 077)) { close(fd); return -EPERM; }
    while (flock(fd, LOCK_EX | (nonblock ? LOCK_NB : 0))) {
        if (errno == EINTR) continue;
        int64_t r = fail(); close(fd); return r;
    }
    return fd;
}
void ob_close(int64_t fd) { if (fd >= 0) close((int)fd); }
void ob_shutdown(int64_t fd) { if (fd >= 0) shutdown((int)fd, SHUT_RDWR); }

/* 1 complete, 0 clean end before the first byte, -1 truncated or failed. */
int64_t ob_read_exact(int64_t fd, int64_t count, ClackVec *out) {
    clack_vec_reserve(out, (size_t)count);
    while ((int64_t)out->len < count) {
        ssize_t n = read((int)fd, (uint8_t *)out->data + out->len, (size_t)count - out->len);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return (!out->len && !n) ? 0 : -1;
        out->len += (size_t)n;
    }
    return 1;
}
int64_t ob_write_all(int64_t fd, const ClackVec *data) { return write_fd((int)fd, (const uint8_t *)data->data, data->len); }

/* A list of texts, each ended by a NUL byte, as a NULL-ended array. */
static char **split(const ClackString *s, char **hold) {
    char *c = cstr(s); size_t n = 0;
    for (size_t i = 0; i < s->len; i++) if (!c[i]) n++;
    char **v = calloc(n + 1, sizeof *v); size_t at = 0, k = 0;
    for (size_t i = 0; i < s->len; i++) if (!c[i]) { v[k++] = c + at; at = i + 1; }
    *hold = c;
    return v;
}

/* Starts a program in a session of its own with stdin closed and output appended to log ("" discards it). */
int64_t ob_spawn(const ClackString *argv, const ClackString *env, const ClackString *cwd, const ClackString *log) {
    char *h1, *h2; char **a = split(argv, &h1), **e = split(env, &h2);
    char *l = cstr(log), *d = cstr(cwd);
    pid_t pid = -1; int rc = 0;
    int out = open(l[0] ? l : "/dev/null", O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    if (out < 0) rc = errno;
    else {
        pid = fork();
        if (pid < 0) rc = errno;
        else if (!pid) {
            setsid();
            int null = open("/dev/null", O_RDONLY);
            dup2(null, 0); dup2(out, 1); dup2(out, 2);
            for (int f = 3; f < 1024; f++) close(f);
            if (d[0] && chdir(d)) _exit(127);
            execve(a[0], a, e);
            _exit(127);
        }
        close(out);
    }
    free(a); free(e); free(h1); free(h2); free(l); free(d);
    return rc ? -(int64_t)rc : (int64_t)pid;
}

/* Runs a program to its end with a time limit. -1000 on timeout. Output goes to the file at log. */
int64_t ob_wait(int64_t pid, int64_t timeout_ms) {
    int64_t end = ob_mono_ms() + timeout_ms;
    for (;;) {
        int status; pid_t r = waitpid((pid_t)pid, &status, WNOHANG);
        if (r == (pid_t)pid) return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        if (r < 0 && errno != EINTR) return fail();
        if (ob_mono_ms() >= end) return -1000;
        struct timespec p = {0, 20000000};
        nanosleep(&p, NULL);
    }
}

int64_t ob_kill(int64_t pid, int64_t sig) { return kill((pid_t)pid, (int)sig) ? fail() : 0; }

/* Inside a launchd job: leave the job's process group, report the pid (first report wins) and become the command. */
void ob_exec_detached(const ClackString *argv, const ClackString *env, const ClackString *cwd, const ClackString *log, const ClackString *pidfile) {
    int ready[2];
    if (pipe(ready)) _exit(127);
    pid_t child = fork();
    if (child < 0) _exit(127);
    if (child) { char b; close(ready[1]); if (read(ready[0], &b, 1) < 0) _exit(127); _exit(0); }
    close(ready[0]); setsid();
    if (write(ready[1], "1", 1) != 1) _exit(127);
    close(ready[1]);
    char *h1, *h2; char **a = split(argv, &h1), **e = split(env, &h2);
    char *l = cstr(log), *d = cstr(cwd), *pf = cstr(pidfile);
    char msg[512]; int bad = 0;
    if (access(a[0], X_OK)) { bad = errno; snprintf(msg, sizeof msg, "{\"error\":\"executable not found or not executable\"}"); }
    if (!bad && d[0] && chdir(d)) { bad = errno; snprintf(msg, sizeof msg, "{\"error\":\"cannot enter the working folder\"}"); }
    if (!bad) snprintf(msg, sizeof msg, "{\"pid\":%ld}", (long)getpid());
    int out = open(l, O_WRONLY | O_CREAT | O_APPEND, 0600);
    int null = open("/dev/null", O_RDONLY);
    if (out >= 0 && null >= 0) { dup2(null, 0); dup2(out, 1); dup2(out, 2); }
    int fd = open(pf, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) _exit(0); /* the parent cancelled this start */
    if (write_fd(fd, (const uint8_t *)msg, strlen(msg))) _exit(127);
    close(fd);
    if (bad) _exit(127);
    execve(a[0], a, e);
    fprintf(stderr, "overseer-browser: the command did not start: %s\n", strerror(errno));
    _exit(127);
}

/* The launchd resource coalition of a process, or -1. */
int64_t ob_coalition(int64_t pid) {
#ifdef __APPLE__
    uint64_t b[8] = {0};
    int n = proc_pidinfo((int)pid, 20, 1, b, sizeof b);
    return n >= 16 && b[0] ? (int64_t)b[0] : -1;
#else
    (void)pid;
    return -1;
#endif
}
/* The start time of a process in microseconds, or -1 when it cannot be read. */
int64_t ob_start_time(int64_t pid) {
#ifdef __APPLE__
    uint8_t b[136];
    if (proc_pidinfo((int)pid, 3, 0, b, sizeof b) < (int)sizeof b) return -1;
    uint64_t s, u; memcpy(&s, b + 120, 8); memcpy(&u, b + 128, 8);
    return s ? (int64_t)(s * 1000000 + u) : -1;
#else
    (void)pid;
    return -1;
#endif
}

ClackString ob_random(int64_t n) {
    static const char hex[] = "0123456789abcdef";
    unsigned char raw[64]; char text[129];
    if (n < 1) n = 1;
    if (n > 64) n = 64;
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    size_t got = 0;
    while (fd >= 0 && got < (size_t)n) {
        ssize_t r = read(fd, raw + got, (size_t)n - got);
        if (r <= 0 && errno != EINTR) break;
        if (r > 0) got += (size_t)r;
    }
    if (fd >= 0) close(fd);
    if (got < (size_t)n) { fputs("overseer-browser: no random bytes from the system\n", stderr); exit(1); }
    for (int64_t i = 0; i < n; i++) { text[2 * i] = hex[raw[i] >> 4]; text[2 * i + 1] = hex[raw[i] & 15]; }
    text[2 * n] = 0;
    return clack_str_from_cstr(text);
}

/* Rewrites an existing file in place (same inode), never through a link. */
int64_t ob_overwrite(const ClackString *path, const ClackVec *data) {
    char *p = cstr(path);
    int fd = open(p, O_WRONLY | O_NOFOLLOW | O_CLOEXEC);
    free(p);
    if (fd < 0) return fail();
    int64_t rc = ftruncate(fd, 0) ? fail() : write_fd(fd, (const uint8_t *)data->data, data->len);
    close(fd);
    return rc;
}
