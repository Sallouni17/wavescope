#pragma once

/**
 * generator.hpp — Synthetic Realistic VCD Generator
 *
 * Generates realistic hardware simulation traces containing:
 *   - Multi-domain clocks (clk, clk_fast) and synchronous reset
 *   - CPU pipeline signals (pc, instr, alu_out, reg_wdata, state FSM)
 *   - Wide bus signals (128-bit cache line bus exercising wide_pool storage)
 *   - Control strobes with occasional X/Z contention hazards
 *   - Analog real signals (vdd_rail, core_temp)
 */

#include <cstdint>
#include <string>

namespace wavescope {

struct GeneratorOptions {
    uint32_t num_signals = 24;
    uint64_t target_changes = 100000;
    std::string out_path;
};

// Generates a synthetic VCD file at opts.out_path. Returns true on success.
bool generate_synthetic_vcd_file(const GeneratorOptions& opts, std::string* error_out = nullptr);

// Generates a synthetic VCD into an in-memory string (used by tests & benchmarks).
std::string generate_synthetic_vcd_string(uint32_t num_signals, uint64_t target_changes);

} // namespace wavescope
