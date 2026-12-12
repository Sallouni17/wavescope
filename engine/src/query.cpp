#include "wavescope/query.hpp"
#include "wavescope/pyramid.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <limits>

namespace wavescope {

namespace {

inline SignalValue make_value(const WaveformDatabase& db, const Signal& sig, size_t idx) {
    SignalValue v{};
    v.valid = true;
    v.sample_index = idx;
    v.time = sig.times[idx];
    if (sig.type == SignalType::Real) {
        v.is_real = true;
        v.real_val = sig.real_values[idx];
        return v;
    }
    if (sig.width <= 64) {
        v.val_lo = sig.val_lo[idx];
        v.xz_lo = sig.xz_lo[idx];
        v.has_x = (v.xz_lo & ~v.val_lo) != 0ULL;
        v.has_z = (v.xz_lo & v.val_lo) != 0ULL;
        v.real_val = static_cast<double>(v.val_lo);
        return v;
    }
    v.is_wide = true;
    v.wide_offset = sig.wide_offsets[idx];
    v.wide_words = sig.word_count();
    const uint64_t* vp = db.wide_pool.data() + v.wide_offset;
    const uint64_t* xzp = vp + v.wide_words;
    v.val_lo = vp[0];
    v.xz_lo = xzp[0];
    for (uint32_t w = 0; w < v.wide_words; ++w) {
        if ((xzp[w] & ~vp[w]) != 0ULL) v.has_x = true;
        if ((xzp[w] & vp[w]) != 0ULL) v.has_z = true;
    }
    return v;
}

inline RenderItem make_exact_item(const WaveformDatabase& db, const Signal& sig,
                                  size_t idx, uint64_t t_end) {
    RenderItem it{};
    it.kind = RenderItem::Kind::Exact;
    it.t0 = sig.times[idx];
    it.t1 = t_end;
    it.change_count = 1;
    it.sample_index = idx;
    if (sig.type == SignalType::Real) {
        it.is_real = true;
        it.min_val = sig.real_values[idx];
        it.max_val = sig.real_values[idx];
    } else if (sig.width <= 64) {
        it.val_lo = sig.val_lo[idx];
        it.xz_lo = sig.xz_lo[idx];
        it.has_x = (it.xz_lo & ~it.val_lo) != 0ULL;
        it.has_z = (it.xz_lo & it.val_lo) != 0ULL;
        it.min_val = static_cast<double>(it.val_lo);
        it.max_val = it.min_val;
    } else {
        const uint32_t words = sig.word_count();
        const uint64_t* vp = db.wide_pool.data() + sig.wide_offsets[idx];
        const uint64_t* xzp = vp + words;
        it.val_lo = vp[0];
        it.xz_lo = xzp[0];
        for (uint32_t w = 0; w < words; ++w) {
            if ((xzp[w] & ~vp[w]) != 0ULL) it.has_x = true;
            if ((xzp[w] & vp[w]) != 0ULL) it.has_z = true;
        }
        it.min_val = static_cast<double>(vp[0]);
        it.max_val = it.min_val;
    }
    return it;
}

// Aggregate summary stats for raw index range [lo, hi) using pyramid nodes.
void aggregate_range_with_pyramid(
    const WaveformDatabase& db,
    const Signal& sig,
    size_t lo,
    size_t hi,
    uint32_t& count_out,
    bool& has_x_out,
    bool& has_z_out,
    double& min_out,
    double& max_out) {

    count_out = 0;
    has_x_out = false;
    has_z_out = false;
    min_out = std::numeric_limits<double>::infinity();
    max_out = -std::numeric_limits<double>::infinity();

    size_t cur = lo;
    const auto& levels = sig.pyramid.levels;
    while (cur < hi) {
        bool jumped = false;
        // Try highest pyramid level aligned to `cur` that fits inside [cur, hi)
        if (!levels.empty()) {
            for (int lvl = static_cast<int>(levels.size()) - 1; lvl >= 0; --lvl) {
                const size_t span = size_t{1} << (static_cast<uint32_t>(lvl) + sig.pyramid.base_shift);
                if ((cur & (span - 1)) == 0 && cur + span <= hi) {
                    const size_t node_idx = cur >> (static_cast<uint32_t>(lvl) + sig.pyramid.base_shift);
                    const PyramidNode& node = levels[static_cast<size_t>(lvl)][node_idx];
                    count_out += node.change_count;
                    has_x_out = has_x_out || node.has_x;
                    has_z_out = has_z_out || node.has_z;
                    min_out = std::min(min_out, node.min_val);
                    max_out = std::max(max_out, node.max_val);
                    cur += span;
                    jumped = true;
                    break;
                }
            }
        }
        if (!jumped) {
            RenderItem tmp = make_exact_item(db, sig, cur, sig.times[cur]);
            count_out += 1;
            has_x_out = has_x_out || tmp.has_x;
            has_z_out = has_z_out || tmp.has_z;
            min_out = std::min(min_out, tmp.min_val);
            max_out = std::max(max_out, tmp.max_val);
            ++cur;
        }
    }
    if (!std::isfinite(min_out)) min_out = 0.0;
    if (!std::isfinite(max_out)) max_out = 0.0;
}

inline char get_logic_bit_char(const WaveformDatabase& db, const Signal& sig,
                               size_t idx, uint32_t bit) {
    uint64_t vb = 0, xzb = 0;
    if (sig.width <= 64) {
        vb = (sig.val_lo[idx] >> bit) & 1ULL;
        xzb = (sig.xz_lo[idx] >> bit) & 1ULL;
    } else {
        const uint32_t words = sig.word_count();
        const uint64_t* vp = db.wide_pool.data() + sig.wide_offsets[idx];
        const uint64_t* xzp = vp + words;
        const uint32_t w = bit >> 6;
        const uint32_t b = bit & 63u;
        vb = (vp[w] >> b) & 1ULL;
        xzb = (xzp[w] >> b) & 1ULL;
    }
    if (xzb == 0) return vb ? '1' : '0';
    return vb ? 'z' : 'x';
}

inline bool is_matching_edge(const WaveformDatabase& db, const Signal& sig,
                             size_t prev_idx, size_t cur_idx, EdgeType edge) {
    if (edge == EdgeType::Any) {
        return true;
    }
    if (sig.type == SignalType::Real) {
        const double p = sig.real_values[prev_idx];
        const double c = sig.real_values[cur_idx];
        return edge == EdgeType::Rising ? (c > p) : (c < p);
    }
    if (sig.width == 1) {
        const char p = get_logic_bit_char(db, sig, prev_idx, 0);
        const char c = get_logic_bit_char(db, sig, cur_idx, 0);
        if (edge == EdgeType::Rising) {
            return c == '1' && p != '1';
        }
        return c == '0' && p != '0';
    }
    // For multi-bit buses, compare low 64-bit value (or LSB) for monotonic rising/falling
    const uint64_t pv = (sig.width <= 64) ? sig.val_lo[prev_idx] : db.wide_pool[sig.wide_offsets[prev_idx]];
    const uint64_t cv = (sig.width <= 64) ? sig.val_lo[cur_idx] : db.wide_pool[sig.wide_offsets[cur_idx]];
    return edge == EdgeType::Rising ? (cv > pv) : (cv < pv);
}

inline bool matches_bit_pattern(const WaveformDatabase& db, const Signal& sig,
                                size_t idx, std::string_view pat) {
    if (pat.empty()) return false;
    const size_t pn = pat.size();
    for (uint32_t bit = 0; bit < sig.width; ++bit) {
        char expected = '0';
        if (bit < pn) {
            expected = pat[pn - 1 - bit];
        } else {
            char msb = pat[0];
            expected = (msb == 'x' || msb == 'X' || msb == 'z' || msb == 'Z' || msb == '?') ? msb : '0';
        }
        if (expected == '?' || expected == '*') continue;
        if (expected >= 'A' && expected <= 'Z') {
            expected = static_cast<char>(expected + ('a' - 'A'));
        }
        const char actual = get_logic_bit_char(db, sig, idx, bit);
        if (actual != expected) return false;
    }
    return true;
}

std::string hex_to_bin(std::string_view hex) {
    std::string bin;
    bin.reserve(hex.size() * 4);
    for (char c : hex) {
        if (c == '_') continue;
        if (c == 'x' || c == 'X') { bin += "xxxx"; continue; }
        if (c == 'z' || c == 'Z') { bin += "zzzz"; continue; }
        if (c == '?' ) { bin += "????"; continue; }
        int nibble = -1;
        if (c >= '0' && c <= '9') nibble = c - '0';
        else if (c >= 'a' && c <= 'f') nibble = 10 + (c - 'a');
        else if (c >= 'A' && c <= 'F') nibble = 10 + (c - 'A');
        if (nibble < 0) return {};
        for (int b = 3; b >= 0; --b) {
            bin.push_back(((nibble >> b) & 1) ? '1' : '0');
        }
    }
    return bin;
}

} // namespace

SignalValue value_at(const WaveformDatabase& db, const Signal& sig, uint64_t t) {
    if (sig.times.empty()) {
        return {};
    }
    // std::upper_bound finds the first timestamp strictly greater than t.
    auto it = std::upper_bound(sig.times.begin(), sig.times.end(), t);
    if (it == sig.times.begin()) {
        return {}; // t precedes first recorded change
    }
    const size_t idx = static_cast<size_t>((it - sig.times.begin()) - 1);
    return make_value(db, sig, idx);
}

std::vector<size_t> changes_in_range(const Signal& sig, uint64_t t0, uint64_t t1) {
    std::vector<size_t> out;
    if (sig.times.empty() || t0 > t1) {
        return out;
    }
    auto lo = std::lower_bound(sig.times.begin(), sig.times.end(), t0);
    auto hi = std::upper_bound(sig.times.begin(), sig.times.end(), t1);
    const size_t i0 = static_cast<size_t>(lo - sig.times.begin());
    const size_t i1 = static_cast<size_t>(hi - sig.times.begin());
    if (i1 > i0) {
        out.reserve(i1 - i0);
        for (size_t i = i0; i < i1; ++i) {
            out.push_back(i);
        }
    }
    return out;
}

std::vector<RenderItem> render_query(const WaveformDatabase& db, Signal& sig,
                                     uint64_t t0, uint64_t t1, uint32_t pixel_width) {
    std::vector<RenderItem> out;
    if (sig.times.empty() || t0 >= t1 || pixel_width == 0) {
        return out;
    }

    ensure_pyramid(db, sig);

    // Find leading sample active at t0 (if any) and first sample strictly after t1.
    auto lo_it = std::upper_bound(sig.times.begin(), sig.times.end(), t0);
    size_t start_idx = (lo_it == sig.times.begin())
                           ? 0
                           : static_cast<size_t>((lo_it - sig.times.begin()) - 1);
    auto hi_it = std::upper_bound(sig.times.begin(), sig.times.end(), t1);
    const size_t end_idx = static_cast<size_t>(hi_it - sig.times.begin());

    if (start_idx >= end_idx) {
        return out;
    }

    const size_t visible_count = end_idx - start_idx;
    const size_t max_exact = static_cast<size_t>(pixel_width) * 2;
    out.reserve(std::min(visible_count, max_exact + 1));

    // Fast path: fewer changes than 2x pixel width -> emit exact transitions directly
    if (visible_count <= max_exact) {
        for (size_t i = start_idx; i < end_idx; ++i) {
            const uint64_t next_t = (i + 1 < sig.times.size())
                                        ? std::min(sig.times[i + 1], t1)
                                        : t1;
            out.push_back(make_exact_item(db, sig, i, next_t));
        }
        return out;
    }

    // Pyramid-accelerated path: bucket into pixel_width intervals
    const double span = static_cast<double>(t1 - t0);
    const double inv_px = static_cast<double>(pixel_width) / span;

    // Emit the held state entering t0 if it starts strictly before t0
    size_t cursor = start_idx;
    if (sig.times[cursor] < t0) {
        const uint64_t next_t = (cursor + 1 < sig.times.size())
                                    ? std::min(sig.times[cursor + 1], t1)
                                    : t1;
        out.push_back(make_exact_item(db, sig, cursor, next_t));
        ++cursor;
    }

    while (cursor < end_idx) {
        const uint64_t ct = sig.times[cursor];
        const double px_f = (static_cast<double>(ct - t0)) * inv_px;
        const uint32_t px = std::min<uint32_t>(
            pixel_width - 1, static_cast<uint32_t>(std::max(0.0, px_f)));
        const uint64_t bucket_end_t =
            (px + 1 >= pixel_width)
                ? (t1 + (t1 < std::numeric_limits<uint64_t>::max() ? 1 : 0))
                : t0 + static_cast<uint64_t>(std::ceil((static_cast<double>(px + 1) * span) / static_cast<double>(pixel_width)));

        // Binary search to find end of this pixel bucket
        auto b_it = std::lower_bound(
            sig.times.begin() + static_cast<std::ptrdiff_t>(cursor),
            sig.times.begin() + static_cast<std::ptrdiff_t>(end_idx),
            bucket_end_t);
        const size_t bucket_end = static_cast<size_t>(b_it - sig.times.begin());
        const size_t b_count = (bucket_end > cursor) ? (bucket_end - cursor) : 1;
        const size_t safe_end = cursor + b_count;

        if (b_count <= 2) {
            for (size_t i = cursor; i < safe_end; ++i) {
                const uint64_t nt = (i + 1 < sig.times.size())
                                        ? std::min(sig.times[i + 1], t1)
                                        : t1;
                out.push_back(make_exact_item(db, sig, i, nt));
            }
        } else {
            RenderItem dense{};
            dense.kind = RenderItem::Kind::Dense;
            dense.t0 = sig.times[cursor];
            dense.t1 = sig.times[safe_end - 1];
            dense.is_real = (sig.type == SignalType::Real);
            aggregate_range_with_pyramid(
                db, sig, cursor, safe_end,
                dense.change_count, dense.has_x, dense.has_z,
                dense.min_val, dense.max_val);
            dense.sample_index = safe_end - 1;
            out.push_back(dense);
        }
        cursor = safe_end;
    }

    return out;
}

std::vector<std::vector<RenderItem>> render_batch(
    const WaveformDatabase& db,
    const std::vector<uint32_t>& signal_ids,
    uint64_t t0, uint64_t t1, uint32_t pixel_width,
    ThreadPool& pool) {

    std::vector<std::vector<RenderItem>> results(signal_ids.size());
    pool.parallel_for(0, signal_ids.size(), [&](size_t b, size_t e) {
        for (size_t i = b; i < e; ++i) {
            const uint32_t sid = signal_ids[i];
            if (sid < db.signals.size()) {
                results[i] = render_query(db, *db.signals[sid], t0, t1, pixel_width);
            }
        }
    });
    return results;
}

EdgeResult next_edge(const WaveformDatabase& db, const Signal& sig, uint64_t t, EdgeType edge) {
    if (sig.times.size() < 2) {
        return {};
    }
    auto it = std::upper_bound(sig.times.begin(), sig.times.end(), t);
    size_t idx = static_cast<size_t>(it - sig.times.begin());
    if (idx == 0) {
        idx = 1; // edge requires a previous sample to transition from
    }
    for (; idx < sig.times.size(); ++idx) {
        if (is_matching_edge(db, sig, idx - 1, idx, edge)) {
            return {true, sig.times[idx], idx};
        }
    }
    return {};
}

EdgeResult prev_edge(const WaveformDatabase& db, const Signal& sig, uint64_t t, EdgeType edge) {
    if (sig.times.size() < 2) {
        return {};
    }
    auto it = std::lower_bound(sig.times.begin(), sig.times.end(), t);
    if (it == sig.times.begin()) {
        return {};
    }
    size_t idx = static_cast<size_t>((it - sig.times.begin()) - 1);
    while (idx >= 1) {
        if (is_matching_edge(db, sig, idx - 1, idx, edge)) {
            return {true, sig.times[idx], idx};
        }
        --idx;
    }
    return {};
}

std::optional<uint64_t> find_value(const WaveformDatabase& db, const Signal& sig,
                                   std::string_view pattern, uint64_t t_start) {
    if (sig.times.empty() || pattern.empty()) {
        return std::nullopt;
    }
    auto it = std::lower_bound(sig.times.begin(), sig.times.end(), t_start);
    const size_t start_idx = static_cast<size_t>(it - sig.times.begin());

    if (sig.type == SignalType::Real) {
        char buf[64];
        if (pattern.size() >= sizeof(buf)) return std::nullopt;
        std::copy(pattern.begin(), pattern.end(), buf);
        buf[pattern.size()] = '\0';
        char* endp = nullptr;
        const double target = std::strtod(buf, &endp);
        if (endp != buf + pattern.size()) return std::nullopt;
        for (size_t i = start_idx; i < sig.times.size(); ++i) {
            if (std::fabs(sig.real_values[i] - target) < 1e-6) {
                return sig.times[i];
            }
        }
        return std::nullopt;
    }

    std::string bin_pat;
    if (pattern.size() > 2 && pattern[0] == '0' && (pattern[1] == 'x' || pattern[1] == 'X')) {
        bin_pat = hex_to_bin(pattern.substr(2));
        if (bin_pat.empty()) return std::nullopt;
    } else if (pattern.size() > 1 && (pattern[0] == 'b' || pattern[0] == 'B')) {
        bin_pat = std::string(pattern.substr(1));
    } else {
        bin_pat = std::string(pattern);
    }

    for (size_t i = start_idx; i < sig.times.size(); ++i) {
        if (matches_bit_pattern(db, sig, i, bin_pat)) {
            return sig.times[i];
        }
    }
    return std::nullopt;
}

std::string format_value(const WaveformDatabase& db, const Signal& sig, const SignalValue& val) {
    if (!val.valid) {
        return "-";
    }
    if (val.is_real) {
        char buf[64];
        std::snprintf(buf, sizeof(buf), "%.4g", val.real_val);
        return std::string(buf);
    }
    if (sig.width == 1) {
        const uint64_t vb = val.val_lo & 1ULL;
        const uint64_t xzb = val.xz_lo & 1ULL;
        if (xzb == 0) return vb ? "1" : "0";
        return vb ? "z" : "x";
    }
    if (val.has_x || val.has_z) {
        std::string s = "b";
        s.reserve(sig.width + 1);
        for (int b = static_cast<int>(sig.width) - 1; b >= 0; --b) {
            s.push_back(get_logic_bit_char(db, sig, val.sample_index, static_cast<uint32_t>(b)));
        }
        return s;
    }
    if (val.is_wide) {
        std::string s = "0x";
        const uint32_t words = val.wide_words;
        const uint64_t* vp = db.wide_pool.data() + val.wide_offset;
        bool started = false;
        for (int w = static_cast<int>(words) - 1; w >= 0; --w) {
            char buf[32];
            if (!started && vp[w] == 0 && w > 0) continue;
            if (!started) {
                std::snprintf(buf, sizeof(buf), "%llx", static_cast<unsigned long long>(vp[w]));
                started = true;
            } else {
                std::snprintf(buf, sizeof(buf), "%016llx", static_cast<unsigned long long>(vp[w]));
            }
            s += buf;
        }
        return s;
    }
    char buf[32];
    std::snprintf(buf, sizeof(buf), "0x%llx", static_cast<unsigned long long>(val.val_lo));
    return std::string(buf);
}

} // namespace wavescope
