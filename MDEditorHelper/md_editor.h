#ifndef MD_EDITOR_H
#define MD_EDITOR_H

/* C interface of the Rust core (libmd_editor.a, src/ffi.rs). Keep in step with that file. */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct MdBuf {
    uint8_t *ptr;   /* NULL when len == 0 */
    size_t len;
} MdBuf;

typedef struct MdResponse {
    uint16_t status;
    MdBuf headers;  /* JSON object */
    MdBuf body;
} MdResponse;

/* 0 = ok. Idempotent. `config` is JSON { root, extra_roots, home, native_token }. */
int md_init(const uint8_t *config, size_t len);

/* 0 = ok and `out` is filled (release it with md_response_free). Non-zero = no response:
   1 not initialised, 2 bad input, 3 internal panic (caught), 4 init failure. */
int md_request(const uint8_t *meta, size_t meta_len,
               const uint8_t *body, size_t body_len,
               MdResponse *out);

/* Releases the buffers inside `out`. Safe on a zeroed response. */
void md_response_free(MdResponse *out);

#ifdef __cplusplus
}
#endif

#endif
