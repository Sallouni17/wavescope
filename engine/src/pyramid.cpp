#include "wavescope/pyramid.hpp"

#include <algorithm>
#include <limits>

namespace wavescope {

namespace {

inline void extract_sample_summary(
    const WaveformDatabase& db,
    const Signal& sig,
    size_t idx,
    bool& has_x,
    bool& has_z,
    double& val_out) {

    if (sig.type == SignalType::Real) {
        has_x = false;
        has_z = false;
        val_out = sig.real_values[idx];
        return;
    }

    if (sig.width <= 64) {
        const uint64_t v = sig.val_lo[idx];
        const uint64_t xz = sig.xz_lo[idx];
        has_x = (xz & ~v) != 0ULL;
        has_z = (xz & v) != 0ULL;
        val_out = static_cast<double>(v);
        return;
    }

    const uint32_t words = sig.word_count();
    const uint64_t off = sig.wide_offsets[idx];
    const uint64_t* vp = db.wide_pool.data() + off;
    const uint64_t* xzp = vp + words;
    has_x = false;
    has_z = false;
    for (uint32_t w = 0; w < words; ++w) {
        if ((xzp[w] & ~vp[w]) != 0ULL) has_x = true;
        if ((xzp[w] & vp[w]) != 0ULL) has_z = true;
    }
    // Use low 64 bits for min/max envelope on wide signals
    val_out = static_cast<double>(vp[0]);
}

void build_pyramid_impl(const WaveformDatabase& db, Signal& sig) {
    const size_t n = sig.times.size();
    sig.pyramid.levels.clear();
    if (n < 2) {
        return;
    }

    // Level 0: groups of 2 raw samples
    std::vector<PyramidNode> lvl0;
    lvl0.reserve((n + 1) / 2);
    for (size_t i = 0; i < n; i += 2) {
        PyramidNode node{};
        bool hx0 = false, hz0 = false;
        double v0 = 0.0;
        extract_sample_summary(db, sig, i, hx0, hz0, v0);

        node.first_time = sig.times[i];
        node.last_time = sig.times[i];
        node.change_count = 1;
        node.has_x = hx0;
        node.has_z = hz0;
        node.min_val = v0;
        node.max_val = v0;

        if (i + 1 < n) {
            bool hx1 = false, hz1 = false;
            double v1 = 0.0;
            extract_sample_summary(db, sig, i + 1, hx1, hz1, v1);
            node.last_time = sig.times[i + 1];
            node.change_count = 2;
            node.has_x = node.has_x || hx1;
            node.has_z = node.has_z || hz1;
            node.min_val = std::min(node.min_val, v1);
            node.max_val = std::max(node.max_val, v1);
        }
        lvl0.push_back(node);
    }
    sig.pyramid.levels.push_back(std::move(lvl0));

    // Higher levels: pairs of previous level nodes
    while (sig.pyramid.levels.back().size() > 1) {
        const auto& prev = sig.pyramid.levels.back();
        std::vector<PyramidNode> next;
        next.reserve((prev.size() + 1) / 2);
        for (size_t i = 0; i < prev.size(); i += 2) {
            PyramidNode node = prev[i];
            if (i + 1 < prev.size()) {
                const PyramidNode& r = prev[i + 1];
                node.last_time = r.last_time;
                node.change_count += r.change_count;
                node.has_x = node.has_x || r.has_x;
                node.has_z = node.has_z || r.has_z;
                node.min_val = std::min(node.min_val, r.min_val);
                node.max_val = std::max(node.max_val, r.max_val);
            }
            next.push_back(node);
        }
        sig.pyramid.levels.push_back(std::move(next));
    }
}

} // namespace

void ensure_pyramid(const WaveformDatabase& db, Signal& sig) {
    if (sig.pyramid_ready.load(std::memory_order_acquire)) {
        return;
    }
    std::lock_guard<std::mutex> lock(sig.pyramid_mutex);
    if (sig.pyramid_ready.load(std::memory_order_relaxed)) {
        return;
    }
    build_pyramid_impl(db, sig);
    sig.pyramid_ready.store(true, std::memory_order_release);
}

void build_all_pyramids(WaveformDatabase& db, ThreadPool& pool) {
    const size_t n = db.signals.size();
    pool.parallel_for(0, n, [&](size_t b, size_t e) {
        for (size_t i = b; i < e; ++i) {
            ensure_pyramid(db, *db.signals[i]);
        }
    });
}

} // namespace wavescope
