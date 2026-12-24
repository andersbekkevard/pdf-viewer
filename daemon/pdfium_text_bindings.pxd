# The ABI of the PDFium calls used by the character scans in pdfium_doc.py.
# The wheel still owns the library and text-page lifetime.
from libc.stdint cimport uintptr_t
cdef extern from *:
    """
    #include <stdint.h>
    typedef struct { float left, top, right, bottom; } ScanRect;
    typedef struct { float a, b, c, d, e, f; } TitleMatrix;
    typedef struct {
      unsigned int (*unicode_at)(void *, int);
      int (*loose_box)(void *, int, ScanRect *);
      unsigned long (*font_info)(void *, int, void *, unsigned long, int *);
      int (*font_weight)(void *, int);
      int (*matrix)(void *, int, TitleMatrix *);
    } ScanAPI;
    static ScanAPI scan_api(uintptr_t code, uintptr_t box, uintptr_t font_info, uintptr_t font_weight,
                            uintptr_t matrix) {
      ScanAPI api = { (unsigned int (*)(void *, int)) code,
                      (int (*)(void *, int, ScanRect *)) box,
                      (unsigned long (*)(void *, int, void *, unsigned long, int *)) font_info,
                      (int (*)(void *, int)) font_weight,
                      (int (*)(void *, int, TitleMatrix *)) matrix };
      return api;
    }
    typedef struct {
      unsigned int (*unicode_at)(void *, int);
      int (*matrix)(void *, int, TitleMatrix *);
      double (*size)(void *, int);
      int (*box)(void *, int, double *, double *, double *, double *);
    } TitleAPI;
    static TitleAPI title_api(uintptr_t code, uintptr_t matrix, uintptr_t size, uintptr_t box) {
      TitleAPI api = { (unsigned int (*)(void *, int)) code,
                       (int (*)(void *, int, TitleMatrix *)) matrix,
                       (double (*)(void *, int)) size,
                       (int (*)(void *, int, double *, double *, double *, double *)) box };
      return api;
    }
    """
    ctypedef struct ScanRect:
        float left
        float top
        float right
        float bottom
    ctypedef struct TitleMatrix:
        float a, b, c, d, e, f
    ctypedef struct ScanAPI:
        unsigned int unicode_at(void *, int)
        int loose_box(void *, int, ScanRect *)
        unsigned long font_info(void *, int, void *, unsigned long, int *)
        int font_weight(void *, int)
        int matrix(void *, int, TitleMatrix *)
    ScanAPI scan_api(uintptr_t, uintptr_t, uintptr_t, uintptr_t, uintptr_t)
    ctypedef struct TitleAPI:
        unsigned int unicode_at(void *, int)
        int matrix(void *, int, TitleMatrix *)
        double size(void *, int)
        int box(void *, int, double *, double *, double *, double *)
    TitleAPI title_api(uintptr_t, uintptr_t, uintptr_t, uintptr_t)
    const char *build_source_sha "PDFV_TEXT_SOURCE_SHA"
