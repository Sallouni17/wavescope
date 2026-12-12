#pragma once

/**
 * bench.hpp — WaveScope Engine Benchmark Harness
 *
 * Measures:
 *   - Parse throughput (1, 2, 4, 8 threads) in ms and MB/s, plus speedup vs 1 thread
 *   - Memory footprint and bytes per deduplicated change
 *   - Query latency percentiles (p50 / p95 / p99 in microseconds) for:
 *       * value_at
 *       * changes_in_range
 *       * render_query (with pyramid caching)
 */

#include <string>

namespace wavescope {

// Runs full parse + query benchmark on a VCD file and prints formatted tables to stdout.
int run_benchmark(const std::string& vcd_path);

} // namespace wavescope
