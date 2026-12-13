// libuv and confined host operations behind plain types, for host.zig.
// No libuv or system struct layout is exposed to Zig.
#ifndef _WIN32
#define _GNU_SOURCE
#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uv.h>

#define PC_EESCAPE (-1000001)
#define PC_PATH_CAP 4096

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

int64_t pc_realpath_beneath(const char *path, char *buf, size_t cap);

const char *pc_strerror(int r) {
  if (r == PC_EESCAPE) return "outside the working directory";
  return uv_strerror(r);
}

static char *pc_strdup(const char *s) {
  size_t l = strlen(s) + 1;
  char *p = malloc(l);
  if (p) memcpy(p, s, l);
  return p;
}

#ifdef _WIN32

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <winioctl.h>
#include <io.h>
#include <fcntl.h>
#include <limits.h>
#include <wchar.h>

#ifndef SYMBOLIC_LINK_FLAG_DIRECTORY
#define SYMBOLIC_LINK_FLAG_DIRECTORY 0x1
#endif
#ifndef SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE
#define SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE 0x2
#endif
#ifndef IO_REPARSE_TAG_SYMLINK
#define IO_REPARSE_TAG_SYMLINK 0xA000000CL
#endif
#ifndef IO_REPARSE_TAG_MOUNT_POINT
#define IO_REPARSE_TAG_MOUNT_POINT 0xA0000003L
#endif
#ifndef SYMLINK_FLAG_RELATIVE
#define SYMLINK_FLAG_RELATIVE 0x00000001UL
#endif

typedef struct {
  ULONG ReparseTag;
  USHORT ReparseDataLength;
  USHORT Reserved;
  union {
    struct {
      USHORT SubstituteNameOffset;
      USHORT SubstituteNameLength;
      USHORT PrintNameOffset;
      USHORT PrintNameLength;
      ULONG Flags;
      WCHAR PathBuffer[1];
    } SymbolicLinkReparseBuffer;
    struct {
      USHORT SubstituteNameOffset;
      USHORT SubstituteNameLength;
      USHORT PrintNameOffset;
      USHORT PrintNameLength;
      WCHAR PathBuffer[1];
    } MountPointReparseBuffer;
    struct {
      UCHAR DataBuffer[1];
    } GenericReparseBuffer;
  } u;
} pc_reparse_data_t;

static wchar_t cwd_root[PC_PATH_CAP];
static size_t cwd_root_len = 0;

static int win_err(DWORD err) {
  return uv_translate_sys_error((int)err);
}

static size_t normalize_final_wide(wchar_t *path) {
  if (wcsncmp(path, L"\\\\?\\UNC\\", 8) == 0) {
    size_t tail = wcslen(path + 8);
    wmemmove(path + 2, path + 8, tail + 1);
    path[0] = L'\\';
    path[1] = L'\\';
  } else if (wcsncmp(path, L"\\\\?\\", 4) == 0) {
    size_t tail = wcslen(path + 4);
    wmemmove(path, path + 4, tail + 1);
  }
  size_t len = wcslen(path);
  while (len > 1 && path[len - 1] == L'\\') {
    if (len == 3 && path[1] == L':') break;
    path[--len] = L'\0';
  }
  return len;
}

void pc_init(void) {
  _setmode(0, _O_BINARY);
  _setmode(1, _O_BINARY);
  _setmode(2, _O_BINARY);
  SetConsoleOutputCP(CP_UTF8);
  SetConsoleCP(CP_UTF8);
  loop = uv_default_loop();
  HANDLE h = CreateFileW(
      L".",
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (h != INVALID_HANDLE_VALUE) {
    DWORD n = GetFinalPathNameByHandleW(h, cwd_root, PC_PATH_CAP, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    CloseHandle(h);
    if (n > 0 && n < PC_PATH_CAP) {
      cwd_root_len = normalize_final_wide(cwd_root);
    }
  }
}

int pc_not_empty(int r) {
  return r == UV_ENOTEMPTY || r == UV_EEXIST;
}

int pc_is_exdev(int r) {
  return r == UV_EXDEV;
}

int pc_is_epipe(int r) {
  return r == UV_EPIPE;
}

int pc_is_eexist(int r) {
  return r == UV_EEXIST;
}

int pc_is_etimedout(int64_t r) {
  return r == UV_ETIMEDOUT ? 1 : 0;
}

static int utf8_to_wide(const char *s, size_t slen, wchar_t *out, size_t cap) {
  if (slen == 0) {
    if (cap == 0) return UV_ENAMETOOLONG;
    out[0] = L'\0';
    return 0;
  }
  int need = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, (int)slen, NULL, 0);
  if (need <= 0) return win_err(GetLastError());
  if ((size_t)need >= cap) return UV_ENAMETOOLONG;
  int got = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, (int)slen, out, (int)cap);
  if (got <= 0) return win_err(GetLastError());
  out[got] = L'\0';
  return got;
}

static int64_t wide_to_utf8(const wchar_t *w, size_t wlen, char *out, size_t cap) {
  if (wlen == 0) {
    if (cap == 0) return UV_ENAMETOOLONG;
    out[0] = '\0';
    return 0;
  }
  int need = WideCharToMultiByte(CP_UTF8, 0, w, (int)wlen, NULL, 0, NULL, NULL);
  if (need <= 0) return win_err(GetLastError());
  if ((size_t)need >= cap) return UV_ENAMETOOLONG;
  int got = WideCharToMultiByte(CP_UTF8, 0, w, (int)wlen, out, (int)cap, NULL, NULL);
  if (got <= 0) return win_err(GetLastError());
  out[got] = '\0';
  return (int64_t)got;
}

static int is_dos_device_component(const char *comp, size_t len) {
  size_t base_len = 0;
  while (base_len < len && comp[base_len] != '.') base_len++;
  if (base_len < 3 || base_len > 4) return 0;
  char up[5];
  for (size_t i = 0; i < base_len; i++) {
    char c = comp[i];
    up[i] = (c >= 'a' && c <= 'z') ? (char)(c - 'a' + 'A') : c;
  }
  up[base_len] = '\0';
  if (strcmp(up, "CON") == 0 || strcmp(up, "PRN") == 0 ||
      strcmp(up, "AUX") == 0 || strcmp(up, "NUL") == 0) {
    return 1;
  }
  if ((strncmp(up, "COM", 3) == 0 || strncmp(up, "LPT", 3) == 0) &&
      base_len == 4 && up[3] >= '1' && up[3] <= '9') {
    return 1;
  }
  return 0;
}

static int valid_rel_syntax_win(const char *path) {
  if (!path || path[0] == '\0' || path[0] == '/' || path[0] == '\\') return 0;
  for (const char *p = path; *p != '\0'; p++) {
    if (*p == ':') return 0;
  }
  const char *p = path;
  while (*p != '\0') {
    while (*p == '/' || *p == '\\') p++;
    if (*p == '\0') break;
    const char *start = p;
    while (*p != '\0' && *p != '/' && *p != '\\') p++;
    if (is_dos_device_component(start, (size_t)(p - start))) return 0;
  }
  return 1;
}

static int split_parent_base_win(const char *path, char *parent, size_t p_cap, char *base, size_t b_cap, int *trailing_slash) {
  if (!valid_rel_syntax_win(path)) return PC_EESCAPE;
  size_t len = strlen(path);
  *trailing_slash = 0;
  while (len > 1 && (path[len - 1] == '/' || path[len - 1] == '\\')) {
    *trailing_slash = 1;
    len--;
  }
  if (len == 0 || len >= p_cap) return UV_ENAMETOOLONG;
  const char *slash = NULL;
  for (size_t i = 0; i < len; i++) {
    if (path[i] == '/' || path[i] == '\\') slash = path + i;
  }
  if (!slash) {
    if (len >= b_cap) return UV_ENAMETOOLONG;
    strcpy(parent, ".");
    memcpy(base, path, len);
    base[len] = '\0';
  } else {
    size_t plen = (size_t)(slash - path);
    size_t blen = len - plen - 1;
    if (blen >= b_cap) return UV_ENAMETOOLONG;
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

static int build_wide_stack(
    const wchar_t wparts[][260],
    int depth,
    const wchar_t *extra,
    wchar_t *out,
    size_t cap
) {
  if (cwd_root_len == 0) return PC_EESCAPE;
  size_t at = 0;
  if (cwd_root_len >= 2 && cwd_root[0] == L'\\' && cwd_root[1] == L'\\') {
    const wchar_t *prefix = L"\\\\?\\UNC\\";
    size_t pl = 8;
    size_t tail = cwd_root_len - 2;
    if (pl + tail + 1 > cap) return UV_ENAMETOOLONG;
    memcpy(out, prefix, pl * sizeof(wchar_t));
    at = pl;
    memcpy(out + at, cwd_root + 2, tail * sizeof(wchar_t));
    at += tail;
  } else {
    const wchar_t *prefix = L"\\\\?\\";
    size_t pl = 4;
    if (pl + cwd_root_len + 1 > cap) return UV_ENAMETOOLONG;
    memcpy(out, prefix, pl * sizeof(wchar_t));
    at = pl;
    memcpy(out + at, cwd_root, cwd_root_len * sizeof(wchar_t));
    at += cwd_root_len;
  }
  for (int i = 0; i < depth; i++) {
    size_t wl = wcslen(wparts[i]);
    if (at > 0 && out[at - 1] != L'\\') {
      if (at + 1 >= cap) return UV_ENAMETOOLONG;
      out[at++] = L'\\';
    }
    if (at + wl + 1 > cap) return UV_ENAMETOOLONG;
    memcpy(out + at, wparts[i], wl * sizeof(wchar_t));
    at += wl;
  }
  if (extra && extra[0] != L'\0') {
    size_t el = wcslen(extra);
    if (at > 0 && out[at - 1] != L'\\') {
      if (at + 1 >= cap) return UV_ENAMETOOLONG;
      out[at++] = L'\\';
    }
    if (at + el + 1 > cap) return UV_ENAMETOOLONG;
    memcpy(out + at, extra, el * sizeof(wchar_t));
    at += el;
  }
  out[at] = L'\0';
  return 0;
}

static int join_child_wide(const wchar_t *dir_wide, const char *base_utf8, wchar_t *out, size_t cap) {
  wchar_t wbase[260];
  int wr = utf8_to_wide(base_utf8, strlen(base_utf8), wbase, sizeof(wbase) / sizeof(wbase[0]));
  if (wr < 0) return wr;
  size_t dl = wcslen(dir_wide);
  size_t bl = wcslen(wbase);
  int need_sep = (dl > 0 && dir_wide[dl - 1] != L'\\') ? 1 : 0;
  if (dl + (size_t)need_sep + bl + 1 > cap) return UV_ENAMETOOLONG;
  memcpy(out, dir_wide, dl * sizeof(wchar_t));
  if (need_sep) out[dl] = L'\\';
  memcpy(out + dl + (size_t)need_sep, wbase, bl * sizeof(wchar_t));
  out[dl + (size_t)need_sep + bl] = L'\0';
  return 0;
}

static int wide_to_extended(const wchar_t *norm, wchar_t *out, size_t cap) {
  size_t len = wcslen(norm);
  if (len >= 2 && norm[0] == L'\\' && norm[1] == L'\\') {
    if (8 + (len - 2) + 1 > cap) return UV_ENAMETOOLONG;
    memcpy(out, L"\\\\?\\UNC\\", 8 * sizeof(wchar_t));
    memcpy(out + 8, norm + 2, (len - 1) * sizeof(wchar_t));
  } else {
    if (4 + len + 1 > cap) return UV_ENAMETOOLONG;
    memcpy(out, L"\\\\?\\", 4 * sizeof(wchar_t));
    memcpy(out + 4, norm, (len + 1) * sizeof(wchar_t));
  }
  return 0;
}

static int verify_handle_beneath_path(HANDLE h, wchar_t *out_ext, size_t ext_cap) {
  if (cwd_root_len == 0) return PC_EESCAPE;
  wchar_t final_buf[PC_PATH_CAP];
  DWORD n = GetFinalPathNameByHandleW(h, final_buf, PC_PATH_CAP, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (n == 0 || n >= PC_PATH_CAP) return PC_EESCAPE;
  size_t flen = normalize_final_wide(final_buf);
  if (flen < cwd_root_len) return PC_EESCAPE;
  if (_wcsnicmp(final_buf, cwd_root, cwd_root_len) != 0) return PC_EESCAPE;
  if (flen != cwd_root_len && cwd_root[cwd_root_len - 1] != L'\\' && final_buf[cwd_root_len] != L'\\') {
    return PC_EESCAPE;
  }
  if (out_ext) return wide_to_extended(final_buf, out_ext, ext_cap);
  return 0;
}

static int verify_handle_beneath(HANDLE h) {
  return verify_handle_beneath_path(h, NULL, 0);
}

static int verify_dir_wide_beneath(const wchar_t *wpath) {
  HANDLE h = CreateFileW(
      wpath,
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  if (vr == 0) {
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(h, &info)) vr = win_err(GetLastError());
    else if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) vr = UV_ENOTDIR;
  }
  CloseHandle(h);
  return vr;
}

static int read_reparse_target(const wchar_t *wpath, int strict_confined, char *out_utf8, size_t cap, int *is_reparse_link) {
  *is_reparse_link = 0;
  HANDLE h = CreateFileW(
      wpath,
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  uint8_t rbuf[16384];
  DWORD bytes = 0;
  BOOL ok = DeviceIoControl(h, FSCTL_GET_REPARSE_POINT, NULL, 0, rbuf, sizeof(rbuf), &bytes, NULL);
  DWORD err = ok ? 0 : GetLastError();
  CloseHandle(h);
  if (!ok) return win_err(err);
  if (bytes < offsetof(pc_reparse_data_t, u)) return UV_EIO;
  const pc_reparse_data_t *rep = (const pc_reparse_data_t *)rbuf;
  if (rep->ReparseTag == IO_REPARSE_TAG_MOUNT_POINT) {
    if (strict_confined) return PC_EESCAPE;
    *is_reparse_link = 1;
    USHORT off = rep->u.MountPointReparseBuffer.PrintNameLength > 0
        ? rep->u.MountPointReparseBuffer.PrintNameOffset
        : rep->u.MountPointReparseBuffer.SubstituteNameOffset;
    USHORT len = rep->u.MountPointReparseBuffer.PrintNameLength > 0
        ? rep->u.MountPointReparseBuffer.PrintNameLength
        : rep->u.MountPointReparseBuffer.SubstituteNameLength;
    const wchar_t *ws = (const wchar_t *)((const uint8_t *)rep->u.MountPointReparseBuffer.PathBuffer + off);
    size_t wlen = len / sizeof(wchar_t);
    if (wlen >= 4 && wcsncmp(ws, L"\\??\\", 4) == 0) {
      ws += 4;
      wlen -= 4;
    }
    int64_t ur = wide_to_utf8(ws, wlen, out_utf8, cap);
    if (ur < 0) return (int)ur;
    for (size_t i = 0; out_utf8[i]; i++) {
      if (out_utf8[i] == '\\') out_utf8[i] = '/';
    }
    return (int)ur;
  }
  if (rep->ReparseTag != IO_REPARSE_TAG_SYMLINK) {
    return 0;
  }
  *is_reparse_link = 1;
  if (strict_confined && !(rep->u.SymbolicLinkReparseBuffer.Flags & SYMLINK_FLAG_RELATIVE)) {
    return PC_EESCAPE;
  }
  USHORT off = rep->u.SymbolicLinkReparseBuffer.PrintNameLength > 0
      ? rep->u.SymbolicLinkReparseBuffer.PrintNameOffset
      : rep->u.SymbolicLinkReparseBuffer.SubstituteNameOffset;
  USHORT len = rep->u.SymbolicLinkReparseBuffer.PrintNameLength > 0
      ? rep->u.SymbolicLinkReparseBuffer.PrintNameLength
      : rep->u.SymbolicLinkReparseBuffer.SubstituteNameLength;
  const wchar_t *ws = (const wchar_t *)((const uint8_t *)rep->u.SymbolicLinkReparseBuffer.PathBuffer + off);
  size_t wlen = len / sizeof(wchar_t);
  if (wlen >= 4 && wcsncmp(ws, L"\\??\\", 4) == 0) {
    ws += 4;
    wlen -= 4;
  }
  int64_t ur = wide_to_utf8(ws, wlen, out_utf8, cap);
  if (ur < 0) return (int)ur;
  for (size_t i = 0; out_utf8[i]; i++) {
    if (out_utf8[i] == '\\') out_utf8[i] = '/';
  }
  if (strict_confined && (out_utf8[0] == '/' || strchr(out_utf8, ':') != NULL)) {
    return PC_EESCAPE;
  }
  return (int)ur;
}

static int format_parts_rel(const char parts[][512], int depth, const char *extra, char *out_rel, size_t rel_cap) {
  if (!out_rel) return 0;
  if (depth == 0 && !extra) {
    if (rel_cap < 2) return UV_ENAMETOOLONG;
    strcpy(out_rel, ".");
    return 0;
  }
  size_t at = 0;
  for (int i = 0; i < depth; i++) {
    size_t l = strlen(parts[i]);
    if (at + l + ((i + 1 < depth || extra) ? 1 : 0) >= rel_cap) return UV_ENAMETOOLONG;
    memcpy(out_rel + at, parts[i], l);
    at += l;
    if (i + 1 < depth || extra) out_rel[at++] = '/';
  }
  if (extra) {
    size_t el = strlen(extra);
    if (at + el + 1 > rel_cap) return UV_ENAMETOOLONG;
    memcpy(out_rel + at, extra, el);
    at += el;
  }
  out_rel[at] = '\0';
  return 0;
}

static int resolve_win(
    const char *path,
    int follow_final,
    int want_parent,
    int need_dir,
    wchar_t *out_wide,
    size_t wide_cap,
    char *out_base,
    size_t base_cap,
    char *out_rel,
    size_t rel_cap
) {
  if (cwd_root_len == 0) return PC_EESCAPE;
  if (!valid_rel_syntax_win(path)) return PC_EESCAPE;

  char rem[PC_PATH_CAP * 2];
  size_t plen = strlen(path);
  if (plen >= sizeof(rem)) return UV_ENAMETOOLONG;
  memcpy(rem, path, plen + 1);

  int trailing_slash = (plen > 0 && (rem[plen - 1] == '/' || rem[plen - 1] == '\\'));
  char parts[128][512];
  wchar_t wparts[128][260];
  int depth = 0;
  int symlinks = 0;

  size_t pos = 0;
  while (rem[pos] != '\0') {
    while (rem[pos] == '/' || rem[pos] == '\\') pos++;
    if (rem[pos] == '\0') break;
    size_t start = pos;
    while (rem[pos] != '\0' && rem[pos] != '/' && rem[pos] != '\\') pos++;
    size_t clen = pos - start;
    if (clen >= sizeof(parts[0])) return UV_ENAMETOOLONG;
    char comp[512];
    memcpy(comp, rem + start, clen);
    comp[clen] = '\0';
    if (is_dos_device_component(comp, clen)) return PC_EESCAPE;

    size_t peek = pos;
    while (rem[peek] == '/' || rem[peek] == '\\') peek++;
    int is_last = (rem[peek] == '\0');

    if (strcmp(comp, ".") == 0) continue;
    if (strcmp(comp, "..") == 0) {
      if (depth == 0) return PC_EESCAPE;
      depth--;
      continue;
    }

    int must_follow = !is_last || follow_final || trailing_slash;
    if (want_parent && is_last && !follow_final && !trailing_slash) {
      if (clen >= base_cap) return UV_ENAMETOOLONG;
      int br = build_wide_stack(wparts, depth, NULL, out_wide, wide_cap);
      if (br < 0) return br;
      int vr = verify_dir_wide_beneath(out_wide);
      if (vr < 0) return vr;
      memcpy(out_base, comp, clen + 1);
      return format_parts_rel(parts, depth, comp, out_rel, rel_cap);
    }

    wchar_t wcomp[260];
    int wr = utf8_to_wide(comp, clen, wcomp, sizeof(wcomp) / sizeof(wcomp[0]));
    if (wr < 0) return wr;

    wchar_t cand[PC_PATH_CAP];
    int br = build_wide_stack(wparts, depth, wcomp, cand, sizeof(cand) / sizeof(cand[0]));
    if (br < 0) return br;

    DWORD attrs = GetFileAttributesW(cand);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
      return win_err(GetLastError());
    }

    if (must_follow && (attrs & FILE_ATTRIBUTE_REPARSE_POINT)) {
      char linkbuf[PC_PATH_CAP];
      int is_link = 0;
      int rr = read_reparse_target(cand, 1, linkbuf, sizeof(linkbuf), &is_link);
      if (rr < 0) return rr;
      if (is_link) {
        symlinks++;
        if (symlinks > 40) return UV_ELOOP;
        size_t n = (size_t)rr;
        size_t rest_len = strlen(rem + pos);
        if (n + 1 + rest_len >= sizeof(rem)) return UV_ENAMETOOLONG;
        char merged[PC_PATH_CAP * 2];
        memcpy(merged, linkbuf, n);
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

    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) && !(attrs & FILE_ATTRIBUTE_REPARSE_POINT && !must_follow)) {
      if (depth >= 128) return UV_ENAMETOOLONG;
      memcpy(parts[depth], comp, clen + 1);
      wcscpy(wparts[depth], wcomp);
      depth++;
      continue;
    }

    if (!is_last || trailing_slash || need_dir) {
      return UV_ENOTDIR;
    }

    if (want_parent) {
      if (clen >= base_cap) return UV_ENAMETOOLONG;
      br = build_wide_stack(wparts, depth, NULL, out_wide, wide_cap);
      if (br < 0) return br;
      int vr = verify_dir_wide_beneath(out_wide);
      if (vr < 0) return vr;
      memcpy(out_base, comp, clen + 1);
      return format_parts_rel(parts, depth, comp, out_rel, rel_cap);
    } else {
      size_t cand_len = wcslen(cand);
      if (cand_len + 1 > wide_cap) return UV_ENAMETOOLONG;
      memcpy(out_wide, cand, (cand_len + 1) * sizeof(wchar_t));
      return format_parts_rel(parts, depth, comp, out_rel, rel_cap);
    }
  }

  int br = build_wide_stack(wparts, depth, NULL, out_wide, wide_cap);
  if (br < 0) return br;
  int vr = verify_dir_wide_beneath(out_wide);
  if (vr < 0) return vr;
  if (want_parent) {
    if (base_cap < 2) return UV_ENAMETOOLONG;
    strcpy(out_base, ".");
  }
  return format_parts_rel(parts, depth, NULL, out_rel, rel_cap);
}

static int resolve_parent_win(const char *path, wchar_t *out_dir_wide, size_t wide_cap, char *out_base, size_t base_cap, int *trailing_slash) {
  char parent[PC_PATH_CAP];
  int r = split_parent_base_win(path, parent, sizeof(parent), out_base, base_cap, trailing_slash);
  if (r < 0) return r;
  if (strcmp(out_base, "..") == 0) {
    wchar_t tmp[PC_PATH_CAP];
    r = resolve_win(path, 1, 0, 1, tmp, sizeof(tmp) / sizeof(tmp[0]), NULL, 0, NULL, 0);
    if (r < 0) return r;
  }
  return resolve_win(parent, 1, 0, 1, out_dir_wide, wide_cap, NULL, 0, NULL, 0);
}

static uint64_t filetime_to_ns(const FILETIME *ft) {
  uint64_t t = ((uint64_t)ft->dwHighDateTime << 32) | (uint64_t)ft->dwLowDateTime;
  const uint64_t epoch_diff = 116444736000000000ULL;
  if (t <= epoch_diff) return 0;
  return (t - epoch_diff) * 100ULL;
}

static void ns_to_filetime(uint64_t ns, FILETIME *ft) {
  const uint64_t epoch_diff = 116444736000000000ULL;
  uint64_t t = epoch_diff + ns / 100ULL;
  ft->dwLowDateTime = (DWORD)(t & 0xFFFFFFFFULL);
  ft->dwHighDateTime = (DWORD)(t >> 32);
}

static int stat_wide(const wchar_t *wpath, int follow, pc_stat_t *out) {
  DWORD flags = FILE_FLAG_BACKUP_SEMANTICS;
  if (!follow) flags |= FILE_FLAG_OPEN_REPARSE_POINT;
  HANDLE h = CreateFileW(
      wpath,
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      flags,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  if (vr < 0) {
    CloseHandle(h);
    return vr;
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info)) {
    DWORD e = GetLastError();
    CloseHandle(h);
    return win_err(e);
  }
  int is_symlink = 0;
  if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
    uint8_t rbuf[16384];
    DWORD bytes = 0;
    if (DeviceIoControl(h, FSCTL_GET_REPARSE_POINT, NULL, 0, rbuf, sizeof(rbuf), &bytes, NULL) &&
        bytes >= offsetof(pc_reparse_data_t, u)) {
      const pc_reparse_data_t *rep = (const pc_reparse_data_t *)rbuf;
      if (rep->ReparseTag == IO_REPARSE_TAG_SYMLINK) is_symlink = 1;
    }
  }
  CloseHandle(h);

  out->uid = 0;
  out->gid = 0;
  out->nlink = (uint64_t)info.nNumberOfLinks;
  out->dev = (uint64_t)info.dwVolumeSerialNumber;
  out->ino = ((uint64_t)info.nFileIndexHigh << 32) | (uint64_t)info.nFileIndexLow;
  out->atime = filetime_to_ns(&info.ftLastAccessTime);
  out->mtime = filetime_to_ns(&info.ftLastWriteTime);
  out->ctime = filetime_to_ns(&info.ftLastWriteTime);
  if (is_symlink) {
    out->kind = KIND_SYMLINK;
    out->mode = 0777;
    out->size = 0;
  } else if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
    out->kind = KIND_DIR;
    out->mode = (info.dwFileAttributes & FILE_ATTRIBUTE_READONLY) ? 0555 : 0755;
    out->size = 0;
  } else {
    out->kind = KIND_FILE;
    out->mode = (info.dwFileAttributes & FILE_ATTRIBUTE_READONLY) ? 0444 : 0644;
    out->size = ((uint64_t)info.nFileSizeHigh << 32) | (uint64_t)info.nFileSizeLow;
  }
  return 0;
}

int pc_stat_beneath(const char *path, int follow, pc_stat_t *out) {
  size_t plen = path ? strlen(path) : 0;
  int has_trailing = plen > 0 && (path[plen - 1] == '/' || path[plen - 1] == '\\');
  wchar_t wtarget[PC_PATH_CAP];
  int r = resolve_win(
      path,
      follow || has_trailing,
      0,
      has_trailing ? 1 : 0,
      wtarget,
      sizeof(wtarget) / sizeof(wtarget[0]),
      NULL,
      0,
      NULL,
      0);
  if (r < 0) return r;
  return stat_wide(wtarget, follow || has_trailing, out);
}

typedef struct {
  HANDLE find_handle;
  WIN32_FIND_DATAW first_data;
  int have_first;
  wchar_t dir_wide[PC_PATH_CAP];
} pc_win_dir_t;

void *pc_scandir_beneath(const char *path, int *error) {
  wchar_t wdir[PC_PATH_CAP];
  int r = resolve_win(path, 1, 0, 1, wdir, sizeof(wdir) / sizeof(wdir[0]), NULL, 0, NULL, 0);
  if (r < 0) {
    *error = r;
    return NULL;
  }
  wchar_t pattern[PC_PATH_CAP];
  size_t dl = wcslen(wdir);
  int need_sep = (dl > 0 && wdir[dl - 1] != L'\\') ? 1 : 0;
  if (dl + (size_t)need_sep + 2 >= PC_PATH_CAP) {
    *error = UV_ENAMETOOLONG;
    return NULL;
  }
  memcpy(pattern, wdir, dl * sizeof(wchar_t));
  if (need_sep) pattern[dl] = L'\\';
  pattern[dl + (size_t)need_sep] = L'*';
  pattern[dl + (size_t)need_sep + 1] = L'\0';

  pc_win_dir_t *pd = malloc(sizeof *pd);
  if (!pd) abort();
  memcpy(pd->dir_wide, wdir, (dl + 1) * sizeof(wchar_t));
  pd->find_handle = FindFirstFileW(pattern, &pd->first_data);
  if (pd->find_handle == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    free(pd);
    *error = win_err(e);
    return NULL;
  }
  pd->have_first = 1;
  return pd;
}

int pc_scandir_next_stat(void *dir_ptr, char *name_buf, size_t name_cap, pc_stat_t *st, int *error) {
  pc_win_dir_t *pd = (pc_win_dir_t *)dir_ptr;
  WIN32_FIND_DATAW fd;
  while (1) {
    if (pd->have_first) {
      fd = pd->first_data;
      pd->have_first = 0;
    } else {
      if (!FindNextFileW(pd->find_handle, &fd)) {
        DWORD e = GetLastError();
        *error = (e == ERROR_NO_MORE_FILES) ? 0 : win_err(e);
        return 0;
      }
    }
    if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
    int64_t nr = wide_to_utf8(fd.cFileName, wcslen(fd.cFileName), name_buf, name_cap);
    if (nr < 0) {
      *error = (int)nr;
      return -1;
    }
    wchar_t child[PC_PATH_CAP];
    size_t dl = wcslen(pd->dir_wide);
    size_t nl = wcslen(fd.cFileName);
    int need_sep = (dl > 0 && pd->dir_wide[dl - 1] != L'\\') ? 1 : 0;
    if (dl + (size_t)need_sep + nl + 1 > PC_PATH_CAP) {
      *error = UV_ENAMETOOLONG;
      return -1;
    }
    memcpy(child, pd->dir_wide, dl * sizeof(wchar_t));
    if (need_sep) child[dl] = L'\\';
    memcpy(child + dl + (size_t)need_sep, fd.cFileName, (nl + 1) * sizeof(wchar_t));
    int sr = stat_wide(child, 0, st);
    if (sr < 0) {
      *error = sr;
      return -1;
    }
    return 1;
  }
}

void pc_scandir_end(void *dir_ptr) {
  pc_win_dir_t *pd = (pc_win_dir_t *)dir_ptr;
  FindClose(pd->find_handle);
  free(pd);
}

int pc_open_read_beneath(const char *path) {
  wchar_t wpath[PC_PATH_CAP];
  int r = resolve_win(path, 1, 0, 0, wpath, sizeof(wpath) / sizeof(wpath[0]), NULL, 0, NULL, 0);
  if (r < 0) return r;
  HANDLE h = CreateFileW(
      wpath,
      GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  if (vr < 0) {
    CloseHandle(h);
    return vr;
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info)) {
    DWORD e = GetLastError();
    CloseHandle(h);
    return win_err(e);
  }
  if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
    CloseHandle(h);
    return UV_EISDIR;
  }
  int fd = _open_osfhandle((intptr_t)h, _O_RDONLY | _O_BINARY);
  if (fd < 0) {
    CloseHandle(h);
    return UV_EMFILE;
  }
  return fd;
}

int pc_close(int fd) {
  return _close(fd) == 0 ? 0 : UV_EBADF;
}

int pc_seek_start(int fd) {
  HANDLE h = (HANDLE)_get_osfhandle(fd);
  if (h == INVALID_HANDLE_VALUE) return UV_EBADF;
  LARGE_INTEGER zero;
  zero.QuadPart = 0;
  return SetFilePointerEx(h, zero, NULL, FILE_BEGIN) ? 0 : win_err(GetLastError());
}

int pc_seek_to(int fd, uint64_t offset) {
  HANDLE h = (HANDLE)_get_osfhandle(fd);
  if (h == INVALID_HANDLE_VALUE) return UV_EBADF;
  LARGE_INTEGER li;
  li.QuadPart = (LONGLONG)offset;
  return SetFilePointerEx(h, li, NULL, FILE_BEGIN) ? 0 : win_err(GetLastError());
}

static int open_verified_parent_win(
    const char *path,
    HANDLE *out_hdir,
    wchar_t *out_dir_wide,
    size_t wide_cap,
    char *out_base,
    size_t base_cap,
    int *trailing_slash
) {
  *out_hdir = INVALID_HANDLE_VALUE;
  wchar_t cand_dir[PC_PATH_CAP];
  int r = resolve_parent_win(path, cand_dir, sizeof(cand_dir) / sizeof(cand_dir[0]), out_base, base_cap, trailing_slash);
  if (r < 0) return r;
  HANDLE hd = CreateFileW(
      cand_dir,
      FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (hd == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  BY_HANDLE_FILE_INFORMATION info;
  int vr = verify_handle_beneath_path(hd, out_dir_wide, wide_cap);
  if (vr == 0) {
    if (!GetFileInformationByHandle(hd, &info)) vr = win_err(GetLastError());
    else if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) vr = UV_ENOTDIR;
  }
  if (vr < 0) {
    CloseHandle(hd);
    return vr;
  }
  *out_hdir = hd;
  return 0;
}

static int delete_handle_win(HANDLE h) {
  FILE_DISPOSITION_INFO disp;
  disp.DeleteFile = TRUE;
  if (SetFileInformationByHandle(h, FileDispositionInfo, &disp, sizeof(disp))) return 0;
  DWORD err = GetLastError();
  if (err == ERROR_ACCESS_DENIED) {
    FILE_BASIC_INFO basic;
    if (GetFileInformationByHandleEx(h, FileBasicInfo, &basic, sizeof(basic)) &&
        (basic.FileAttributes & FILE_ATTRIBUTE_READONLY)) {
      DWORD old_attrs = basic.FileAttributes;
      DWORD next_attrs = old_attrs & ~FILE_ATTRIBUTE_READONLY;
      if (next_attrs == 0) next_attrs = FILE_ATTRIBUTE_NORMAL;
      FILE_BASIC_INFO upd;
      memset(&upd, 0, sizeof(upd));
      upd.FileAttributes = next_attrs;
      if (SetFileInformationByHandle(h, FileBasicInfo, &upd, sizeof(upd))) {
        if (SetFileInformationByHandle(h, FileDispositionInfo, &disp, sizeof(disp))) return 0;
        err = GetLastError();
        upd.FileAttributes = old_attrs;
        SetFileInformationByHandle(h, FileBasicInfo, &upd, sizeof(upd));
      }
    }
  }
  return win_err(err);
}

int pc_temp_create_beneath(const char *dir_path, uint32_t mode, uint64_t seq, char *out_rel, size_t out_cap) {
  (void)mode;
  wchar_t cand_dir[PC_PATH_CAP];
  int r = resolve_win(dir_path, 1, 0, 1, cand_dir, sizeof(cand_dir) / sizeof(cand_dir[0]), NULL, 0, NULL, 0);
  if (r < 0) return r;
  HANDLE hdir = CreateFileW(
      cand_dir,
      FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (hdir == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  wchar_t wdir[PC_PATH_CAP];
  int vr = verify_handle_beneath_path(hdir, wdir, sizeof(wdir) / sizeof(wdir[0]));
  if (vr < 0) {
    CloseHandle(hdir);
    return vr;
  }
  char fname[64];
  snprintf(fname, sizeof(fname), ".prontobox.tmp.%lu.%llu", (unsigned long)GetCurrentProcessId(), (unsigned long long)seq);
  size_t dlen = strlen(dir_path);
  while (dlen > 1 && (dir_path[dlen - 1] == '/' || dir_path[dlen - 1] == '\\')) dlen--;
  if (dlen == 1 && dir_path[0] == '.') {
    if (strlen(fname) >= out_cap) { CloseHandle(hdir); return UV_ENAMETOOLONG; }
    strcpy(out_rel, fname);
  } else {
    size_t flen = strlen(fname);
    if (dlen + 1 + flen >= out_cap) { CloseHandle(hdir); return UV_ENAMETOOLONG; }
    for (size_t i = 0; i < dlen; i++) {
      out_rel[i] = (dir_path[i] == '\\') ? '/' : dir_path[i];
    }
    out_rel[dlen] = '/';
    memcpy(out_rel + dlen + 1, fname, flen + 1);
  }
  wchar_t wfull[PC_PATH_CAP];
  int jr = join_child_wide(wdir, fname, wfull, sizeof(wfull) / sizeof(wfull[0]));
  if (jr < 0) { CloseHandle(hdir); return jr; }
  HANDLE h = CreateFileW(
      wfull,
      GENERIC_READ | GENERIC_WRITE | DELETE,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL,
      NULL);
  CloseHandle(hdir);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  vr = verify_handle_beneath(h);
  if (vr < 0) {
    delete_handle_win(h);
    CloseHandle(h);
    return vr;
  }
  int fd = _open_osfhandle((intptr_t)h, _O_RDWR | _O_BINARY);
  if (fd < 0) {
    delete_handle_win(h);
    CloseHandle(h);
    return UV_EMFILE;
  }
  return fd;
}

int pc_unlink_beneath(const char *path, int is_dir) {
  HANDLE hdir = INVALID_HANDLE_VALUE;
  wchar_t wdir[PC_PATH_CAP];
  char base[512];
  int trailing = 0;
  int r = open_verified_parent_win(path, &hdir, wdir, sizeof(wdir) / sizeof(wdir[0]), base, sizeof(base), &trailing);
  if (r < 0) return r;
  wchar_t wfull[PC_PATH_CAP];
  int jr = join_child_wide(wdir, base, wfull, sizeof(wfull) / sizeof(wfull[0]));
  if (jr < 0) { CloseHandle(hdir); return jr; }
  HANDLE h = CreateFileW(
      wfull,
      DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      NULL);
  if (h == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    CloseHandle(hdir);
    return win_err(err);
  }
  int vr = verify_handle_beneath(h);
  if (vr < 0) {
    CloseHandle(h);
    CloseHandle(hdir);
    return vr;
  }
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info)) {
    DWORD err = GetLastError();
    CloseHandle(h);
    CloseHandle(hdir);
    return win_err(err);
  }
  int ret;
  if (is_dir) {
    ret = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? delete_handle_win(h) : UV_ENOTDIR;
  } else if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    ret = UV_EISDIR;
  } else {
    ret = delete_handle_win(h);
  }
  CloseHandle(h);
  CloseHandle(hdir);
  return ret;
}

int pc_mkdir_beneath(const char *path, uint32_t mode) {
  (void)mode;
  HANDLE hdir = INVALID_HANDLE_VALUE;
  wchar_t wdir[PC_PATH_CAP];
  char base[512];
  int trailing = 0;
  int r = open_verified_parent_win(path, &hdir, wdir, sizeof(wdir) / sizeof(wdir[0]), base, sizeof(base), &trailing);
  if (r < 0) return r;
  wchar_t wfull[PC_PATH_CAP];
  int jr = join_child_wide(wdir, base, wfull, sizeof(wfull) / sizeof(wfull[0]));
  if (jr < 0) { CloseHandle(hdir); return jr; }
  int ret = CreateDirectoryW(wfull, NULL) ? 0 : win_err(GetLastError());
  if (ret == 0) {
    HANDLE hc = CreateFileW(
        wfull,
        FILE_READ_ATTRIBUTES | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    if (hc != INVALID_HANDLE_VALUE) {
      int vr = verify_handle_beneath(hc);
      if (vr < 0) {
        delete_handle_win(hc);
        ret = vr;
      }
      CloseHandle(hc);
    }
  }
  CloseHandle(hdir);
  return ret;
}

static int rename_or_link_win(const char *src, const char *dst, int is_link, int noreplace) {
  HANDLE sdir = INVALID_HANDLE_VALUE, ddir = INVALID_HANDLE_VALUE;
  wchar_t wsdir[PC_PATH_CAP], wddir[PC_PATH_CAP];
  char sbase[512], dbase[512];
  int t1 = 0, t2 = 0;
  int r = open_verified_parent_win(src, &sdir, wsdir, sizeof(wsdir) / sizeof(wsdir[0]), sbase, sizeof(sbase), &t1);
  if (r < 0) return r;
  r = open_verified_parent_win(dst, &ddir, wddir, sizeof(wddir) / sizeof(wddir[0]), dbase, sizeof(dbase), &t2);
  if (r < 0) { CloseHandle(sdir); return r; }
  if (noreplace && t2) { CloseHandle(sdir); CloseHandle(ddir); return UV_EEXIST; }
  wchar_t wsrc[PC_PATH_CAP], wdbase[260];
  r = join_child_wide(wsdir, sbase, wsrc, sizeof(wsrc) / sizeof(wsrc[0]));
  if (r < 0) { CloseHandle(sdir); CloseHandle(ddir); return r; }
  r = utf8_to_wide(dbase, strlen(dbase), wdbase, sizeof(wdbase) / sizeof(wdbase[0]));
  if (r < 0) { CloseHandle(sdir); CloseHandle(ddir); return r; }
  size_t wblen = (size_t)r;

  DWORD desired = is_link ? FILE_READ_ATTRIBUTES : (DELETE | FILE_READ_ATTRIBUTES);
  HANDLE hsrc = CreateFileW(
      wsrc,
      desired,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      NULL);
  if (hsrc == INVALID_HANDLE_VALUE) {
    DWORD err = GetLastError();
    CloseHandle(sdir);
    CloseHandle(ddir);
    return win_err(err);
  }
  wchar_t wsrc_final[PC_PATH_CAP];
  int vr = verify_handle_beneath_path(hsrc, is_link ? wsrc_final : NULL, PC_PATH_CAP);
  if (vr < 0) {
    CloseHandle(hsrc);
    CloseHandle(sdir);
    CloseHandle(ddir);
    return vr;
  }

  int ret = 0;
  if (is_link) {
    wchar_t wdst_final[PC_PATH_CAP];
    ret = join_child_wide(wddir, dbase, wdst_final, sizeof(wdst_final) / sizeof(wdst_final[0]));
    if (ret == 0) {
      if (!CreateHardLinkW(wdst_final, wsrc_final, NULL)) {
        DWORD err = GetLastError();
        ret = (err == ERROR_ALREADY_EXISTS || err == ERROR_FILE_EXISTS) ? UV_EEXIST : win_err(err);
      } else {
        HANDLE hl = CreateFileW(
            wdst_final,
            FILE_READ_ATTRIBUTES | DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            NULL,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            NULL);
        if (hl != INVALID_HANDLE_VALUE) {
          int lvr = verify_handle_beneath(hl);
          if (lvr < 0) {
            delete_handle_win(hl);
            ret = lvr;
          }
          CloseHandle(hl);
        }
      }
    }
  } else {
    size_t sz = sizeof(FILE_RENAME_INFO) + (wblen + 1) * sizeof(WCHAR);
    FILE_RENAME_INFO *info = calloc(1, sz);
    if (!info) abort();
    info->ReplaceIfExists = noreplace ? FALSE : TRUE;
    info->RootDirectory = ddir;
    info->FileNameLength = (DWORD)(wblen * sizeof(WCHAR));
    memcpy(info->FileName, wdbase, wblen * sizeof(WCHAR));
    if (!SetFileInformationByHandle(hsrc, FileRenameInfo, info, (DWORD)sz)) {
      DWORD err = GetLastError();
      if (noreplace && (err == ERROR_ALREADY_EXISTS || err == ERROR_FILE_EXISTS)) ret = UV_EEXIST;
      else ret = win_err(err);
    }
    free(info);
  }

  CloseHandle(hsrc);
  CloseHandle(sdir);
  CloseHandle(ddir);
  return ret;
}

int pc_rename_beneath(const char *src, const char *dst) {
  return rename_or_link_win(src, dst, 0, 0);
}

int pc_rename_noreplace_beneath(const char *src, const char *dst) {
  return rename_or_link_win(src, dst, 0, 1);
}

int pc_set_meta_beneath(const char *path, uint8_t flags, uint32_t mode, uint64_t atime_ns, uint64_t mtime_ns) {
  int nofollow = (flags & 32) != 0;
  wchar_t wtarget[PC_PATH_CAP];
  int r = resolve_win(path, !nofollow, 0, 0, wtarget, sizeof(wtarget) / sizeof(wtarget[0]), NULL, 0, NULL, 0);
  if (r < 0) return r;
  DWORD cflags = FILE_FLAG_BACKUP_SEMANTICS | (nofollow ? FILE_FLAG_OPEN_REPARSE_POINT : 0);
  HANDLE h = CreateFileW(
      wtarget,
      FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      cflags,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  if (vr < 0) {
    CloseHandle(h);
    return vr;
  }
  int ret = 0;
  if ((flags & (2 | 4 | 8 | 16)) != 0) {
    FILETIME ft_now;
    GetSystemTimeAsFileTime(&ft_now);
    FILETIME ft_a, ft_m;
    const FILETIME *pa = NULL, *pm = NULL;
    if (flags & 8) pa = &ft_now;
    else if (flags & 2) { ns_to_filetime(atime_ns, &ft_a); pa = &ft_a; }
    if (flags & 16) pm = &ft_now;
    else if (flags & 4) { ns_to_filetime(mtime_ns, &ft_m); pm = &ft_m; }
    if (!SetFileTime(h, NULL, pa, pm)) ret = win_err(GetLastError());
  }
  if (ret == 0 && (flags & 1)) {
    FILE_BASIC_INFO basic;
    if (!GetFileInformationByHandleEx(h, FileBasicInfo, &basic, sizeof(basic))) {
      ret = win_err(GetLastError());
    } else if (!(basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
      DWORD next = (mode & 0222) == 0 ? (basic.FileAttributes | FILE_ATTRIBUTE_READONLY) : (basic.FileAttributes & ~FILE_ATTRIBUTE_READONLY);
      if (next != basic.FileAttributes) {
        if (next == 0) next = FILE_ATTRIBUTE_NORMAL;
        FILE_BASIC_INFO upd;
        memset(&upd, 0, sizeof(upd));
        upd.FileAttributes = next;
        if (!SetFileInformationByHandle(h, FileBasicInfo, &upd, sizeof(upd))) {
          ret = win_err(GetLastError());
        }
      }
    }
  }
  CloseHandle(h);
  return ret;
}

int pc_symlink_beneath(const char *target, const char *link_path) {
  HANDLE hdir = INVALID_HANDLE_VALUE;
  wchar_t wdir[PC_PATH_CAP];
  char base[512];
  int trailing = 0;
  int r = open_verified_parent_win(link_path, &hdir, wdir, sizeof(wdir) / sizeof(wdir[0]), base, sizeof(base), &trailing);
  if (r < 0) return r;
  wchar_t wlink[PC_PATH_CAP];
  int jr = join_child_wide(wdir, base, wlink, sizeof(wlink) / sizeof(wlink[0]));
  if (jr < 0) { CloseHandle(hdir); return jr; }

  size_t tlen = strlen(target);
  char norm_target[PC_PATH_CAP];
  if (tlen >= sizeof(norm_target)) { CloseHandle(hdir); return UV_ENAMETOOLONG; }
  for (size_t i = 0; i < tlen; i++) {
    norm_target[i] = (target[i] == '/') ? '\\' : target[i];
  }
  norm_target[tlen] = '\0';

  wchar_t wtarget[PC_PATH_CAP];
  int wt = utf8_to_wide(norm_target, tlen, wtarget, sizeof(wtarget) / sizeof(wtarget[0]));
  if (wt < 0) { CloseHandle(hdir); return wt; }

  DWORD sflags = SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE;
  if (tlen > 0 && norm_target[tlen - 1] == '\\') {
    sflags |= SYMBOLIC_LINK_FLAG_DIRECTORY;
  } else if (norm_target[0] != '\\' && strchr(norm_target, ':') == NULL) {
    char combined[PC_PATH_CAP * 2];
    char parent_rel[PC_PATH_CAP];
    int tr2 = 0;
    char base2[512];
    if (split_parent_base_win(link_path, parent_rel, sizeof(parent_rel), base2, sizeof(base2), &tr2) == 0) {
      if (strlen(parent_rel) + 1 + tlen < sizeof(combined)) {
        snprintf(combined, sizeof(combined), "%s/%s", parent_rel, target);
        wchar_t wprobe[PC_PATH_CAP];
        if (resolve_win(combined, 1, 0, 1, wprobe, sizeof(wprobe) / sizeof(wprobe[0]), NULL, 0, NULL, 0) == 0) {
          sflags |= SYMBOLIC_LINK_FLAG_DIRECTORY;
        }
      }
    }
  }
  int ret = CreateSymbolicLinkW(wlink, wtarget, sflags) ? 0 : win_err(GetLastError());
  if (ret == 0) {
    HANDLE hl = CreateFileW(
        wlink,
        FILE_READ_ATTRIBUTES | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        NULL);
    if (hl != INVALID_HANDLE_VALUE) {
      int vr = verify_handle_beneath(hl);
      if (vr < 0) {
        delete_handle_win(hl);
        ret = vr;
      }
      CloseHandle(hl);
    }
  }
  CloseHandle(hdir);
  return ret;
}

int pc_link_beneath(const char *src, const char *dst) {
  return rename_or_link_win(src, dst, 1, 1);
}

int64_t pc_readlink_beneath(const char *path, char *buf, size_t cap) {
  wchar_t wdir[PC_PATH_CAP];
  char base[512];
  int trailing = 0;
  int r = resolve_parent_win(path, wdir, sizeof(wdir) / sizeof(wdir[0]), base, sizeof(base), &trailing);
  if (r < 0) return r;
  wchar_t wfull[PC_PATH_CAP];
  int jr = join_child_wide(wdir, base, wfull, sizeof(wfull) / sizeof(wfull[0]));
  if (jr < 0) return jr;
  DWORD attrs = GetFileAttributesW(wfull);
  if (attrs == INVALID_FILE_ATTRIBUTES) return win_err(GetLastError());
  if (!(attrs & FILE_ATTRIBUTE_REPARSE_POINT)) return UV_EINVAL;
  int is_link = 0;
  int rr = read_reparse_target(wfull, 0, buf, cap, &is_link);
  if (rr < 0) return rr;
  if (!is_link) return UV_EINVAL;
  return (int64_t)rr;
}

int64_t pc_realpath_beneath(const char *path, char *buf, size_t cap) {
  wchar_t wtarget[PC_PATH_CAP];
  int r = resolve_win(path, 1, 0, 0, wtarget, sizeof(wtarget) / sizeof(wtarget[0]), NULL, 0, buf, cap);
  if (r < 0) return r;
  if (GetFileAttributesW(wtarget) == INVALID_FILE_ATTRIBUTES) return win_err(GetLastError());
  return (int64_t)strlen(buf);
}

int64_t pc_read(int fd, uint8_t *into, size_t n) {
  HANDLE h = (HANDLE)_get_osfhandle(fd);
  if (h == INVALID_HANDLE_VALUE) return UV_EBADF;
  DWORD want = n > 0x7fffffffU ? 0x7fffffffU : (DWORD)n;
  DWORD got = 0;
  if (!ReadFile(h, into, want, &got, NULL)) {
    DWORD err = GetLastError();
    if (err == ERROR_BROKEN_PIPE) return 0;
    return win_err(err);
  }
  return (int64_t)got;
}

int64_t pc_write(int fd, const uint8_t *data, size_t n) {
  HANDLE h = (HANDLE)_get_osfhandle(fd);
  if (h == INVALID_HANDLE_VALUE) return UV_EBADF;
  DWORD want = n > 0x7fffffffU ? 0x7fffffffU : (DWORD)n;
  DWORD wrote = 0;
  if (!WriteFile(h, data, want, &wrote, NULL)) {
    DWORD err = GetLastError();
    if (err == ERROR_BROKEN_PIPE || err == ERROR_NO_DATA) return UV_EPIPE;
    return win_err(err);
  }
  return (int64_t)wrote;
}

int64_t pc_read_timeout(int fd, uint8_t *into, size_t n, int64_t timeout_ms) {
  HANDLE h = (HANDLE)_get_osfhandle(fd);
  if (h == INVALID_HANDLE_VALUE) return UV_EBADF;
  if (timeout_ms >= 0) {
    DWORD ftype = GetFileType(h);
    uint64_t deadline_ns = uv_hrtime() + (uint64_t)timeout_ms * 1000000ULL;
    if (ftype == FILE_TYPE_PIPE) {
      while (1) {
        DWORD avail = 0;
        if (!PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL)) {
          DWORD err = GetLastError();
          if (err == ERROR_BROKEN_PIPE) return 0;
          return win_err(err);
        }
        if (avail > 0) break;
        if (uv_hrtime() >= deadline_ns) return UV_ETIMEDOUT;
        uv_sleep(5);
      }
    } else if (ftype == FILE_TYPE_CHAR) {
      DWORD wait_ms = 0;
      uint64_t now_ns = uv_hrtime();
      if (now_ns < deadline_ns) {
        uint64_t rem = (deadline_ns - now_ns + 999999ULL) / 1000000ULL;
        wait_ms = rem > (uint64_t)INFINITE - 1 ? INFINITE - 1 : (DWORD)rem;
      }
      DWORD wr = WaitForSingleObject(h, wait_ms);
      if (wr == WAIT_TIMEOUT) return UV_ETIMEDOUT;
      if (wr == WAIT_FAILED) return win_err(GetLastError());
    }
  }
  return pc_read(fd, into, n);
}

void pc_clock_now(int64_t *realtime_ns, uint64_t *mono_ns, int32_t *tz_offset_sec) {
  uv_timeval64_t tv;
  uv_gettimeofday(&tv);
  *realtime_ns = (int64_t)tv.tv_sec * 1000000000LL + (int64_t)tv.tv_usec * 1000LL;
  *mono_ns = uv_hrtime();
  TIME_ZONE_INFORMATION tzi;
  DWORD res = GetTimeZoneInformation(&tzi);
  if (res == TIME_ZONE_ID_INVALID) {
    *tz_offset_sec = 0;
  } else {
    LONG bias = tzi.Bias + (res == TIME_ZONE_ID_DAYLIGHT ? tzi.DaylightBias : tzi.StandardBias);
    *tz_offset_sec = (int32_t)(-bias * 60);
  }
}

int pc_chown_beneath(const char *path, int nofollow, int32_t uid, int32_t gid) {
  (void)path; (void)nofollow; (void)uid; (void)gid;
  return UV_ENOSYS;
}

int pc_statfs_beneath(const char *path, pc_statfs_t *out) {
  wchar_t wtarget[PC_PATH_CAP];
  int r = resolve_win(path, 1, 0, 0, wtarget, sizeof(wtarget) / sizeof(wtarget[0]), NULL, 0, NULL, 0);
  if (r < 0) return r;
  HANDLE h = CreateFileW(
      wtarget,
      FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  BY_HANDLE_FILE_INFORMATION info;
  DWORD info_err = 0;
  if (vr == 0 && !GetFileInformationByHandle(h, &info)) info_err = GetLastError();
  CloseHandle(h);
  if (vr < 0) return vr;
  if (info_err != 0) return win_err(info_err);

  if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
    wchar_t *slash = wcsrchr(wtarget, L'\\');
    if (slash) {
      if (slash > wtarget + 2 && *(slash - 1) == L':') *(slash + 1) = L'\0';
      else *slash = L'\0';
    }
  }
  ULARGE_INTEGER avail, total, total_free;
  if (!GetDiskFreeSpaceExW(wtarget, &avail, &total, &total_free)) {
    return win_err(GetLastError());
  }
  const uint64_t bsize = 4096;
  out->frsize = bsize;
  out->blocks = total.QuadPart / bsize;
  out->bfree = total_free.QuadPart / bsize;
  out->bavail = avail.QuadPart / bsize;
  out->files = 0;
  out->ffree = 0;
  out->favail = 0;
  return 0;
}

int pc_sync_beneath(const char *path) {
  if (!path || path[0] == '\0') return 0;
  wchar_t wtarget[PC_PATH_CAP];
  int r = resolve_win(path, 1, 0, 0, wtarget, sizeof(wtarget) / sizeof(wtarget[0]), NULL, 0, NULL, 0);
  if (r < 0) return r;
  DWORD attrs = GetFileAttributesW(wtarget);
  if (attrs == INVALID_FILE_ATTRIBUTES) return win_err(GetLastError());
  int is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
  HANDLE h = CreateFileW(
      wtarget,
      is_dir ? FILE_READ_ATTRIBUTES : GENERIC_WRITE,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      NULL,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS,
      NULL);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  if (vr < 0) {
    CloseHandle(h);
    return vr;
  }
  int ret = 0;
  if (!FlushFileBuffers(h)) {
    DWORD err = GetLastError();
    if (!(is_dir && err == ERROR_ACCESS_DENIED)) ret = win_err(err);
  }
  CloseHandle(h);
  return ret;
}

int pc_mkfifo_beneath(const char *path, uint32_t mode) {
  (void)path; (void)mode;
  return UV_ENOSYS;
}

int pc_truncate_beneath(const char *path, uint64_t size, int create) {
  wchar_t wtarget[PC_PATH_CAP];
  size_t plen = path ? strlen(path) : 0;
  int has_trailing = plen > 0 && (path[plen - 1] == '/' || path[plen - 1] == '\\');
  HANDLE h = INVALID_HANDLE_VALUE;
  HANDLE hdir = INVALID_HANDLE_VALUE;
  int r = resolve_win(path, 1, 0, 0, wtarget, sizeof(wtarget) / sizeof(wtarget[0]), NULL, 0, NULL, 0);
  if (r >= 0) {
    if (has_trailing) return UV_EISDIR;
    h = CreateFileW(
        wtarget,
        GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
  } else if (r == UV_ENOENT && create) {
    if (has_trailing) return UV_EISDIR;
    wchar_t wdir[PC_PATH_CAP];
    char base[512];
    int trailing = 0;
    r = open_verified_parent_win(path, &hdir, wdir, sizeof(wdir) / sizeof(wdir[0]), base, sizeof(base), &trailing);
    if (r < 0) return r;
    if (trailing) { CloseHandle(hdir); return UV_EISDIR; }
    r = join_child_wide(wdir, base, wtarget, sizeof(wtarget) / sizeof(wtarget[0]));
    if (r < 0) { CloseHandle(hdir); return r; }
    h = CreateFileW(
        wtarget,
        GENERIC_WRITE | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL);
  } else {
    return r;
  }
  if (hdir != INVALID_HANDLE_VALUE) CloseHandle(hdir);
  if (h == INVALID_HANDLE_VALUE) return win_err(GetLastError());
  int vr = verify_handle_beneath(h);
  if (vr < 0) {
    delete_handle_win(h);
    CloseHandle(h);
    return vr;
  }
  LARGE_INTEGER li;
  li.QuadPart = (LONGLONG)size;
  int ret = 0;
  if (!SetFilePointerEx(h, li, NULL, FILE_BEGIN) || !SetEndOfFile(h)) {
    ret = win_err(GetLastError());
  }
  CloseHandle(h);
  return ret;
}

size_t pc_get_env(uint8_t *buf, size_t cap) {
  LPWCH env = GetEnvironmentStringsW();
  if (!env) return 0;
  size_t total = 0;
  int first = 1;
  for (const wchar_t *p = env; *p != L'\0'; p += wcslen(p) + 1) {
    if (p[0] == L'=') continue;
    int wlen = (int)wcslen(p);
    int need = WideCharToMultiByte(CP_UTF8, 0, p, wlen, NULL, 0, NULL, NULL);
    if (need < 0) continue;
    if (!first) {
      if (buf && total < cap) buf[total] = '\0';
      total++;
    }
    first = 0;
    if (buf && total + (size_t)need <= cap) {
      WideCharToMultiByte(CP_UTF8, 0, p, wlen, (char *)(buf + total), need, NULL, NULL);
    }
    total += (size_t)need;
  }
  FreeEnvironmentStringsW(env);
  return total;
}

int64_t pc_getcwd(char *buf, size_t cap) {
  wchar_t wbuf[PC_PATH_CAP];
  DWORD n = GetCurrentDirectoryW(PC_PATH_CAP, wbuf);
  if (n == 0 || n >= PC_PATH_CAP) return n == 0 ? win_err(GetLastError()) : UV_ENAMETOOLONG;
  return wide_to_utf8(wbuf, n, buf, cap);
}

#else

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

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

#ifdef __APPLE__
#include <sys/attr.h>

// <sys/vnode.h>'s VDIR, which zig's macOS headers do not carry.
enum { PC_VDIR = 2 };

// macOS lists a directory with getattrlistbulk, which answers each entry's
// attributes with its name and so spares a stat per entry. A directory's
// link count it answers is not stat's, so a directory is stat'ed.
typedef struct {
  int fd;
  char *buf;
  int left;
  char *at;
} pc_dir_t;

enum { PC_BULK_CAP = 64 * 1024 };

static const struct attrlist pc_bulk_attrs = {
    .bitmapcount = ATTR_BIT_MAP_COUNT,
    .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_ERROR | ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE |
                  ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME | ATTR_CMN_ACCTIME | ATTR_CMN_OWNERID | ATTR_CMN_GRPID |
                  ATTR_CMN_ACCESSMASK | ATTR_CMN_FILEID,
    .fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_DATALENGTH,
};

void *pc_scandir_beneath(const char *path, int *error) {
  int fd = -1;
  int r = resolve_mac(path, 1, 0, 1, &fd, NULL, 0, NULL, 0);
  if (r < 0) {
    *error = r;
    return NULL;
  }
  pc_dir_t *pd = malloc(sizeof *pd);
  char *buf = malloc(PC_BULK_CAP);
  if (!pd || !buf) abort();
  *pd = (pc_dir_t){fd, buf, 0, buf};
  return pd;
}

// Attributes come packed in the order of their bits, each padded to 4 bytes.
#define PC_TAKE(dst)                \
  do {                              \
    memcpy(&(dst), q, sizeof(dst)); \
    q += (sizeof(dst) + 3) & ~3u;   \
  } while (0)

int pc_scandir_next_stat(void *dir_ptr, char *name_buf, size_t name_cap, pc_stat_t *st, int *error) {
  pc_dir_t *pd = (pc_dir_t *)dir_ptr;
  if (pd->left == 0) {
    int n = getattrlistbulk(pd->fd, (struct attrlist *)&pc_bulk_attrs, pd->buf, PC_BULK_CAP, 0);
    if (n < 0) {
      *error = -errno;
      return 0;
    }
    if (n == 0) {
      *error = 0;
      return 0;
    }
    pd->left = n;
    pd->at = pd->buf;
  }
  char *p = pd->at;
  uint32_t len;
  memcpy(&len, p, 4);
  pd->at = p + len;
  pd->left--;
  char *q = p + 4;
  attribute_set_t ret;
  PC_TAKE(ret);
  uint32_t err = 0;
  if (ret.commonattr & ATTR_CMN_ERROR) PC_TAKE(err);
  char *name_ref = q;
  attrreference_t name_at;
  PC_TAKE(name_at);
  const char *name = name_ref + name_at.attr_dataoffset;
  size_t nlen = strlen(name);
  if (nlen >= name_cap) {
    *error = -ENAMETOOLONG;
    return -1;
  }
  memcpy(name_buf, name, nlen + 1);
  if (err) {
    *error = -(int)err;
    return -1;
  }
  // An attribute the volume does not answer is left out of the packing.
  attrgroup_t want = pc_bulk_attrs.commonattr & ~ATTR_CMN_ERROR;
  if ((ret.commonattr & want) != want) {
    *error = -ENOTSUP;
    return -1;
  }
  struct stat sb;
  memset(&sb, 0, sizeof sb);
  fsobj_type_t type = 0;
  uint32_t mode = 0;
  PC_TAKE(sb.st_dev);
  PC_TAKE(type);
  PC_TAKE(sb.st_mtimespec);
  PC_TAKE(sb.st_ctimespec);
  PC_TAKE(sb.st_atimespec);
  PC_TAKE(sb.st_uid);
  PC_TAKE(sb.st_gid);
  PC_TAKE(mode);
  PC_TAKE(sb.st_ino);
  if (type == PC_VDIR) {
    if (fstatat(pd->fd, name, &sb, AT_SYMLINK_NOFOLLOW) != 0) {
      *error = -errno;
      return -1;
    }
  } else {
    if ((ret.fileattr & pc_bulk_attrs.fileattr) != pc_bulk_attrs.fileattr) {
      *error = -ENOTSUP;
      return -1;
    }
    uint32_t nlink = 0;
    off_t size = 0;
    PC_TAKE(nlink);
    PC_TAKE(size);
    sb.st_mode = (mode_t)mode;
    sb.st_nlink = (nlink_t)nlink;
    sb.st_size = size;
  }
  fill_stat(&sb, st);
  return 1;
}

void pc_scandir_end(void *dir_ptr) {
  pc_dir_t *pd = (pc_dir_t *)dir_ptr;
  close(pd->fd);
  free(pd->buf);
  free(pd);
}
#else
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
#endif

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

int64_t pc_read_timeout(int fd, uint8_t *into, size_t n, int64_t timeout_ms) {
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
  return r < 0 ? -errno : (int64_t)r;
}

int pc_is_etimedout(int64_t r) {
  return r == -ETIMEDOUT ? 1 : 0;
}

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

int64_t pc_readlink_beneath(const char *path, char *buf, size_t cap) {
  int dir_fd = -1;
  char base[NAME_MAX + 1];
  int trailing = 0;
  int r = resolve_parent(path, &dir_fd, base, sizeof(base), &trailing);
  if (r < 0) return r;
  ssize_t n = readlinkat(dir_fd, base, buf, cap);
  int64_t ret = n < 0 ? -errno : (int64_t)n;
  close(dir_fd);
  return ret;
}

int64_t pc_realpath_beneath(const char *path, char *buf, size_t cap) {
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
    return (int64_t)rlen;
  }
  return PC_EESCAPE;
#else
  int fd = -1;
  char base_tmp[NAME_MAX + 1];
  int r = resolve_mac(path, 1, 1, 0, &fd, base_tmp, sizeof(base_tmp), buf, cap);
  if (r < 0) return r;
  close(fd);
  return (int64_t)strlen(buf);
#endif
}

int64_t pc_read(int fd, uint8_t *into, size_t n) {
  uv_fs_t req;
  uv_buf_t buf = uv_buf_init((char *)into, (unsigned)n);
  int64_t r = uv_fs_read(loop, &req, fd, &buf, 1, -1, NULL);
  uv_fs_req_cleanup(&req);
  return r;
}

int64_t pc_write(int fd, const uint8_t *data, size_t n) {
  uv_fs_t req;
  uv_buf_t buf = uv_buf_init((char *)data, (unsigned)n);
  int64_t r = uv_fs_write(loop, &req, fd, &buf, 1, -1, NULL);
  uv_fs_req_cleanup(&req);
  return r;
}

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

int64_t pc_getcwd(char *buf, size_t cap) {
  if (!getcwd(buf, cap)) return -errno;
  return (int64_t)strlen(buf);
}

#endif

// how: 0 reads, 1 writes from empty, 2 appends.
int pc_open(const char *path, int how) {
  int flags = how == 0 ? UV_FS_O_RDONLY : UV_FS_O_WRONLY | UV_FS_O_CREAT | (how == 1 ? UV_FS_O_TRUNC : UV_FS_O_APPEND);
  uv_fs_t req;
  int r = uv_fs_open(loop, &req, path, flags, 0644, NULL);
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
  char resolved[PC_PATH_CAP];
  int64_t chk = pc_realpath_beneath(path, resolved, sizeof(resolved));
  if (chk < 0) return (int)chk;
  uv_fs_event_t *handle = malloc(sizeof *handle);
  if (!handle || uv_fs_event_init(loop, handle) != 0) abort();
  handle->data = pc_strdup(path);
  on_change = callback;
  int r = uv_fs_event_start(handle, changed, path, 0);
  if (r != 0) uv_close((uv_handle_t *)handle, closed);
  return r;
}

int pc_run_once(void) { return uv_run(loop, UV_RUN_ONCE); }
void pc_run_nowait(void) { uv_run(loop, UV_RUN_NOWAIT); }
void pc_sleep(unsigned ms) { uv_sleep(ms); }

static void timer_nop_shared(uv_timer_t *t) { (void)t; }

void pc_timer_wait_ms(uint64_t ms) {
  if (ms == 0) return;
  uv_loop_t tloop;
  if (uv_loop_init(&tloop) != 0) abort();
  uv_timer_t t;
  if (uv_timer_init(&tloop, &t) != 0) abort();
  uv_timer_start(&t, timer_nop_shared, ms, 0);
  uv_run(&tloop, UV_RUN_DEFAULT);
  uv_close((uv_handle_t *)&t, NULL);
  uv_run(&tloop, UV_RUN_DEFAULT);
  uv_loop_close(&tloop);
}

int pc_random_bytes(uint8_t *buf, size_t n) {
  return uv_random(NULL, NULL, buf, n, 0, NULL);
}
