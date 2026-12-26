#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <ft2build.h>
#include FT_FREETYPE_H
#include <limits.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

static FT_Error (*open_face)(FT_Library, const char *, FT_Long, FT_Face *);
static int (*create_memfd)(const char *, unsigned);

struct font {
    const char *path;
    const FT_Byte *data;
    FT_Long size;
};

/* Only public Debian fonts. Never scan fontconfig, the profile or user directories. */
#define NOTO "/usr/share/fonts/opentype/noto/"
#define DEJAVU "/usr/share/fonts/truetype/dejavu/"
#define QUICKSAND "/usr/share/fonts/truetype/quicksand/"
static struct font fonts[] = {
    {.path = "/usr/lib/firefox-esr/fonts/TwemojiMozilla.ttf"},
    {.path = NOTO "NotoSansCJK-Regular.ttc"},
    {.path = NOTO "NotoSansCJK-Bold.ttc"},
    {.path = NOTO "NotoSerifCJK-Regular.ttc"},
    {.path = NOTO "NotoSerifCJK-Bold.ttc"},
    {.path = DEJAVU "DejaVuSans.ttf"},
    {.path = DEJAVU "DejaVuSans-Bold.ttf"},
    {.path = DEJAVU "DejaVuSansMono.ttf"},
    {.path = DEJAVU "DejaVuSansMono-Bold.ttf"},
    {.path = DEJAVU "DejaVuSansMono-Oblique.ttf"},
    {.path = DEJAVU "DejaVuSansMono-BoldOblique.ttf"},
    {.path = DEJAVU "DejaVuSerif.ttf"},
    {.path = DEJAVU "DejaVuSerif-Bold.ttf"},
    {.path = QUICKSAND "Quicksand-Regular.ttf"},
    {.path = QUICKSAND "Quicksand-Medium.ttf"},
    {.path = QUICKSAND "Quicksand-Bold.ttf"},
    {.path = QUICKSAND "Quicksand-Light.ttf"},
};

static void map_font(struct font *font) {
    int fd = open(font->path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY);
    if (fd < 0) return;
    struct stat st;
    if (!fstat(fd, &st) && S_ISREG(st.st_mode) && (st.st_mode & S_IROTH) &&
        !(st.st_mode & (S_IWGRP | S_IWOTH)) && st.st_size > 0 && st.st_size <= 32 * 1024 * 1024) {
        void *data = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
        if (data != MAP_FAILED) {
            font->data = data;
            font->size = st.st_size;
        }
    }
    close(fd);
}

__attribute__((constructor)) static void prepare(void) {
    open_face = dlsym(RTLD_NEXT, "FT_New_Face");
    create_memfd = dlsym(RTLD_NEXT, "memfd_create");
    static const char firefox[] = "/usr/lib/firefox-esr/firefox-esr";
    /* PRoot must fit the host path before translating it to the shorter guest path. */
    char exe[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe));
    if (n != sizeof(firefox) - 1 || memcmp(exe, firefox, sizeof(firefox) - 1)) return;

    /* The mappings must outlive every FT_Face, including faces opened by child processes. */
    for (size_t i = 0; i < sizeof(fonts) / sizeof(*fonts); ++i) map_font(&fonts[i]);
}

FT_Error FT_New_Face(FT_Library lib, const char *path, FT_Long index, FT_Face *face) {
    if (!open_face) return FT_Err_Cannot_Open_Resource;
    int saved = errno;
    errno = 0;
    FT_Error error = open_face(lib, path, index, face);
    if (error == FT_Err_Cannot_Open_Resource && errno == ENOSYS && path) {
        for (size_t i = 0; i < sizeof(fonts) / sizeof(*fonts); ++i) {
            const struct font *font = &fonts[i];
            if (font->data && !strcmp(font->path, path)) {
                errno = saved;
                return FT_New_Memory_Face(lib, font->data, font->size, index, face);
            }
        }
    }
    if (!errno) errno = saved;
    return error;
}

int memfd_create(const char *name, unsigned flags) {
    if (!create_memfd) {
        errno = ENOSYS;
        return -1;
    }
    /* Reload the 32-bit argument so seccomp sees no unspecified AArch64 register
       bits above it. Keep all requested flags and the normal libc call. */
    volatile unsigned normalized = flags;
    return create_memfd(name, normalized);
}
