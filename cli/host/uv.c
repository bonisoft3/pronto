// libuv and confined POSIX operations behind plain types, for host.zig.
// No libuv or system struct layout is exposed to Zig.
#define _GNU_SOURCE
#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <uv.h>

#ifdef __APPLE__
#include <crt_externs.h>
#else
extern char **environ;
#endif

#ifdef __linux__
#include <sys/syscall.h>
#ifndef SYS_openat2
#define SYS_openat2 437
#endif
#ifndef O_PATH
#define O_PATH 010000000
#endif
#define PC_RESOLVE_BENEATH 0x08
struct pc_open_how {
  uint64_t flags;
  uint64_t mode;
  uint64_t resolve;
};
#endif

#define PC_EESCAPE (-1000001)

enum { KIND_FILE = 1, KIND_DIR = 2, KIND_SYMLINK = 3, KIND_OTHER = 4 };

typedef struct {
  uint64_t kind;
  uint64_t mode;
  uint64_t uid;
  uint64_t gid;
  uint64_t nlink;
  uint64_t ino;
  uint64_t dev;
  uint64_t size;
  uint64_t atime;
  uint64_t mtime;
  uint64_t ctime;
} pc_stat_t;

typedef struct {
  uint64_t frsize;
  uint64_t blocks;
  uint64_t bfree;
  uint64_t bavail;
  uint64_t files;
  uint64_t ffree;
  uint64_t favail;
} pc_statfs_t;

static uv_loop_t *loop;
static int cwd_fd = -1;
#ifdef __linux__
static char cwd_path[PATH_MAX];
static size_t cwd_path_len = 0;
#endif

void pc_init(void) {
  signal(SIGPIPE, SIG_IGN);
  loop = uv_default_loop();
  cwd_fd = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
#ifdef __linux__
  if (cwd_fd >= 0) {
    char proc_fd[64];
    snprintf(proc_fd, sizeof(proc_fd), "/proc/self/fd/%d", cwd_fd);
    ssize_t n = readlink(proc_fd, cwd_path, sizeof(cwd_path) - 1);
    if (n > 0) {
      cwd_path[n] = '\0';
      cwd_path_len = (size_t)n;
    } else if (getcwd(cwd_path, sizeof(cwd_path)) != NULL) {
      cwd_path_len = strlen(cwd_path);
    }
  }
#endif
}

const char *pc_strerror(int r) {
  if (r == PC_EESCAPE) return "outside the working directory";
  return uv_strerror(r);
}

int pc_not_empty(int r) {
  return r == UV_ENOTEMPTY || r == UV_EEXIST || r == -ENOTEMPTY || r == -EEXIST;
}

int pc_is_exdev(int r) {
  return r == UV_EXDEV || r == -EXDEV;
}

int pc_is_epipe(int r) {
  return r == UV_EPIPE || r == -EPIPE;
}

static uint64_t ts_ns(const struct timespec *ts) {
  if (ts->tv_sec < 0) return 0;
  return (uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec;
}

static void fill_stat(const struct stat *sb, pc_stat_t *out) {
  mode_t t = sb->st_mode & S_IFMT;
  out->kind = (t == S_IFREG) ? KIND_FILE
            : (t == S_IFDIR) ? KIND_DIR
            : (t == S_IFLNK) ? KIND_SYMLINK
                             : KIND_OTHER;
  out->mode = (uint64_t)(sb->st_mode & 07777);
  out->uid = (uint64_t)sb->st_uid;
  out->gid = (uint64_t)sb->st_gid;
  out->nlink = (uint64_t)sb->st_nlink;
  out->ino = (uint64_t)sb->st_ino;
  out->dev = (uint64_t)sb->st_dev;
  out->size = (uint64_t)sb->st_size;
#ifdef __APPLE__
  out->atime = ts_ns(&sb->st_atimespec);
  out->mtime = ts_ns(&sb->st_mtimespec);
  out->ctime = ts_ns(&sb->st_ctimespec);
#else
  out->atime = ts_ns(&sb->st_atim);
  out->mtime = ts_ns(&sb->st_mtim);
  out->ctime = ts_ns(&sb->st_ctim);
#endif
}

static int valid_rel_syntax(const char *path) {
  if (!path || path[0] == '\0' || path[0] == '/' || path[0] == '\\') return 0;
  if (path[0] != '\0' && path[1] == ':') return 0;
  return 1;
}

// Splits a relative path into (parent, base), trimming trailing slashes
// (reporting whether any were present).
static int split_parent_base(const char *path, char *parent, size_t p_cap, char *base, size_t b_cap, int *trailing_slash) {
  if (!valid_rel_syntax(path)) return PC_EESCAPE;
  size_t len = strlen(path);
  *trailing_slash = 0;
  while (len > 1 && path[len - 1] == '/') {
    *trailing_slash = 1;
    len--;
  }
  if (len == 0 || len >= p_cap) return -ENAMETOOLONG;
  const char *slash = NULL;
  for (size_t i = 0; i < len; i++) {
    if (path[i] == '/') slash = path + i;
  }
  if (!slash) {
    if (len >= b_cap) return -ENAMETOOLONG;
    strcpy(parent, ".");
    memcpy(base, path, len);
    base[len] = '\0';
  } else {
    size_t plen = (size_t)(slash - path);
    size_t blen = len - plen - 1;
    if (blen >= b_cap) return -ENAMETOOLONG;
    if (plen == 0) {
      strcpy(parent, ".");
    } else {
      memcpy(parent, path, plen);
      parent[plen] = '\0';
    }
    if (blen == 0) {
      strcpy(base, ".");
    } else {
      memcpy(base, slash + 1, blen);
      base[blen] = '\0';
    }
  }
  return 0;
}

#ifdef __linux__

static int linux_openat2(const char *path, uint64_t flags) {
  if (cwd_fd < 0) return -EBADF;
  if (!valid_rel_syntax(path)) return PC_EESCAPE;
  struct pc_open_how how;
  memset(&how, 0, sizeof(how));
  how.flags = flags;
  how.resolve = PC_RESOLVE_BENEATH;
  long fd = syscall(SYS_openat2, cwd_fd, path, &how, sizeof(how));
  if (fd < 0) {
    int e = errno;
    return e == EXDEV ? PC_EESCAPE : -e;
  }
  return (int)fd;
}

static int resolve_parent(const char *path, int *out_dir_fd, char *out_base, size_t base_cap, int *trailing_slash) {
  char parent[PATH_MAX];
  int r = split_parent_base(path, parent, sizeof(parent), out_base, base_cap, trailing_slash);
  if (r < 0) return r;
  if (strcmp(out_base, "..") == 0) {
    // Reject ".." escapes even when no child follows.
    int check = linux_openat2(path, O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (check < 0) return check;
    close(check);
  }
  int dfd = linux_openat2(parent, O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (dfd < 0) return dfd;
  *out_dir_fd = dfd;
  return 0;
}

static int resolve_target(const char *path, int follow, int need_dir, int open_flags, int *out_fd) {
  uint64_t flags = (uint64_t)open_flags | O_CLOEXEC;
  if (need_dir) flags |= O_DIRECTORY;
  if (!follow) flags |= O_NOFOLLOW;
  int fd = linux_openat2(path, flags);
  if (fd < 0) return fd;
  *out_fd = fd;
  return 0;
}

#else

// macOS: resolve beneath cwd_fd component-by-component, rejecting absolute
// symlinks and ".." escapes above cwd_fd.
static int open_stack(const char parts[][NAME_MAX + 1], int depth) {
  int cur = dup(cwd_fd);
  if (cur < 0) return -errno;
  if (fcntl(cur, F_SETFD, FD_CLOEXEC) != 0) {}
  for (int i = 0; i < depth; i++) {
    int next = openat(cur, parts[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    close(cur);
    if (next < 0) return -errno;
    cur = next;
  }
  return cur;
}

static int resolve_mac(
    const char *path,
    int follow_final,
    int want_parent,
    int need_dir,
    int *out_fd,
    char *out_base,
    size_t base_cap,
    char *out_rel,
    size_t rel_cap
) {
  if (cwd_fd < 0) return -EBADF;
  if (!valid_rel_syntax(path)) return PC_EESCAPE;

  char rem[PATH_MAX * 2];
  size_t plen = strlen(path);
  if (plen >= sizeof(rem)) return -ENAMETOOLONG;
  memcpy(rem, path, plen + 1);

  int trailing_slash = (plen > 0 && rem[plen - 1] == '/');
  char parts[128][NAME_MAX + 1];
  int depth = 0;
  int symlinks = 0;
  int cur = dup(cwd_fd);
  if (cur < 0) return -errno;
  if (fcntl(cur, F_SETFD, FD_CLOEXEC) != 0) {}

  size_t pos = 0;
  while (rem[pos] != '\0') {
    while (rem[pos] == '/') pos++;
    if (rem[pos] == '\0') break;
    size_t start = pos;
    while (rem[pos] != '\0' && rem[pos] != '/') pos++;
    size_t clen = pos - start;
    if (clen > NAME_MAX) {
      close(cur);
      return -ENAMETOOLONG;
    }
    char comp[NAME_MAX + 1];
    memcpy(comp, rem + start, clen);
    comp[clen] = '\0';

    // Determine whether any real component remains after this one.
    size_t peek = pos;
    while (rem[peek] == '/') peek++;
    int is_last = (rem[peek] == '\0');

    if (strcmp(comp, ".") == 0) continue;
    if (strcmp(comp, "..") == 0) {
      if (depth == 0) {
        close(cur);
        return PC_EESCAPE;
      }
      depth--;
      close(cur);
      cur = open_stack(parts, depth);
      if (cur < 0) return cur;
      continue;
    }

    int must_follow = !is_last || follow_final || trailing_slash;
    if (want_parent && is_last && !follow_final && !trailing_slash) {
      if (clen >= base_cap) {
        close(cur);
        return -ENAMETOOLONG;
      }
      memcpy(out_base, comp, clen + 1);
      if (out_rel) {
        size_t at = 0;
        for (int i = 0; i < depth; i++) {
          size_t l = strlen(parts[i]);
          if (at + l + 1 >= rel_cap) { close(cur); return -ENAMETOOLONG; }
          memcpy(out_rel + at, parts[i], l);
          at += l;
          out_rel[at++] = '/';
        }
        if (at + clen + 1 > rel_cap) { close(cur); return -ENAMETOOLONG; }
        memcpy(out_rel + at, comp, clen + 1);
      }
      *out_fd = cur;
      return 0;
    }

    int next = openat(cur, comp, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (next >= 0) {
      if (depth >= 128) {
        close(next);
        close(cur);
        return -ENAMETOOLONG;
      }
      memcpy(parts[depth++], comp, clen + 1);
      close(cur);
      cur = next;
      continue;
    }

    int saved = errno;
    if (must_follow && (saved == ELOOP || saved == ENOTDIR || saved == EACCES)) {
      char linkbuf[PATH_MAX];
      ssize_t n = readlinkat(cur, comp, linkbuf, sizeof(linkbuf) - 1);
      if (n >= 0) {
        linkbuf[n] = '\0';
        if (linkbuf[0] == '/') {
          close(cur);
          return PC_EESCAPE;
        }
        symlinks++;
        if (symlinks > 40) {
          close(cur);
          return -ELOOP;
        }
        size_t rest_len = strlen(rem + pos);
        if ((size_t)n + 1 + rest_len >= sizeof(rem)) {
          close(cur);
          return -ENAMETOOLONG;
        }
        char merged[PATH_MAX * 2];
        memcpy(merged, linkbuf, (size_t)n);
        if (rest_len > 0) {
          merged[n] = '/';
          memcpy(merged + n + 1, rem + pos, rest_len + 1);
        } else {
          merged[n] = '\0';
          trailing_slash = (n > 0 && linkbuf[n - 1] == '/');
        }
        memcpy(rem, merged, strlen(merged) + 1);
        pos = 0;
        continue;
      }
    }

    // Regular/special/unreadable final entry when following and not requiring an opened directory fd.
    if (is_last && !trailing_slash && !need_dir && (saved == ENOTDIR || saved == EACCES)) {
      if (want_parent) {
        if (clen >= base_cap) {
          close(cur);
          return -ENAMETOOLONG;
        }
        memcpy(out_base, comp, clen + 1);
        if (out_rel) {
          size_t at = 0;
          for (int i = 0; i < depth; i++) {
            size_t l = strlen(parts[i]);
            if (at + l + 1 >= rel_cap) { close(cur); return -ENAMETOOLONG; }
            memcpy(out_rel + at, parts[i], l);
            at += l;
            out_rel[at++] = '/';
          }
          if (at + clen + 1 > rel_cap) { close(cur); return -ENAMETOOLONG; }
          memcpy(out_rel + at, comp, clen + 1);
        }
        *out_fd = cur;
        return 0;
      } else {
        int fd = openat(cur, comp, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
        int e = fd < 0 ? -errno : 0;
        close(cur);
        if (fd < 0) return e;
        *out_fd = fd;
        return 0;
      }
    }

    close(cur);
    return -saved;
  }

  // Path resolved cleanly to directory `cur` (e.g. "." or symlink to dir).
  if (want_parent) {
    if (base_cap < 2) {
      close(cur);
      return -ENAMETOOLONG;
    }
    strcpy(out_base, ".");
    if (out_rel) {
      if (depth == 0) {
        if (rel_cap < 2) { close(cur); return -ENAMETOOLONG; }
        strcpy(out_rel, ".");
      } else {
        size_t at = 0;
        for (int i = 0; i < depth; i++) {
          size_t l = strlen(parts[i]);
          if (at + l + (i + 1 < depth ? 1 : 0) >= rel_cap) { close(cur); return -ENAMETOOLONG; }
          memcpy(out_rel + at, parts[i], l);
          at += l;
          if (i + 1 < depth) out_rel[at++] = '/';
        }
        out_rel[at] = '\0';
      }
    }
    *out_fd = cur;
    return 0;
  }

  if (out_rel) {
    if (depth == 0) {
      if (rel_cap < 2) { close(cur); return -ENAMETOOLONG; }
      strcpy(out_rel, ".");
    } else {
      size_t at = 0;
      for (int i = 0; i < depth; i++) {
        size_t l = strlen(parts[i]);
        if (at + l + (i + 1 < depth ? 1 : 0) >= rel_cap) { close(cur); return -ENAMETOOLONG; }
        memcpy(out_rel + at, parts[i], l);
        at += l;
        if (i + 1 < depth) out_rel[at++] = '/';
      }
      out_rel[at] = '\0';
    }
  }
  *out_fd = cur;
  return 0;
}

static int resolve_parent(const char *path, int *out_dir_fd, char *out_base, size_t base_cap, int *trailing_slash) {
  char parent[PATH_MAX];
  int r = split_parent_base(path, parent, sizeof(parent), out_base, base_cap, trailing_slash);
  if (r < 0) return r;
  if (strcmp(out_base, "..") == 0) {
    int check_fd = -1;
    r = resolve_mac(path, 1, 0, 1, &check_fd, NULL, 0, NULL, 0);
    if (r < 0) return r;
    close(check_fd);
  }
  return resolve_mac(parent, 1, 0, 1, out_dir_fd, NULL, 0, NULL, 0);
}

#endif

int pc_stat_beneath(const char *path, int follow, pc_stat_t *out) {
  struct stat sb;
  size_t plen = path ? strlen(path) : 0;
  int has_trailing = plen > 0 && path[plen - 1] == '/';
#ifdef __linux__
  if (follow || has_trailing) {
    int fd = -1;
    int r = resolve_target(path, 1, has_trailing ? 1 : 0, O_PATH, &fd);
    if (r < 0) return r;
    int sr = fstat(fd, &sb);
    int e = sr < 0 ? -errno : 0;
    close(fd);
    if (e < 0) return e;
  } else {
    int dir_fd = -1;
    char base[NAME_MAX + 1];
    int trailing = 0;
    int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
    if (r < 0) return r;
    int sr = fstatat(dir_fd, base, &sb, AT_SYMLINK_NOFOLLOW);
    int e = sr < 0 ? -errno : 0;
    close(dir_fd);
    if (e < 0) return e;
  }
#else
  if (!follow && has_trailing) {
    int fd = -1;
    int r = resolve_mac(path, 1, 0, 1, &fd, NULL, 0, NULL, 0);
    if (r < 0) return r;
    int sr = fstat(fd, &sb);
    int e = sr < 0 ? -errno : 0;
    close(fd);
    if (e < 0) return e;
  } else {
    int dir_fd = -1;
    char base[NAME_MAX + 1];
    int r = resolve_mac(path, follow, 1, 0, &dir_fd, base, sizeof(base), NULL, 0);
    if (r < 0) return r;
    int flags = follow ? 0 : AT_SYMLINK_NOFOLLOW;
    int sr = fstatat(dir_fd, base, &sb, flags);
    int e = sr < 0 ? -errno : 0;
    close(dir_fd);
    if (e < 0) return e;
  }
#endif
  fill_stat(&sb, out);
  return 0;
}

typedef struct {
  DIR *dir;
  int fd;
} pc_dir_t;

void *pc_scandir_beneath(const char *path, int *error) {
  int fd = -1;
#ifdef __linux__
  int r = resolve_target(path, 1, 1, O_RDONLY, &fd);
#else
  int r = resolve_mac(path, 1, 0, 1, &fd, NULL, 0, NULL, 0);
#endif
  if (r < 0) {
    *error = r;
    return NULL;
  }
  DIR *d = fdopendir(fd);
  if (!d) {
    *error = -errno;
    close(fd);
    return NULL;
  }
  pc_dir_t *pd = malloc(sizeof *pd);
  if (!pd) abort();
  pd->dir = d;
  pd->fd = dirfd(d);
  return pd;
}

int pc_scandir_next_stat(void *dir_ptr, char *name_buf, size_t name_cap, pc_stat_t *st, int *error) {
  pc_dir_t *pd = (pc_dir_t *)dir_ptr;
  while (1) {
    errno = 0;
    struct dirent *ent = readdir(pd->dir);
    if (!ent) {
      *error = errno ? -errno : 0;
      return 0;
    }
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t len = strlen(ent->d_name);
    if (len >= name_cap) {
      *error = -ENAMETOOLONG;
      return -1;
    }
    struct stat sb;
    if (fstatat(pd->fd, ent->d_name, &sb, AT_SYMLINK_NOFOLLOW) != 0) {
      *error = -errno;
      return -1;
    }
    memcpy(name_buf, ent->d_name, len + 1);
    fill_stat(&sb, st);
    return 1;
  }
}

void pc_scandir_end(void *dir_ptr) {
  pc_dir_t *pd = (pc_dir_t *)dir_ptr;
  closedir(pd->dir);
  free(pd);
}

int pc_open_read_beneath(const char *path) {
  int fd = -1;
#ifdef __linux__
  int r = resolve_target(path, 1, 0, O_RDONLY, &fd);
#else
  int r = resolve_mac(path, 1, 0, 0, &fd, NULL, 0, NULL, 0);
#endif
  if (r < 0) return r;
  struct stat sb;
  if (fstat(fd, &sb) != 0) {
    int e = -errno;
    close(fd);
    return e;
  }
  if (S_ISDIR(sb.st_mode)) {
    close(fd);
    return -EISDIR;
  }
  return fd;
}

int pc_close(int fd) {
  return close(fd) == 0 ? 0 : -errno;
}

int pc_seek_start(int fd) {
  return lseek(fd, 0, SEEK_SET) == (off_t)-1 ? -errno : 0;
}

int pc_temp_create_beneath(const char *dir_path, uint32_t mode, uint64_t seq, char *out_rel, size_t out_cap) {
  int dir_fd = -1;
#ifdef __linux__
  int r = resolve_target(dir_path, 1, 1, O_RDONLY, &dir_fd);
#else
  int r = resolve_mac(dir_path, 1, 0, 1, &dir_fd, NULL, 0, NULL, 0);
#endif
  if (r < 0) return r;
  char fname[64];
  snprintf(fname, sizeof(fname), ".prontobox.tmp.%ld.%llu", (long)getpid(), (unsigned long long)seq);
  size_t dlen = strlen(dir_path);
  while (dlen > 1 && dir_path[dlen - 1] == '/') dlen--;
  if (dlen == 1 && dir_path[0] == '.') {
    if (strlen(fname) >= out_cap) { close(dir_fd); return -ENAMETOOLONG; }
    strcpy(out_rel, fname);
  } else {
    size_t flen = strlen(fname);
    if (dlen + 1 + flen >= out_cap) { close(dir_fd); return -ENAMETOOLONG; }
    memcpy(out_rel, dir_path, dlen);
    out_rel[dlen] = '/';
    memcpy(out_rel + dlen + 1, fname, flen + 1);
  }
  int fd = openat(dir_fd, fname, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, (mode_t)(mode & 07777));
  int e = fd < 0 ? -errno : 0;
  close(dir_fd);
  return fd < 0 ? e : fd;
}

int pc_unlink_beneath(const char *path, int is_dir) {
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  int ur = unlinkat(dir_fd, base, is_dir ? AT_REMOVEDIR : 0);
  int e = ur < 0 ? -errno : 0;
  close(dir_fd);
  return e;
}

int pc_mkdir_beneath(const char *path, uint32_t mode) {
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  int mr = mkdirat(dir_fd, base, (mode_t)(mode & 07777));
  int e = mr < 0 ? -errno : 0;
  close(dir_fd);
  return e;
}

int pc_rename_beneath(const char *src, const char *dst) {
  int sfd = -1, dfd = -1;
  char sbase[NAME_MAX + 1], dbase[NAME_MAX + 1];
  int t1 = 0, t2 = 0;
  int r = resolve_parent(src, &sfd, sbase, sizeof(sbase), &t1);
  if (r < 0) return r;
  r = resolve_parent(dst, &dfd, dbase, sizeof(dbase), &t2);
  if (r < 0) {
    close(sfd);
    return r;
  }
  int rr = renameat(sfd, sbase, dfd, dbase);
  int e = rr < 0 ? -errno : 0;
  close(sfd);
  close(dfd);
  return e;
}

int pc_rename_noreplace_beneath(const char *src, const char *dst) {
  int sfd = -1, dfd = -1;
  char sbase[NAME_MAX + 1], dbase[NAME_MAX + 1];
  int t1 = 0, t2 = 0;
  int r = resolve_parent(src, &sfd, sbase, sizeof(sbase), &t1);
  if (r < 0) return r;
  r = resolve_parent(dst, &dfd, dbase, sizeof(dbase), &t2);
  if (r < 0) {
    close(sfd);
    return r;
  }
  if (t2) {
    close(sfd);
    close(dfd);
    return -EEXIST;
  }
  int lr = linkat(sfd, sbase, dfd, dbase, 0);
  int e = lr < 0 ? -errno : 0;
  if (e == 0) {
    if (unlinkat(sfd, sbase, 0) < 0) e = -errno;
  }
  close(sfd);
  close(dfd);
  return e;
}

int pc_is_eexist(int r) {
  return r == -EEXIST ? 1 : 0;
}

int pc_seek_to(int fd, uint64_t offset) {
  return lseek(fd, (off_t)offset, SEEK_SET) < 0 ? -errno : 0;
}

long pc_read_timeout(int fd, uint8_t *into, size_t n, int64_t timeout_ms) {
  if (timeout_ms >= 0) {
    uint64_t start_ns = uv_hrtime();
    uint64_t deadline_ns = start_ns + (uint64_t)timeout_ms * 1000000ULL;
    while (1) {
      uint64_t now_ns = uv_hrtime();
      int wait_ms = 0;
      if (now_ns < deadline_ns) {
        uint64_t rem_ms = (deadline_ns - now_ns + 999999ULL) / 1000000ULL;
        wait_ms = rem_ms > (uint64_t)INT_MAX ? INT_MAX : (int)rem_ms;
      }
      struct pollfd pfd;
      pfd.fd = fd;
      pfd.events = POLLIN;
      pfd.revents = 0;
      int pr = poll(&pfd, 1, wait_ms);
      if (pr < 0) {
        if (errno == EINTR) continue;
        return -errno;
      }
      if (pr == 0) return -ETIMEDOUT;
      break;
    }
  }
  ssize_t r = read(fd, into, n);
  return r < 0 ? -errno : (long)r;
}

int pc_is_etimedout(long r) {
  return r == -ETIMEDOUT ? 1 : 0;
}

long pc_realpath_beneath(const char *path, char *buf, size_t cap);

static void fill_utimens(uint8_t flags, uint64_t atime_ns, uint64_t mtime_ns, struct timespec ts[2]) {
  if (flags & 8) {
    ts[0].tv_sec = 0;
    ts[0].tv_nsec = UTIME_NOW;
  } else if (flags & 2) {
    ts[0].tv_sec = (time_t)(atime_ns / 1000000000ULL);
    ts[0].tv_nsec = (long)(atime_ns % 1000000000ULL);
  } else {
    ts[0].tv_sec = 0;
    ts[0].tv_nsec = UTIME_OMIT;
  }
  if (flags & 16) {
    ts[1].tv_sec = 0;
    ts[1].tv_nsec = UTIME_NOW;
  } else if (flags & 4) {
    ts[1].tv_sec = (time_t)(mtime_ns / 1000000000ULL);
    ts[1].tv_nsec = (long)(mtime_ns % 1000000000ULL);
  } else {
    ts[1].tv_sec = 0;
    ts[1].tv_nsec = UTIME_OMIT;
  }
}

int pc_set_meta_beneath(const char *path, uint8_t flags, uint32_t mode, uint64_t atime_ns, uint64_t mtime_ns) {
  int nofollow = (flags & 32) != 0;
  struct timespec ts[2];
  fill_utimens(flags, atime_ns, mtime_ns, ts);
  int ret = 0;
#ifdef __linux__
  if (!nofollow) {
    int fd = -1;
    int r = resolve_target(path, 1, 0, O_PATH, &fd);
    if (r < 0) return r;
    char proc_fd[64];
    snprintf(proc_fd, sizeof(proc_fd), "/proc/self/fd/%d", fd);
    if (flags & 1) {
      if (chmod(proc_fd, (mode_t)(mode & 07777)) != 0) ret = -errno;
    }
    if (ret == 0 && (flags & (2 | 4 | 8 | 16)) != 0) {
      if (utimensat(AT_FDCWD, proc_fd, ts, 0) != 0) ret = -errno;
    }
    close(fd);
    return ret;
  }
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  if (flags & 1) {
    struct stat sb;
    if (fstatat(dir_fd, base, &sb, AT_SYMLINK_NOFOLLOW) == 0 && !S_ISLNK(sb.st_mode)) {
      int tfd = openat(dir_fd, base, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
      if (tfd >= 0) {
        if (fchmod(tfd, (mode_t)(mode & 07777)) != 0) ret = -errno;
        close(tfd);
      } else if (errno != ELOOP) {
        ret = -errno;
      }
    }
  }
  if (ret == 0 && (flags & (2 | 4 | 8 | 16)) != 0) {
    if (utimensat(dir_fd, base, ts, AT_SYMLINK_NOFOLLOW) != 0) ret = -errno;
  }
  close(dir_fd);
  return ret;
#else
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int r = resolve_mac(path, !nofollow, 1, 0, &dir_fd, base, sizeof(base), NULL, 0);
  if (r < 0) return r;
  if (nofollow) {
    if (flags & 1) {
      int tfd = openat(dir_fd, base, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC);
      if (tfd >= 0) {
        struct stat sb;
        if (fstat(tfd, &sb) == 0 && !S_ISLNK(sb.st_mode)) {
          if (fchmod(tfd, (mode_t)(mode & 07777)) != 0) ret = -errno;
        }
        close(tfd);
      } else if (errno != ELOOP) {
        ret = -errno;
      }
    }
    if (ret == 0 && (flags & (2 | 4 | 8 | 16)) != 0) {
      if (utimensat(dir_fd, base, ts, AT_SYMLINK_NOFOLLOW) != 0) ret = -errno;
    }
  } else {
    // `resolve_mac` already followed confined symlinks to parent+final non-symlink component.
    int tfd = openat(dir_fd, base, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC);
    if (tfd < 0) {
      int e = -errno;
      close(dir_fd);
      return e;
    }
    if (flags & 1) {
      if (fchmod(tfd, (mode_t)(mode & 07777)) != 0) ret = -errno;
    }
    if (ret == 0 && (flags & (2 | 4 | 8 | 16)) != 0) {
      if (futimens(tfd, ts) != 0) ret = -errno;
    }
    close(tfd);
  }
  close(dir_fd);
  return ret;
#endif
}

int pc_symlink_beneath(const char *target, const char *link_path) {
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(link_path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  int sr = symlinkat(target, dir_fd, base);
  int e = sr < 0 ? -errno : 0;
  close(dir_fd);
  return e;
}

int pc_link_beneath(const char *src, const char *dst) {
  int sfd = -1, dfd = -1;
  char sbase[NAME_MAX + 1], dbase[NAME_MAX + 1];
  int t1 = 0, t2 = 0;
  int r = resolve_parent(src, &sfd, sbase, sizeof(sbase), &t1);
  if (r < 0) return r;
  r = resolve_parent(dst, &dfd, dbase, sizeof(dbase), &t2);
  if (r < 0) {
    close(sfd);
    return r;
  }
  int lr = linkat(sfd, sbase, dfd, dbase, 0);
  int e = lr < 0 ? -errno : 0;
  close(sfd);
  close(dfd);
  return e;
}

long pc_readlink_beneath(const char *path, char *buf, size_t cap) {
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  ssize_t n = readlinkat(dir_fd, base, buf, cap);
  long ret = n < 0 ? -errno : (long)n;
  close(dir_fd);
  return ret;
}

long pc_realpath_beneath(const char *path, char *buf, size_t cap) {
#ifdef __linux__
  int fd = -1;
  int r = resolve_target(path, 1, 0, O_PATH, &fd);
  if (r < 0) return r;
  char proc_fd[64];
  char full[PATH_MAX];
  snprintf(proc_fd, sizeof(proc_fd), "/proc/self/fd/%d", fd);
  ssize_t n = readlink(proc_fd, full, sizeof(full) - 1);
  int e = n < 0 ? -errno : 0;
  close(fd);
  if (e < 0) return e;
  full[n] = '\0';
  if (cwd_path_len == 0) return PC_EESCAPE;
  if ((size_t)n == cwd_path_len && memcmp(full, cwd_path, cwd_path_len) == 0) {
    if (cap < 2) return -ENAMETOOLONG;
    strcpy(buf, ".");
    return 1;
  }
  if ((size_t)n > cwd_path_len && memcmp(full, cwd_path, cwd_path_len) == 0 && full[cwd_path_len] == '/') {
    const char *rel = full + cwd_path_len + 1;
    size_t rlen = strlen(rel);
    if (rlen >= cap) return -ENAMETOOLONG;
    memcpy(buf, rel, rlen + 1);
    return (long)rlen;
  }
  return PC_EESCAPE;
#else
  int fd = -1;
  char base_tmp[NAME_MAX + 1];
  int r = resolve_mac(path, 1, 1, 0, &fd, base_tmp, sizeof(base_tmp), buf, cap);
  if (r < 0) return r;
  close(fd);
  return (long)strlen(buf);
#endif
}

// how: 0 reads, 1 writes from empty, 2 appends.
int pc_open(const char *path, int how) {
  int flags = how == 0 ? UV_FS_O_RDONLY : UV_FS_O_WRONLY | UV_FS_O_CREAT | (how == 1 ? UV_FS_O_TRUNC : UV_FS_O_APPEND);
  uv_fs_t req;
  int r = uv_fs_open(loop, &req, path, flags, 0644, NULL);
  uv_fs_req_cleanup(&req);
  return r;
}

long pc_read(int fd, uint8_t *into, size_t n) {
  uv_fs_t req;
  uv_buf_t buf = uv_buf_init((char *)into, (unsigned)n);
  long r = uv_fs_read(loop, &req, fd, &buf, 1, -1, NULL);
  uv_fs_req_cleanup(&req);
  return r;
}

long pc_write(int fd, const uint8_t *data, size_t n) {
  uv_fs_t req;
  uv_buf_t buf = uv_buf_init((char *)data, (unsigned)n);
  long r = uv_fs_write(loop, &req, fd, &buf, 1, -1, NULL);
  uv_fs_req_cleanup(&req);
  return r;
}

typedef void (*pc_changed)(const char *path, int status);
static pc_changed on_change;

static void changed(uv_fs_event_t *handle, const char *file, int events, int status) {
  (void)file;
  (void)events;
  on_change(handle->data, status);
}

static void closed(uv_handle_t *handle) {
  free(handle->data);
  free(handle);
}

// The watched directory's path is what a change reports.
int pc_watch_beneath(const char *path, pc_changed callback) {
  char resolved[PATH_MAX];
  long chk = pc_realpath_beneath(path, resolved, sizeof(resolved));
  if (chk < 0) return (int)chk;
  uv_fs_event_t *handle = malloc(sizeof *handle);
  if (!handle || uv_fs_event_init(loop, handle) != 0) abort();
  handle->data = strdup(path);
  on_change = callback;
  int r = uv_fs_event_start(handle, changed, path, 0);
  if (r != 0) uv_close((uv_handle_t *)handle, closed);
  return r;
}

int pc_run_once(void) { return uv_run(loop, UV_RUN_ONCE); }
void pc_run_nowait(void) { uv_run(loop, UV_RUN_NOWAIT); }
void pc_sleep(unsigned ms) { uv_sleep(ms); }

void pc_clock_now(int64_t *realtime_ns, uint64_t *mono_ns, int32_t *tz_offset_sec) {
  uv_timeval64_t tv;
  uv_gettimeofday(&tv);
  *realtime_ns = (int64_t)tv.tv_sec * 1000000000LL + (int64_t)tv.tv_usec * 1000LL;
  *mono_ns = uv_hrtime();
  time_t sec = (time_t)tv.tv_sec;
  struct tm tm;
  if (localtime_r(&sec, &tm) != NULL) {
    *tz_offset_sec = (int32_t)tm.tm_gmtoff;
  } else {
    *tz_offset_sec = 0;
  }
}

static void timer_nop(uv_timer_t *t) { (void)t; }

void pc_timer_wait_ms(uint64_t ms) {
  if (ms == 0) return;
  uv_loop_t tloop;
  if (uv_loop_init(&tloop) != 0) abort();
  uv_timer_t t;
  if (uv_timer_init(&tloop, &t) != 0) abort();
  uv_timer_start(&t, timer_nop, ms, 0);
  uv_run(&tloop, UV_RUN_DEFAULT);
  uv_close((uv_handle_t *)&t, NULL);
  uv_run(&tloop, UV_RUN_DEFAULT);
  uv_loop_close(&tloop);
}

int pc_chown_beneath(const char *path, int nofollow, int32_t uid, int32_t gid) {
  uid_t u = uid < 0 ? (uid_t)-1 : (uid_t)uid;
  gid_t g = gid < 0 ? (gid_t)-1 : (gid_t)gid;
#ifdef __linux__
  if (!nofollow) {
    int fd = -1;
    int r = resolve_target(path, 1, 0, O_PATH, &fd);
    if (r < 0) return r;
    int cr = fchownat(fd, "", u, g, AT_EMPTY_PATH);
    int e = cr < 0 ? -errno : 0;
    close(fd);
    return e;
  }
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  int cr = fchownat(dir_fd, base, u, g, AT_SYMLINK_NOFOLLOW);
  int e = cr < 0 ? -errno : 0;
  close(dir_fd);
  return e;
#else
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int r = resolve_mac(path, !nofollow, 1, 0, &dir_fd, base, sizeof(base), NULL, 0);
  if (r < 0) return r;
  int cr;
  if (!nofollow) {
    int tfd = openat(dir_fd, base, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC);
    if (tfd < 0) {
      int e = -errno;
      close(dir_fd);
      return e;
    }
    cr = fchown(tfd, u, g);
    close(tfd);
  } else {
    cr = fchownat(dir_fd, base, u, g, AT_SYMLINK_NOFOLLOW);
  }
  int e = cr < 0 ? -errno : 0;
  close(dir_fd);
  return e;
#endif
}

int pc_statfs_beneath(const char *path, pc_statfs_t *out) {
  int fd = -1;
#ifdef __linux__
  int r = resolve_target(path, 1, 0, O_RDONLY | O_NONBLOCK, &fd);
#else
  int r = resolve_mac(path, 1, 0, 0, &fd, NULL, 0, NULL, 0);
#endif
  if (r < 0) return r;
  struct statvfs sv;
  int sr = fstatvfs(fd, &sv);
  int e = sr < 0 ? -errno : 0;
  close(fd);
  if (e < 0) return e;
  out->frsize = (uint64_t)(sv.f_frsize ? sv.f_frsize : sv.f_bsize);
  out->blocks = (uint64_t)sv.f_blocks;
  out->bfree = (uint64_t)sv.f_bfree;
  out->bavail = (uint64_t)sv.f_bavail;
  out->files = (uint64_t)sv.f_files;
  out->ffree = (uint64_t)sv.f_ffree;
  out->favail = (uint64_t)sv.f_favail;
  return 0;
}

int pc_sync_beneath(const char *path) {
  if (!path || path[0] == '\0') {
    sync();
    return 0;
  }
  int fd = -1;
#ifdef __linux__
  int r = resolve_target(path, 1, 0, O_RDONLY | O_NONBLOCK, &fd);
#else
  int r = resolve_mac(path, 1, 0, 0, &fd, NULL, 0, NULL, 0);
#endif
  if (r < 0) return r;
  int sr = fsync(fd);
  int e = sr < 0 ? -errno : 0;
  close(fd);
  return e;
}

int pc_mkfifo_beneath(const char *path, uint32_t mode) {
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  if (trailing) {
    close(dir_fd);
    return -ENOTDIR;
  }
  int mr = mkfifoat(dir_fd, base, (mode_t)(mode & 07777));
  int e = mr < 0 ? -errno : 0;
  close(dir_fd);
  return e;
}

int pc_truncate_beneath(const char *path, uint64_t size, int create) {
  int fd = -1;
#ifdef __linux__
  char resolved[PATH_MAX];
  long rr = pc_realpath_beneath(path, resolved, sizeof(resolved));
  if (rr >= 0) {
    int r = resolve_target(resolved, 1, 0, O_WRONLY, &fd);
    if (r < 0) return r;
  } else if (rr == -ENOENT && create) {
    int dir_fd = -1;
    char base[NAME_MAX + 1];
    int trailing = 0;
    int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
    if (r < 0) return r;
    if (trailing) {
      close(dir_fd);
      return -EISDIR;
    }
    fd = openat(dir_fd, base, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0666);
    int e = fd < 0 ? -errno : 0;
    close(dir_fd);
    if (e < 0) return e;
  } else {
    return (int)rr;
  }
#else
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int r = resolve_mac(path, 1, 1, 0, &dir_fd, base, sizeof(base), NULL, 0);
  if (r >= 0) {
    fd = openat(dir_fd, base, O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0666);
    int oe = fd < 0 ? -errno : 0;
    close(dir_fd);
    if (oe < 0) return oe;
  } else if (r == -ENOENT && create) {
    int trailing = 0;
    r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
    if (r < 0) return r;
    if (trailing) {
      close(dir_fd);
      return -EISDIR;
    }
    fd = openat(dir_fd, base, O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0666);
    int oe = fd < 0 ? -errno : 0;
    close(dir_fd);
    if (oe < 0) return oe;
  } else {
    return r;
  }
#endif
  int tr = ftruncate(fd, (off_t)size);
  int e = tr < 0 ? -errno : 0;
  close(fd);
  return e;
}

size_t pc_get_env(uint8_t *buf, size_t cap) {
#ifdef __APPLE__
  char **envp = *_NSGetEnviron();
#else
  char **envp = environ;
#endif
  size_t total = 0;
  if (!envp) return 0;
  for (char **p = envp; *p != NULL; p++) {
    size_t l = strlen(*p);
    if (buf && total + l + (p[1] ? 1 : 0) <= cap) {
      memcpy(buf + total, *p, l);
      if (p[1]) buf[total + l] = '\0';
    }
    total += l + (p[1] ? 1 : 0);
  }
  return total;
}

int pc_random_bytes(uint8_t *buf, size_t n) {
  return uv_random(NULL, NULL, buf, n, 0, NULL);
}

long pc_getcwd(char *buf, size_t cap) {
  if (!getcwd(buf, cap)) return -errno;
  return (long)strlen(buf);
}
