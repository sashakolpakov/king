/* King Wavelet Audio prototype, format KWA1. No external codec implementation.
 * CDF 5/3 lifting is a standard transform; this framing and entropy stream are new.
 * Fixed-size, frame-independent workspaces; no allocator or native process state.
 */
#include <stdint.h>
#include <stddef.h>
#include <math.h>
#include <string.h>

#define N 960
#define HEADER 32
#define CAPACITY 4096
#define MAX_Q 131071
#define RAW_BITS 20
#define ESCAPE 7

static float input[N], work[N], scratch[N], decoded[N];
static int32_t quantized[N];
static uint8_t packet[CAPACITY];
static const int starts[6] = {0, 30, 60, 120, 240, 480};
static const int counts[6] = {30, 30, 60, 120, 240, 480};
/* Inverse sqrt(mean squared synthesis-basis norm) for each band, including
 * the symmetric boundary at exactly 960 samples. Derived, not fitted to audio.
 * Mean norms: 21.698958333333334, 6.192643229166666, 3.0839192708333334,
 * 1.5951171875, .9235026041666666, .7186848958333333.
 */
static const float noise_weights[6] = {
    .21467454795129362f, .40184814688811665f, .5694406935369536f,
    .7917784963086888f, 1.0405930902883551f, 1.179589073867202f
};

uintptr_t kwa_input_pointer(void) { return (uintptr_t)input; }
uintptr_t kwa_packet_pointer(void) { return (uintptr_t)packet; }
uintptr_t kwa_decoded_pointer(void) { return (uintptr_t)decoded; }

static void put16(uint8_t *p, uint16_t x) { p[0] = x; p[1] = x >> 8; }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | ((uint16_t)p[1] << 8)); }
static void put32(uint8_t *p, uint32_t x) { for (int i = 0; i < 4; ++i) p[i] = x >> (8 * i); }
static uint32_t get32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }

/* CRC is accidental-corruption detection, never authentication. Sessions still
 * require the existing authenticated encryption before codec input. */
static uint32_t frame_crc(int length) {
    uint32_t crc = 0xffffffffu;
    for (int i = 0; i < length; ++i) {
        if (i >= 20 && i < 24) continue;
        crc ^= packet[i];
        for (int j = 0; j < 8; ++j) crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1u)));
    }
    return ~crc;
}

static void forward(int n) {
    const int h = n / 2;
    for (int i = 0; i < h; ++i) {
        scratch[i] = work[2 * i];
        scratch[h + i] = work[2 * i + 1] - .5f * (work[2 * i] + work[2 * (i + 1 < h ? i + 1 : i)]);
    }
    for (int i = 0; i < h; ++i) scratch[i] += .25f * (scratch[h + (i ? i - 1 : 0)] + scratch[h + i]);
    memcpy(work, scratch, (size_t)n * sizeof(float));
}

static void inverse(int n) {
    const int h = n / 2;
    for (int i = 0; i < h; ++i) scratch[2 * i] = work[i] - .25f * (work[h + (i ? i - 1 : 0)] + work[h + i]);
    for (int i = 0; i < h; ++i) scratch[2 * i + 1] = work[h + i] + .5f * (scratch[2 * i] + scratch[2 * (i + 1 < h ? i + 1 : i)]);
    memcpy(work, scratch, (size_t)n * sizeof(float));
}

static uint32_t zigzag(int32_t value) { return value < 0 ? (uint32_t)(-value * 2 - 1) : (uint32_t)value * 2; }
static int32_t unzigzag(uint32_t value) { return (value & 1) ? -(int32_t)(value / 2) - 1 : (int32_t)(value / 2); }
static unsigned rice_bits(uint32_t value, unsigned k) { return (value >> k) < ESCAPE ? (value >> k) + 1 + k : ESCAPE + 1 + RAW_BITS; }

typedef struct { unsigned position, limit; int error; } Bits;
static void write_bit(Bits *bits, unsigned value) {
    if (bits->position >= bits->limit) { bits->error = 1; return; }
    if (value) packet[HEADER + bits->position / 8] |= (uint8_t)(1u << (7 - bits->position % 8));
    bits->position++;
}
static unsigned read_bit(Bits *bits) {
    if (bits->position >= bits->limit) { bits->error = 1; return 0; }
    unsigned value = (packet[HEADER + bits->position / 8] >> (7 - bits->position % 8)) & 1;
    bits->position++;
    return value;
}
static void write_unsigned(Bits *bits, uint32_t value, unsigned count) {
    for (unsigned i = count; i; --i) write_bit(bits, (value >> (i - 1)) & 1);
}
static uint32_t read_unsigned(Bits *bits, unsigned count) {
    uint32_t value = 0;
    for (unsigned i = 0; i < count; ++i) value = (value << 1) | read_bit(bits);
    return value;
}
static void write_rice(Bits *bits, uint32_t value, unsigned k) {
    uint32_t q = value >> k;
    unsigned unary = q < ESCAPE ? q : ESCAPE;
    for (unsigned i = 0; i < unary; ++i) write_bit(bits, 0);
    write_bit(bits, 1);
    write_unsigned(bits, value, q < ESCAPE ? k : RAW_BITS);
}
static uint32_t read_rice(Bits *bits, unsigned k) {
    unsigned q = 0;
    while (!read_bit(bits)) {
        if (bits->error || ++q > ESCAPE) { bits->error = 1; return 0; }
    }
    uint32_t value = read_unsigned(bits, q == ESCAPE ? RAW_BITS : k);
    if (q == ESCAPE) {
        if ((value >> k) < ESCAPE) bits->error = 1;
        return value;
    }
    return (q << k) | value;
}

/* Prediction changes entropy coding only: reconstructed quantized coefficients
 * are identical in both modes. First coefficient always predicts zero. */
static int32_t residual(int index, int start, int predictor) {
    return quantized[index] - (predictor && index > start ? quantized[index - 1] : 0);
}
static unsigned cost(int start, int count, int predictor, unsigned k) {
    unsigned bits = 0;
    for (int i = start; i < start + count;) {
        int32_t value = residual(i, start, predictor);
        if (value) { bits += rice_bits(zigzag(value), k); ++i; }
        else {
            int run = 1;
            while (i + run < start + count && residual(i + run, start, predictor) == 0) ++run;
            bits += rice_bits(0, k) + rice_bits((uint32_t)run - 1, 2);
            i += run;
        }
    }
    return bits;
}

int kwa_encode(int precision_bits) {
    if (precision_bits < 4 || precision_bits > 14) return -1;
    float peak = 0;
    for (int i = 0; i < N; ++i) {
        if (!isfinite(input[i]) || input[i] < -1 || input[i] > 1) return -2;
        float absolute = fabsf(input[i]);
        if (absolute > peak) peak = absolute;
        work[i] = input[i];
    }
    for (int n = N; n >= 60; n /= 2) forward(n);
    memset(packet, 0, CAPACITY);
    memcpy(packet, "KWA1", 4);
    packet[4] = 1; packet[5] = (uint8_t)precision_bits; packet[6] = 1; packet[7] = 1;
    put16(packet + 8, 48000); put16(packet + 10, N); packet[14] = 5;
    uint32_t peak_bits; memcpy(&peak_bits, &peak, sizeof(float)); put32(packet + 16, peak_bits);
    Bits bits = {0, (CAPACITY - HEADER) * 8, 0};
    for (int band = 0; band < 6; ++band) {
        int start = starts[band], count = counts[band], nonzero = 0;
        float step = (peak / (float)(1u << precision_bits)) * noise_weights[band];
        for (int i = start; i < start + count; ++i) {
            float scaled = step > 0 ? work[i] / step : 0;
            if (!isfinite(scaled) || scaled < -MAX_Q || scaled > MAX_Q) return -3;
            quantized[i] = (int32_t)(scaled + (scaled < 0 ? -.5f : .5f));
            nonzero |= quantized[i] != 0;
        }
        if (!nonzero) { packet[24 + band] = 0x80; continue; }
        unsigned best = 0xffffffffu, best_k = 0; int best_predictor = 0;
        for (int predictor = 0; predictor <= 1; ++predictor) for (unsigned k = 0; k <= 16; ++k) {
            unsigned size = cost(start, count, predictor, k);
            if (size < best) { best = size; best_k = k; best_predictor = predictor; }
        }
        packet[24 + band] = (uint8_t)(best_k | (best_predictor << 5));
        for (int i = start; i < start + count;) {
            int32_t value = residual(i, start, best_predictor);
            if (value) { write_rice(&bits, zigzag(value), best_k); ++i; }
            else {
                int run = 1;
                while (i + run < start + count && residual(i + run, start, best_predictor) == 0) ++run;
                write_rice(&bits, 0, best_k); write_rice(&bits, (uint32_t)run - 1, 2); i += run;
            }
        }
    }
    if (bits.error) return -4;
    int bytes = HEADER + (int)((bits.position + 7) / 8);
    put16(packet + 12, (uint16_t)(bytes - HEADER));
    put32(packet + 20, frame_crc(bytes));
    return bytes;
}

int kwa_decode(int length) {
    if (length < HEADER || length > CAPACITY) return -1;
    if (memcmp(packet, "KWA1", 4) || packet[4] != 1 || packet[5] < 4 || packet[5] > 14 ||
        packet[6] != 1 || packet[7] != 1 || get16(packet + 8) != 48000 || get16(packet + 10) != N ||
        get16(packet + 12) != length - HEADER || packet[14] != 5 || packet[15] || packet[30] || packet[31]) return -2;
    if (frame_crc(length) != get32(packet + 20)) return -3;
    uint32_t peak_bits = get32(packet + 16); float peak; memcpy(&peak, &peak_bits, sizeof(float));
    if (!isfinite(peak) || peak < 0 || peak > 1 || (peak == 0 && peak_bits != 0)) return -4;
    Bits bits = {0, (unsigned)(length - HEADER) * 8, 0};
    for (int band = 0; band < 6; ++band) {
        unsigned descriptor = packet[24 + band], k = descriptor & 31;
        int predictor = (descriptor >> 5) & 1, start = starts[band], count = counts[band];
        if (descriptor & 0x80) {
            if (descriptor != 0x80) return -5;
            for (int i = start; i < start + count; ++i) quantized[i] = 0;
        } else {
            if ((descriptor & 0x40) || k > 16 || peak == 0) return -5;
            int previous_zero_run = 0;
            for (int i = start; i < start + count;) {
                uint32_t value = read_rice(&bits, k);
                if (bits.error) return -6;
                if (value) {
                    int32_t q = unzigzag(value) + (predictor && i > start ? quantized[i - 1] : 0);
                    if (q < -MAX_Q || q > MAX_Q) return -7;
                    quantized[i++] = q;
                    previous_zero_run = 0;
                } else {
                    if (previous_zero_run) return -8;
                    uint32_t run = read_rice(&bits, 2) + 1;
                    if (bits.error || run > (uint32_t)(start + count - i)) return -8;
                    for (uint32_t j = 0; j < run; ++j, ++i) quantized[i] = predictor && i > start ? quantized[i - 1] : 0;
                    previous_zero_run = 1;
                }
            }
            int nonzero = 0;
            for (int i = start; i < start + count; ++i) nonzero |= quantized[i] != 0;
            if (!nonzero) return -9; /* The canonical zero band has no payload. */
        }
        float step = (peak / (float)(1u << packet[5])) * noise_weights[band];
        for (int i = start; i < start + count; ++i) work[i] = (float)quantized[i] * step;
    }
    if ((bits.position + 7) / 8 != (unsigned)(length - HEADER)) return -10;
    while (bits.position < bits.limit) if (read_bit(&bits)) return -10;
    for (int n = 60; n <= N; n *= 2) inverse(n);
    /* Reject excessive synthesis magnitude before committing output. Lossy
     * reconstruction can slightly overshoot normalized input; only this final
     * PCM conversion saturates to [-1, 1], without an envelope or signal gate. */
    for (int i = 0; i < N; ++i) if (!isfinite(work[i]) || work[i] < -2 || work[i] > 2) return -11;
    for (int i = 0; i < N; ++i) decoded[i] = work[i] < -1 ? -1 : work[i] > 1 ? 1 : work[i];
    return N;
}
