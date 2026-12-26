#include <stdio.h>
#include <stdlib.h>
#include "iibin.c"

static uint8_t original[BYTE_LIMIT];
int main(void) {
    size_t length = fread(original, 1, sizeof(original), stdin);
    memcpy(input, original, length);
    int count = iibin_decode((uint32_t)length, BYTE_LIMIT, DEPTH_LIMIT, NODE_LIMIT);
    if (count <= 0 || iibin_encode((uint32_t)length, (uint32_t)count, BYTE_LIMIT) != (int)length
        || memcmp(output, original, length)) return 1;
    uint32_t state = 12345;
    for (uint32_t iteration = 0; iteration < 3000; ++iteration) {
        memcpy(input, original, length);
        for (uint32_t n = 0; n < 3; ++n) {
            state = state * 1664525u + 1013904223u;
            input[state % length] ^= (uint8_t)(1u << ((state >> 16) % 8));
        }
        count = iibin_decode((uint32_t)length, BYTE_LIMIT, DEPTH_LIMIT, NODE_LIMIT);
        if (count > 0) (void)iibin_encode((uint32_t)length, (uint32_t)count, BYTE_LIMIT);
    }
    if (iibin_decode(UINT32_MAX, BYTE_LIMIT, DEPTH_LIMIT, NODE_LIMIT) != -1
        || iibin_encode(BYTE_LIMIT + 1, 1, BYTE_LIMIT) != -1) return 2;
    memset(&header, 0, sizeof(header)); header.type = 5; header.timestamp = 1;
    memset(nodes, 0, sizeof(Node)); nodes[0].type = 1; nodes[0].number = NAN; nodes[0].end = 1;
    if (iibin_encode(0, 1, BYTE_LIMIT) != -1) return 3;
    printf("{\"roundtrip\":true,\"mutations\":3000}\n");
    return 0;
}
