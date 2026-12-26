/* KingRT IIBIN v1 binary codec. Wire-compatible with packages/iibin at 1c438d82.
 * Portable C, no PHP/Zend or browser imports, allocation, or growing heap.
 * The caller supplies a bounded preorder value tree for encoding. Decoding
 * validates the wire and builds the same tree in one pass. */
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <math.h>

#define BYTE_LIMIT 524288u
#define NODE_LIMIT 2048u
#define DEPTH_LIMIT 12u
#define OBJECT_LIMIT 64u
#define ARRAY_LIMIT 128u

typedef struct {
    uint32_t type, key_offset, key_length, data_offset, length, end;
    double number;
} Node;
typedef struct {
    uint32_t type, id_present, id_offset, id_length;
    double timestamp;
    uint32_t data_index, metadata_present, metadata_index, node_count;
} Header;
_Static_assert(sizeof(Node) == 32, "IIBIN node ABI");
_Static_assert(sizeof(Header) == 40, "IIBIN header ABI");

static uint8_t input[BYTE_LIMIT], output[BYTE_LIMIT];
static Node nodes[NODE_LIMIT];
static Header header;
static uint32_t position, wire_size, node_count, depth_limit, node_limit;
static int error;

uint32_t iibin_abi_version(void) { return 1; }
uintptr_t iibin_input_pointer(void) { return (uintptr_t)input; }
uintptr_t iibin_output_pointer(void) { return (uintptr_t)output; }
uintptr_t iibin_nodes_pointer(void) { return (uintptr_t)nodes; }
uintptr_t iibin_header_pointer(void) { return (uintptr_t)&header; }

static int available(uint32_t offset, uint32_t length, uint32_t limit) {
    return offset <= limit && length <= limit - offset;
}
static uint32_t read_integer(uint32_t width) {
    if (!available(position, width, wire_size)) { error = 1; return 0; }
    uint32_t value = 0;
    for (uint32_t i = 0; i < width; ++i) value |= (uint32_t)input[position++] << (i * 8);
    return value;
}
static double read_double(void) {
    if (!available(position, 8, wire_size)) { error = 1; return 0; }
    union { uint64_t bits; double number; } value = { .bits = 0 };
    for (uint32_t i = 0; i < 8; ++i) value.bits |= (uint64_t)input[position++] << (i * 8);
    if (!isfinite(value.number)) error = 1;
    return value.number;
}
static void write_integer(uint32_t value, uint32_t width) {
    if (error || !available(position, width, wire_size)) { error = 1; return; }
    for (uint32_t i = 0; i < width; ++i) output[position++] = (uint8_t)(value >> (i * 8));
}
static void write_double(double number) {
    if (error || !isfinite(number) || !available(position, 8, wire_size)) { error = 1; return; }
    union { uint64_t bits; double number; } value = { .number = number };
    for (uint32_t i = 0; i < 8; ++i) output[position++] = (uint8_t)(value.bits >> (i * 8));
}
static int utf8(const uint8_t *bytes, uint32_t length) {
    for (uint32_t i = 0; i < length;) {
        uint32_t c = bytes[i++], count, value, minimum;
        if (c < 0x80) continue;
        if (c >= 0xc2 && c <= 0xdf) { count = 1; value = c & 31; minimum = 0x80; }
        else if (c >= 0xe0 && c <= 0xef) { count = 2; value = c & 15; minimum = 0x800; }
        else if (c >= 0xf0 && c <= 0xf4) { count = 3; value = c & 7; minimum = 0x10000; }
        else return 0;
        if (count > length - i) return 0;
        while (count--) {
            c = bytes[i++]; if ((c & 0xc0) != 0x80) return 0;
            value = (value << 6) | (c & 63);
        }
        if (value < minimum || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return 0;
    }
    return 1;
}
static int unsafe_key(uint32_t offset, uint32_t length) {
    return (length == 9 && !memcmp(input + offset, "__proto__", 9))
        || (length == 9 && !memcmp(input + offset, "prototype", 9))
        || (length == 11 && !memcmp(input + offset, "constructor", 11));
}
static int string_valid(uint32_t offset, uint32_t length, uint32_t limit, int key) {
    return available(offset, length, limit) && (!key || (length <= 128 && !unsafe_key(offset, length)))
        && utf8(input + offset, length);
}
static void write_blob(uint32_t offset, uint32_t length, uint32_t input_size, int text, int key) {
    if (!available(offset, length, input_size) || (text && !string_valid(offset, length, input_size, key))) { error = 1; return; }
    write_integer(length, 4);
    if (error || !available(position, length, wire_size)) { error = 1; return; }
    memcpy(output + position, input + offset, length); position += length;
}
static int repeated_key(uint32_t start, uint32_t end, const Node *candidate) {
    for (uint32_t i = start; i < end;) {
        const Node *prior = &nodes[i];
        if (prior->key_length == candidate->key_length
            && !memcmp(input + prior->key_offset, input + candidate->key_offset, candidate->key_length)) return 1;
        if (prior->end <= i || prior->end > end) return 1;
        i = prior->end;
    }
    return 0;
}
static uint32_t write_value(uint32_t index, uint32_t depth, uint32_t input_size) {
    if (error || index >= node_count || depth > DEPTH_LIMIT) { error = 1; return index; }
    Node *node = &nodes[index];
    uint32_t next = index + 1;
    write_integer(node->type, 1);
    if (node->type == 10 || node->type == 11) {
        int object = node->type == 11;
        if (node->length > (object ? OBJECT_LIMIT : ARRAY_LIMIT)) { error = 1; return next; }
        write_integer(node->length, 4);
        for (uint32_t i = 0; i < node->length && !error; ++i) {
            if (next >= node_count) { error = 1; break; }
            Node *child = &nodes[next];
            if (object) {
                if (!string_valid(child->key_offset, child->key_length, input_size, 1)
                    || repeated_key(index + 1, next, child)) { error = 1; break; }
                write_blob(child->key_offset, child->key_length, input_size, 1, 1);
            }
            next = write_value(next, depth + 1, input_size);
        }
    } else if (node->type == 8 || node->type == 9) {
        write_blob(node->data_offset, node->length, input_size, node->type == 8, 0);
    } else if (node->type != 0) {
        double n = node->number;
        if (!isfinite(n)) { error = 1; return next; }
        switch (node->type) {
            case 1: if (n != 0 && n != 1) error = 1; write_integer((uint32_t)n, 1); break;
            case 2: if (n < -128 || n > 127 || trunc(n) != n) error = 1; else write_integer((uint32_t)(int32_t)n, 1); break;
            case 3: if (n < -32768 || n > 32767 || trunc(n) != n) error = 1; else write_integer((uint32_t)(int32_t)n, 2); break;
            case 4: if (n < -2147483648.0 || n > 2147483647.0 || trunc(n) != n) error = 1; else write_integer((uint32_t)(int32_t)n, 4); break;
            /* Upstream v1 stores the INT64 tag's number as a Float64 too. */
            case 5: case 7: case 12: write_double(n); break;
            default: error = 1;
        }
    }
    if (node->end != next) error = 1;
    return next;
}

int iibin_encode(uint32_t input_size, uint32_t count, uint32_t limit) {
    error = 0; position = 0; node_count = count; wire_size = limit;
    if (input_size > BYTE_LIMIT || !count || count > NODE_LIMIT || limit > BYTE_LIMIT || !limit
        || header.type > 255 || header.id_present > 1 || header.metadata_present > 1
        || header.data_index != 0) return -1;
    write_integer(73, 1); write_integer(73, 1); write_integer(66, 1); write_integer(1, 1);
    write_integer(header.type, 1); write_integer(header.id_present, 1);
    if (header.id_present) write_blob(header.id_offset, header.id_length, input_size, 1, 0);
    write_double(header.timestamp);
    uint32_t next = write_value(0, 0, input_size);
    write_integer(header.metadata_present, 1);
    if (header.metadata_present) {
        if (header.metadata_index != next) return -1;
        next = write_value(next, 0, input_size);
    }
    return error || next != count ? -1 : (int)position;
}

static uint32_t read_blob(uint32_t *offset, int text, int key) {
    uint32_t length = read_integer(4); *offset = position;
    if (error || !available(position, length, wire_size)
        || (text && !string_valid(position, length, wire_size, key))) { error = 1; return 0; }
    position += length; return length;
}
static uint32_t read_value(uint32_t depth, uint32_t key_offset, uint32_t key_length) {
    if (error || depth > depth_limit || node_count >= node_limit) { error = 1; return 0; }
    uint32_t index = node_count++;
    Node *node = &nodes[index];
    memset(node, 0, sizeof(*node));
    node->key_offset = key_offset; node->key_length = key_length;
    node->type = read_integer(1);
    switch (node->type) {
        case 0: break;
        case 1: node->number = read_integer(1); if (node->number > 1) error = 1; break;
        case 2: node->number = (int8_t)read_integer(1); break;
        case 3: node->number = (int16_t)read_integer(2); break;
        case 4: node->number = (int32_t)read_integer(4); break;
        case 5: case 7: case 12: node->number = read_double(); break;
        case 8: case 9: node->length = read_blob(&node->data_offset, node->type == 8, 0); break;
        case 10: case 11: {
            int object = node->type == 11;
            node->length = read_integer(4);
            if (node->length > (object ? OBJECT_LIMIT : ARRAY_LIMIT)) { error = 1; break; }
            for (uint32_t i = 0; i < node->length && !error; ++i) {
                uint32_t offset = 0, length = 0;
                if (object) length = read_blob(&offset, 1, 1);
                uint32_t child = read_value(depth + 1, offset, length);
                if (!error && object && repeated_key(index + 1, child, &nodes[child])) error = 1;
            }
            break;
        }
        default: error = 1;
    }
    node->end = node_count;
    return index;
}

int iibin_decode(uint32_t length, uint32_t limit, uint32_t max_depth, uint32_t max_nodes) {
    error = 0; position = 0; node_count = 0; wire_size = length;
    depth_limit = max_depth; node_limit = max_nodes;
    if (length > BYTE_LIMIT || length > limit || limit > BYTE_LIMIT || length < 16
        || max_depth > DEPTH_LIMIT || !max_nodes || max_nodes > NODE_LIMIT) return -1;
    memset(&header, 0, sizeof(header));
    if (read_integer(1) != 73 || read_integer(1) != 73 || read_integer(1) != 66 || read_integer(1) != 1) return -1;
    header.type = read_integer(1); header.id_present = read_integer(1);
    if (header.id_present > 1) return -1;
    if (header.id_present) header.id_length = read_blob(&header.id_offset, 1, 0);
    header.timestamp = read_double();
    header.data_index = read_value(0, 0, 0);
    header.metadata_present = read_integer(1);
    if (header.metadata_present > 1) return -1;
    if (header.metadata_present) header.metadata_index = read_value(0, 0, 0);
    header.node_count = node_count;
    return error || position != length ? -1 : (int)node_count;
}

/* Byte comparisons for the last-neighbor serialization cache also run in C. */
int iibin_equal(uint32_t length) {
    if (length > BYTE_LIMIT / 2) return 0;
    return memcmp(input, input + length, length) == 0;
}
