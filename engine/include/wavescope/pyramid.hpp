#pragma once

/**
 * pyramid.hpp — Multi-Resolution Summary Pyramid (Min-Max Mip-Map Tree)
 *
 * Algorithmic & Complexity Rationale:
 * When rendering millions of waveform transitions onto a canvas of ~1000-2000 pixels,
 * scanning every transition inside [t0, t1] is O(n) and collapses frame rates.
 *
 * Instead, each signal lazily builds a binary summary pyramid:
 *   - Level 0 summarizes pairs (2^1 = 2) of raw samples [2i, 2i+1].
 *   - Level k summarizes pairs of nodes from Level k-1 (covering 2^(k+1) raw samples).
 *
 * Each PyramidNode stores:
 *   { first_time, last_time, change_count, has_x, has_z, min_val, max_val }
 *
 * Benefits:
 * - Build complexity: O(n) time, ~n * sizeof(PyramidNode) memory (sum of geometric series).
 * - Query complexity: Any contiguous block of 2^(k+1) changes falling entirely within
 *   a single sub-pixel bucket can be summarized in O(1) without descending to leaves,
 *   reducing render_query complexity from O(n) to O(pixels * log(n / pixels)).
 * - Thread-safety: Built lazily on first render_query via double-checked atomic flag
 *   + per-signal mutex, or built eagerly in parallel across signals with ThreadPool.
 */

#include "wavescope/model.hpp"
#include "wavescope/thread_pool.hpp"

namespace wavescope {

// Ensures sig.pyramid is built (lazy, thread-safe, cached).
void ensure_pyramid(const WaveformDatabase& db, Signal& sig);

// Builds pyramids for all signals in parallel using the provided thread pool.
void build_all_pyramids(WaveformDatabase& db, ThreadPool& pool);

} // namespace wavescope
