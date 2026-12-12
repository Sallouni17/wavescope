#pragma once

/**
 * query.hpp — High-Speed Waveform Query Engine
 *
 * Complexity Summary (n = changes in signal, k = matches in range, W = pixel_width):
 *   - value_at(sig, t)                 : O(log n)         — std::upper_bound on SoA times
 *   - changes_in_range(sig, t0, t1)    : O(log n + k)     — binary search + contiguous scan
 *   - render_query(sig, t0, t1, W)     : O(W * log(n/W))  — pyramid-accelerated bucketing,
 *                                                           output bounded to <= ~2 * W items
 *   - render_batch(sigs, t0, t1, W)    : parallel O((S/T) * W * log(n/W)) via ThreadPool
 *   - next_edge(sig, t, edge_type)     : O(log n)         — binary search + local edge check
 *   - prev_edge(sig, t, edge_type)     : O(log n)         — binary search + local edge check
 *   - find_value(sig, pattern, t0)     : O(n) worst-case, O(log n + scan) from t0
 */

#include "wavescope/model.hpp"
#include "wavescope/thread_pool.hpp"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace wavescope {

enum class EdgeType : uint8_t {
    Any = 0,
    Rising = 1,
    Falling = 2,
};

struct SignalValue {
    bool valid = false;
    bool is_real = false;
    bool is_wide = false;
    bool has_x = false;
    bool has_z = false;
    uint64_t time = 0;
    uint64_t val_lo = 0;
    uint64_t xz_lo = 0;
    double real_val = 0.0;
    uint64_t wide_offset = 0;
    uint32_t wide_words = 0;
    size_t sample_index = 0;
};

struct RenderItem {
    enum class Kind : uint8_t {
        Exact = 0,
        Dense = 1,
    };

    Kind kind = Kind::Exact;
    uint64_t t0 = 0;
    uint64_t t1 = 0;
    uint32_t change_count = 1;
    bool has_x = false;
    bool has_z = false;
    bool is_real = false;
    uint64_t val_lo = 0;
    uint64_t xz_lo = 0;
    double min_val = 0.0;
    double max_val = 0.0;
    size_t sample_index = 0;
};

struct EdgeResult {
    bool found = false;
    uint64_t time = 0;
    size_t sample_index = 0;
};

// O(log n) point lookup via std::upper_bound on sorted timestamps.
SignalValue value_at(const WaveformDatabase& db, const Signal& sig, uint64_t t);

// O(log n + k) range scan returning sample indices with timestamps in [t0, t1].
std::vector<size_t> changes_in_range(const Signal& sig, uint64_t t0, uint64_t t1);

// O(pixel_width * log(n / pixel_width)) pyramid-accelerated render query.
// Returns at most ~2 * pixel_width items (plus optional leading held sample).
std::vector<RenderItem> render_query(const WaveformDatabase& db, Signal& sig,
                                     uint64_t t0, uint64_t t1, uint32_t pixel_width);

// Parallel batch render_query across multiple signals.
std::vector<std::vector<RenderItem>> render_batch(
    const WaveformDatabase& db,
    const std::vector<uint32_t>& signal_ids,
    uint64_t t0, uint64_t t1, uint32_t pixel_width,
    ThreadPool& pool);

// O(log n) edge search strictly after t (next_edge) or strictly before t (prev_edge).
EdgeResult next_edge(const WaveformDatabase& db, const Signal& sig, uint64_t t, EdgeType edge);
EdgeResult prev_edge(const WaveformDatabase& db, const Signal& sig, uint64_t t, EdgeType edge);

// Pattern search starting at time >= t_start. Supports binary ('0','1','x','z','?' wildcard)
// and hex prefix ("0x..."), or numeric matching for real signals.
std::optional<uint64_t> find_value(const WaveformDatabase& db, const Signal& sig,
                                   std::string_view pattern, uint64_t t_start);

// Human-readable formatting helper for CLI & unit tests.
std::string format_value(const WaveformDatabase& db, const Signal& sig, const SignalValue& val);

} // namespace wavescope
