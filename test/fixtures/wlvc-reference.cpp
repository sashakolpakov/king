#include "codec.h"
#include <algorithm>
#include <cstdint>
#include <iostream>
#include <vector>

static std::vector<uint8_t> pixels(int frame) {
    std::vector<uint8_t> rgba(32 * 32 * 4);
    for (int i = 0; i < 32 * 32; ++i) {
        const auto value = static_cast<uint8_t>(70 + (i % 32) / 8 + (i / 32) / 8 + frame);
        rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = value;
        rgba[i * 4 + 3] = 255;
    }
    return rgba;
}

int main() {
    wlvc::EncoderConfig cfg;
    cfg.width = cfg.height = 32;
    cfg.quality = 60;
    cfg.levels = 3;
    cfg.key_frame_interval = 120;
    wlvc::DecoderConfig dc;
    dc.width = dc.height = 32;
    dc.quality = 60;
    dc.levels = 3;
    wlvc::Encoder encoder(cfg), control(cfg);
    wlvc::Decoder decoder(dc);
    std::vector<uint8_t> encoded(encoder.max_encoded_bytes()), expected(encoded.size()), decoded(32 * 32 * 4);

    auto first = pixels(0);
    const bool firstRejected = encoder.encode(first.data(), 0, encoded.data(), 0) < 0;
    const int firstSize = encoder.encode(first.data(), 0, encoded.data(), static_cast<int>(encoded.size()));
    const int expectedFirst = control.encode(first.data(), 0, expected.data(), static_cast<int>(expected.size()));
    if (!firstRejected || firstSize <= 0 || firstSize != expectedFirst || !std::equal(encoded.begin(), encoded.begin() + firstSize, expected.begin())) return 1;

    auto skipped = pixels(1);
    if (encoder.encode(skipped.data(), 83333, encoded.data(), 0) >= 0) return 2;
    auto next = pixels(2);
    const int nextSize = encoder.encode(next.data(), 166666, encoded.data(), static_cast<int>(encoded.size()));
    const int expectedNext = control.encode(next.data(), 166666, expected.data(), static_cast<int>(expected.size()));
    if (nextSize <= 0 || nextSize != expectedNext || !std::equal(encoded.begin(), encoded.begin() + nextSize, expected.begin())) return 3;

    encoder.reset();
    double worstMse = 0;
    for (int frame = 0; frame < 80; ++frame) {
        const auto input = pixels(frame);
        const int size = encoder.encode(input.data(), frame * 83333.0, encoded.data(), static_cast<int>(encoded.size()));
        if (size <= 0 || decoder.decode(encoded.data(), size, decoded.data()) < 0) return 4;
        double squared = 0;
        for (int i = 0; i < 32 * 32 * 4; ++i) if (i % 4 != 3) {
            const double error = static_cast<double>(decoded[i]) - input[i];
            squared += error * error;
        }
        worstMse = std::max(worstMse, squared / (32 * 32 * 3));
    }
    std::cout << "{\"failedFramePreservesPrediction\":true,\"frames\":80,\"worstMse\":" << worstMse << "}\n";
    return worstMse < 1.1 ? 0 : 5;
}
