#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Return the actual inode-exhaustion error for only the two test-owned files. */
static int reject(const char *path, int flags) {
  const char *root = getenv("BETA_TEST_ENOSPC_ROOT");
  if (!root || !(flags & O_CREAT) || strncmp(path, root, strlen(root)) != 0) return 0;
  const char *name = path + strlen(root);
  char event = strcmp(name, "/source.tgz") == 0 ? 'a' : strcmp(name, "/transfer-source-finished") == 0 ? 'm' : 0;
  if (!event) return 0;
  const char *log = getenv("BETA_TEST_ENOSPC_LOG");
  int fd = syscall(SYS_openat, AT_FDCWD, log, O_WRONLY | O_APPEND | O_CREAT, 0600);
  if (fd >= 0) { syscall(SYS_write, fd, &event, 1); syscall(SYS_close, fd); }
  errno = ENOSPC;
  return 1;
}

#define OPEN_IMPL(name) \
int name(const char *path, int flags, ...) { \
  mode_t mode = 0; \
  if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = va_arg(ap, int); va_end(ap); } \
  if (reject(path, flags)) return -1; \
  int (*real_open)(const char *, int, ...) = dlsym(RTLD_NEXT, #name); \
  return real_open(path, flags, mode); \
}
#define OPENAT_IMPL(name) \
int name(int dirfd, const char *path, int flags, ...) { \
  mode_t mode = 0; \
  if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = va_arg(ap, int); va_end(ap); } \
  if (reject(path, flags)) return -1; \
  int (*real_open)(int, const char *, int, ...) = dlsym(RTLD_NEXT, #name); \
  return real_open(dirfd, path, flags, mode); \
}
OPEN_IMPL(open)
OPEN_IMPL(open64)
OPENAT_IMPL(openat)
OPENAT_IMPL(openat64)
