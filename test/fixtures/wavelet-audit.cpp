#include "dwt.h"
#include "quantize.h"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <vector>

// Independent audit harness. Compile the preserved upstream sources directly;
// do not copy their transform into the test or change the production module.
static uint32_t random_state = 0x12345678;
static float random_sample() {
    random_state = random_state * 1664525u + 1013904223u;
    return (static_cast<int32_t>(random_state >> 8) - 8388608) / 32768.0f;
}

static void transform_case(const char* name, int w, int h, int levels, bool integral) {
    std::vector<float> input(w * h), work, scratch(std::max(w, h));
    for (size_t i = 0; i < input.size(); ++i)
        input[i] = integral ? static_cast<float>(static_cast<int>((i * 73 + i / w * 29) % 511) - 255) : random_sample();
    work = input;
    wlvc::dwt_forward(work.data(), w, h, levels, scratch.data());
    wlvc::dwt_inverse(work.data(), w, h, levels, scratch.data());
    double maximum = 0, squared = 0;
    for (size_t i = 0; i < input.size(); ++i) {
        const double error = static_cast<double>(work[i]) - input[i];
        maximum = std::max(maximum, std::abs(error)); squared += error * error;
    }
    std::cout << "{\"name\":\"" << name << "\",\"width\":" << w << ",\"height\":" << h
              << ",\"levels\":" << levels << ",\"maxError\":" << maximum
              << ",\"rmse\":" << std::sqrt(squared / input.size()) << "}";
}

int main() {
    std::cout << std::setprecision(12) << "{\"native2d\":[";
    transform_case("fixed-luma-integral", 320, 192, 3, true); std::cout << ',';
    transform_case("fixed-luma-float", 320, 192, 3, false); std::cout << ',';
    transform_case("fixed-chroma-float", 160, 96, 3, false); std::cout << ',';
    transform_case("four-level-float", 96, 64, 4, false); std::cout << ',';
    transform_case("unaligned-negative-control", 34, 34, 3, false);
    std::cout << "],\"native1d\":[";
    for (int n : {5, 640, 1920}) {
        const int stride = n == 5 ? 3 : 1;
        std::vector<float> values(n * stride, -12345), original, tmp(n);
        for (int i = 0; i < n; ++i) values[i * stride] = random_sample();
        original = values;
        wlvc::haar1d_fwd(values.data(), n, stride, tmp.data());
        double input_energy = 0, weighted_energy = 0;
        for (int i = 0; i < n; ++i) input_energy += static_cast<double>(original[i * stride]) * original[i * stride];
        for (int i = 0; i < n / 2; ++i) {
            const double s = values[i * stride], d = values[(n / 2 + i) * stride];
            weighted_energy += 2 * s * s + 0.5 * d * d;
        }
        if (n & 1) weighted_energy += static_cast<double>(values[(n - 1) * stride]) * values[(n - 1) * stride];
        wlvc::haar1d_inv(values.data(), n, stride, tmp.data());
        double maximum = 0; bool untouched = true;
        for (size_t i = 0; i < values.size(); ++i) {
            if (i % stride) untouched &= values[i] == -12345;
            else maximum = std::max(maximum, std::abs(static_cast<double>(values[i]) - original[i]));
        }
        if (n != 5) std::cout << ',';
        std::cout << "{\"samples\":" << n << ",\"stride\":" << stride << ",\"maxError\":" << maximum
                  << ",\"weightedEnergyRelativeError\":" << std::abs(input_energy - weighted_energy) / input_energy
                  << ",\"paddingUntouched\":" << (untouched ? "true" : "false") << '}';
    }
    std::cout << "],\"quality60\":{\"baseStep\":" << wlvc::base_step(60) << ",\"detailSteps\":[";
    for (int lv = 0; lv < 3; ++lv) { if (lv) std::cout << ','; std::cout << wlvc::detail_step(lv, 3, 60); }
    std::cout << "],\"quality100Step\":" << wlvc::base_step(100) << "}}\n";
}
