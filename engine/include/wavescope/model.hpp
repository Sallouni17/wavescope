#pragma once

/**
 * model.hpp — WaveScope Signal Data Model & Structure-of-Arrays (SoA) Storage
 *
 * Algorithmic & Memory Layout Rationale:
 * 1. Structure-of-Arrays (SoA) per signal:
 *    Timestamps (`times`) are stored in a contiguous `std::vector<uint64_t>` separate
 *    from values. Binary searching `times` with `std::upper_bound` keeps only the
 *    8-byte timestamp array hot in CPU L1/L2 cache without polluting cache lines with
 *    value bits or x/z masks.
 *
 * 2. Compact 4-state encoding (0, 1, X, Z):
 *    Each logic bit is encoded across two bit-planes `(val_bit, xz_bit)`:
 *      (0, 0) -> '0'
 *      (1, 0) -> '1'
 *      (0, 1) -> 'x'
 *      (1, 1) -> 'z'
 *    - Signals with width <= 64 fit in two `uint64_t` vectors (`val_lo`, `xz_lo`).
 *    - Signals with width > 64 store a 64-bit offset into a shared database-level
 *      `wide_pool` (`2 * words_per_sample` consecutive uint64_t words: value plane
 *      followed by xz mask plane).
 *    - Real signals store IEEE-754 `double` in `real_values`.
 *
 * 3. Summary Pyramid (Mip-Map):
 *    Each signal owns a lazily constructed `SignalPyramid` whose level k aggregates
 *    blocks of 2^k consecutive transitions into `{first_time, last_time, change_count,
 *    has_x, has_z, min_val, max_val}`. Level 0 is not duplicated; level 1 aggregates
 *    2 samples, level 2 aggregates 4 samples, etc., giving O(log n) query pruning.
 */

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace wavescope {

enum class SignalType : uint8_t {
    Wire = 0,
    Reg = 1,
    Integer = 2,
    Real = 3,
    Parameter = 4,
};

enum class TimeUnit : uint8_t {
    S = 0,
    Ms = 1,
    Us = 2,
    Ns = 3,
    Ps = 4,
    Fs = 5,
};

struct Timescale {
    uint32_t magnitude = 1;
    TimeUnit unit = TimeUnit::Ns;

    std::string to_string() const {
        const char* u = "ns";
        switch (unit) {
            case TimeUnit::S: u = "s"; break;
            case TimeUnit::Ms: u = "ms"; break;
            case TimeUnit::Us: u = "us"; break;
            case TimeUnit::Ns: u = "ns"; break;
            case TimeUnit::Ps: u = "ps"; break;
            case TimeUnit::Fs: u = "fs"; break;
        }
        return std::to_string(magnitude) + u;
    }
};

struct ParseError {
    uint64_t line = 0;
    std::string reason;
};

struct GlobalTimeEntry {
    uint64_t time = 0;
    uint64_t file_offset = 0;
};

struct PyramidNode {
    uint64_t first_time = 0;
    uint64_t last_time = 0;
    uint32_t change_count = 0;
    bool has_x = false;
    bool has_z = false;
    double min_val = 0.0;
    double max_val = 0.0;
};

struct SignalPyramid {
    // levels[0] has block size 2 (2^1), levels[k] has block size 2^(k+1).
    // Empty if signal has <= 1 change or pyramid has not been built yet.
    std::vector<std::vector<PyramidNode>> levels;
    uint32_t base_shift = 1; // level 0 summarizes 2^1 = 2 changes
};

struct Signal {
    uint32_t id = 0;
    std::string name;
    std::string full_path;
    std::string id_code;
    uint32_t width = 1;
    int32_t msb = 0;
    int32_t lsb = 0;
    SignalType type = SignalType::Wire;
    Timescale timescale;

    // Structure-of-Arrays (SoA) time-series storage
    std::vector<uint64_t> times;

    // Width <= 64 logic signals (4-state bit-planes)
    std::vector<uint64_t> val_lo;
    std::vector<uint64_t> xz_lo;

    // Width > 64 logic signals: byte/word offset into WaveformDatabase::wide_pool.
    // Each sample stores `word_count()` value words followed by `word_count()` xz words.
    std::vector<uint64_t> wide_offsets;

    // Real signals
    std::vector<double> real_values;

    // Lazily built summary pyramid + thread-safe initialization state
    SignalPyramid pyramid;
    std::atomic<bool> pyramid_ready{false};
    std::mutex pyramid_mutex;

    uint32_t word_count() const noexcept {
        return (width + 63u) / 64u;
    }

    size_t size() const noexcept {
        return times.size();
    }

    Signal() = default;
    Signal(const Signal&) = delete;
    Signal& operator=(const Signal&) = delete;
    Signal(Signal&& other) noexcept
        : id(other.id),
          name(std::move(other.name)),
          full_path(std::move(other.full_path)),
          id_code(std::move(other.id_code)),
          width(other.width),
          msb(other.msb),
          lsb(other.lsb),
          type(other.type),
          timescale(other.timescale),
          times(std::move(other.times)),
          val_lo(std::move(other.val_lo)),
          xz_lo(std::move(other.xz_lo)),
          wide_offsets(std::move(other.wide_offsets)),
          real_values(std::move(other.real_values)),
          pyramid(std::move(other.pyramid)),
          pyramid_ready(other.pyramid_ready.load(std::memory_order_relaxed)) {}
};

struct Scope {
    std::string name;
    std::vector<std::unique_ptr<Scope>> children;
    std::vector<uint32_t> signal_ids;
};

struct WaveformDatabase {
    std::string date;
    std::string version;
    Timescale timescale;
    std::unique_ptr<Scope> root_scope = std::make_unique<Scope>();
    std::vector<std::unique_ptr<Signal>> signals;

    // Shared pool for wide signals (width > 64)
    std::vector<uint64_t> wide_pool;

    // Sorted unique timestamps with byte offsets in VCD file
    std::vector<GlobalTimeEntry> time_index;

    uint64_t min_time = 0;
    uint64_t max_time = 0;
    uint64_t total_changes = 0;
    uint64_t file_size_bytes = 0;
    double parse_time_ms = 0.0;

    std::vector<ParseError> errors;

    const Signal* find_signal_by_path(const std::string& path) const {
        for (const auto& s : signals) {
            if (s->full_path == path) {
                return s.get();
            }
        }
        return nullptr;
    }

    Signal* find_signal_by_path(const std::string& path) {
        for (auto& s : signals) {
            if (s->full_path == path) {
                return s.get();
            }
        }
        return nullptr;
    }

    size_t estimated_memory_bytes() const {
        size_t bytes = sizeof(*this);
        bytes += wide_pool.capacity() * sizeof(uint64_t);
        bytes += time_index.capacity() * sizeof(GlobalTimeEntry);
        for (const auto& s : signals) {
            bytes += sizeof(Signal);
            bytes += s->times.capacity() * sizeof(uint64_t);
            bytes += s->val_lo.capacity() * sizeof(uint64_t);
            bytes += s->xz_lo.capacity() * sizeof(uint64_t);
            bytes += s->wide_offsets.capacity() * sizeof(uint64_t);
            bytes += s->real_values.capacity() * sizeof(double);
            for (const auto& lvl : s->pyramid.levels) {
                bytes += lvl.capacity() * sizeof(PyramidNode);
            }
        }
        return bytes;
    }
};

} // namespace wavescope
