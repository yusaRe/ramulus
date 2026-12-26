/* Exercise the actual FreeType path without changing the machine's sandbox. */
#include "compat.c"
#include <assert.h>
#include <stdlib.h>

static int failure;
static FT_Error fail_open(FT_Library lib, const char *path, FT_Long index, FT_Face *face) {
    (void)lib;
    (void)path;
    (void)index;
    (void)face;
    if (failure) errno = failure;
    return FT_Err_Cannot_Open_Resource;
}

static void test_fonts(void) {
    FT_Library lib;
    FT_Face face;
    assert(!FT_Init_FreeType(&lib));
    struct font *font = &fonts[1];
    assert(!font->data); /* The test executable is not Firefox. */
    assert(!FT_New_Face(lib, font->path, 0, &face));
    FT_Done_Face(face);
    map_font(font);
    assert(font->data);
    open_face = fail_open;

    errno = ENOSYS; /* A stale error must not trigger the fallback. */
    assert(FT_New_Face(lib, font->path, 0, &face) == FT_Err_Cannot_Open_Resource);
    failure = EACCES;
    assert(FT_New_Face(lib, font->path, 0, &face) == FT_Err_Cannot_Open_Resource);
    assert(errno == EACCES);
    failure = ENOSYS;
    assert(FT_New_Face(lib, "other.ttf", 0, &face) == FT_Err_Cannot_Open_Resource);
    assert(!FT_New_Face(lib, font->path, 2, &face));
    assert(face->face_index == 2 && FT_Get_Char_Index(face, 0x4E2D));
    FT_Done_Face(face);
    FT_Done_FreeType(lib);
}

static void test_files(void) {
    char path[] = "font.XXXXXX";
    int fd = mkstemp(path);
    assert(fd >= 0 && write(fd, "x", 1) == 1);
    struct font file = {.path = path};
    map_font(&file);
    assert(!file.data);
    assert(!fchmod(fd, 0666));
    map_font(&file);
    assert(!file.data);
    close(fd);
    assert(!unlink(path));
    assert(!symlink(NOTO "NotoSansCJK-Regular.ttc", path));
    map_font(&file);
    assert(!file.data);
    assert(!unlink(path));
}

static int check_flags(const char *name, unsigned flags) {
    assert(!strcmp(name, "test") && flags == 0x80000003u);
    errno = EINVAL;
    return -1;
}

int main(void) {
    test_fonts();
    test_files();
    create_memfd = check_flags;
    assert(memfd_create("test", 0x80000003u) == -1 && errno == EINVAL);
    return 0;
}
