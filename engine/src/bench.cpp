#include "wavescope/bench.hpp"
#include "wavescope/parser.hpp"
#include "wavescope/pyramid.hpp"
#include "wavescope/query.hpp"
#include "wavescope/thread_pool.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <random>
#include <vector>

namespace wavescope {

namespace {

struct Percentiles {
    double p50_us = 0.0;
    double p95_us = 0.0;
    double p99_us = 0.0;
};

Percentiles compute_percentiles(std::vector<double>& samples_us) {
    if (samples_us.empty()) {
        return {};
    }
    std::sort(samples_us.begin(), samples_us.end());
    auto at_pct = [&](double pct) -> double {
        const size_t idx = static_cast<size_t>(pct * static_cast<double>(samples_us.size() - 1));
        return samples_us[idx];
    };
    return {at_pct(0.50), at_pct(0.95), at_pct(0.99)};
}

} // namespace

int run_benchmark(const std::string& vcd_path) {
    MappedFile mf;
    std::string err;
    if (!mf.open(vcd_path, err)) {
        std::fprintf(stderr, "Error: %s\n", err.c_str());
        return 1;
    }

    const double mb = static_cast<double>(mf.size()) / (1024.0 * 1024.0);
    std::printf("WaveScope Engine Benchmark\n");
    std::printf("File: %s (%.2f MB)\n\n", vcd_path.c_str(), mb);

    std::printf("%-10s %-12s %-12s %-10s %-14s %-12s\n",
                "Threads", "Time (ms)", "Throughput", "Speedup", "Memory (MB)", "Bytes/Change");
    std::printf("------------------------------------------------------------------------\n");

    const std::array<size_t, 4> thread_counts = {1, 2, 4, 8};
    double baseline_ms = 0.0;
    WaveformDatabase final_db;

    for (size_t t : thread_counts) {
        WaveformDatabase db;
        parse_vcd_buffer(mf.data(), mf.size(), db, t);
        if (t == 1) {
            baseline_ms = db.parse_time_ms;
        }
        const double throughput = (db.parse_time_ms > 0.0) ? (mb / (db.parse_time_ms / 1000.0)) : 0.0;
        const double speedup = (db.parse_time_ms > 0.0) ? (baseline_ms / db.parse_time_ms) : 1.0;
        const size_t mem = db.estimated_memory_bytes();
        const double mem_mb = static_cast<double>(mem) / (1024.0 * 1024.0);
        const double bytes_per_change = (db.total_changes > 0)
                                            ? static_cast<double>(mem) / static_cast<double>(db.total_changes)
                                            : 0.0;

        std::printf("%-10zu %-12.2f %-8.1f MB/s %-9.2fx %-14.2f %-12.2f\n",
                    t, db.parse_time_ms, throughput, speedup, mem_mb, bytes_per_change);

        if (t == 8) {
            final_db = std::move(db);
        }
    }

    if (final_db.signals.empty()) {
        std::printf("\nNo signals found; skipping query benchmarks.\n");
        return 0;
    }

    // Build pyramids before query latency measurement
    ThreadPool pool(4);
    const auto pyr_t0 = std::chrono::steady_clock::now();
    build_all_pyramids(final_db, pool);
    const auto pyr_t1 = std::chrono::steady_clock::now();
    const double pyr_ms = std::chrono::duration<double, std::milli>(pyr_t1 - pyr_t0).count();

    std::printf("\nDatabase: %zu signals, %llu changes, span [%llu .. %llu] %s\n",
                final_db.signals.size(),
                static_cast<unsigned long long>(final_db.total_changes),
                static_cast<unsigned long long>(final_db.min_time),
                static_cast<unsigned long long>(final_db.max_time),
                final_db.timescale.to_string().c_str());
    std::printf("Parallel pyramid build (4 threads): %.2f ms\n\n", pyr_ms);

    const uint64_t span = std::max<uint64_t>(1, final_db.max_time - final_db.min_time);
    std::mt19937_64 rng(42);

    constexpr size_t kIters = 1000;
    std::vector<double> lat_val(kIters);
    std::vector<double> lat_range(kIters);
    std::vector<double> lat_render(kIters);

    volatile uint64_t sink = 0;

    for (size_t i = 0; i < kIters; ++i) {
        const size_t sid = rng() % final_db.signals.size();
        Signal& sig = *final_db.signals[sid];
        const uint64_t t = final_db.min_time + (rng() % span);

        const auto a = std::chrono::steady_clock::now();
        SignalValue sv = value_at(final_db, sig, t);
        const auto b = std::chrono::steady_clock::now();
        sink += sv.val_lo;
        lat_val[i] = std::chrono::duration<double, std::micro>(b - a).count();
    }

    for (size_t i = 0; i < kIters; ++i) {
        const size_t sid = rng() % final_db.signals.size();
        Signal& sig = *final_db.signals[sid];
        const uint64_t w = std::max<uint64_t>(1, span / 20);
        const uint64_t t0 = final_db.min_time + (rng() % span);
        const uint64_t t1 = t0 + w;

        const auto a = std::chrono::steady_clock::now();
        auto res = changes_in_range(sig, t0, t1);
        const auto b = std::chrono::steady_clock::now();
        sink += res.size();
        lat_range[i] = std::chrono::duration<double, std::micro>(b - a).count();
    }

    for (size_t i = 0; i < kIters; ++i) {
        const size_t sid = rng() % final_db.signals.size();
        Signal& sig = *final_db.signals[sid];
        const uint64_t w = std::max<uint64_t>(10, span / (1 + (rng() % 16)));
        const uint64_t t0 = final_db.min_time + (rng() % span);
        const uint64_t t1 = t0 + w;

        const auto a = std::chrono::steady_clock::now();
        auto res = render_query(final_db, sig, t0, t1, 1200);
        const auto b = std::chrono::steady_clock::now();
        sink += res.size();
        lat_render[i] = std::chrono::duration<double, std::micro>(b - a).count();
    }
    (void)sink;

    const Percentiles p_val = compute_percentiles(lat_val);
    const Percentiles p_range = compute_percentiles(lat_range);
    const Percentiles p_render = compute_percentiles(lat_render);

    std::printf("%-20s %-12s %-12s %-12s\n", "Query", "p50 (us)", "p95 (us)", "p99 (us)");
    std::printf("------------------------------------------------------------\n");
    std::printf("%-20s %-12.2f %-12.2f %-12.2f\n", "value_at", p_val.p50_us, p_val.p95_us, p_val.p99_us);
    std::printf("%-20s %-12.2f %-12.2f %-12.2f\n", "changes_in_range", p_range.p50_us, p_range.p95_us, p_range.p99_us);
    std::printf("%-20s %-12.2f %-12.2f %-12.2f\n", "render_query(1200)", p_render.p50_us, p_render.p95_us, p_render.p99_us);

    return 0;
}

} // namespace wavescope
