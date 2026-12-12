#include "wavescope/generator.hpp"
#include "wavescope/parser.hpp"
#include "wavescope/pyramid.hpp"
#include "wavescope/query.hpp"
#include "wavescope/thread_pool.hpp"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

using namespace wavescope;

namespace {

void test_parser_features_and_aliasing() {
    const char* sample = R"VCD($date
  Dec 12 2026
$end
$version
  Icarus Verilog
$end
$timescale 10ps $end
$scope module top $end
$var wire 1 ! clk $end
$var wire 1 ! clk_alias $end
$var reg 8 " bus [7:0] $end
$var real 64 # temp $end
$var wire 128 $ wide_bus [127:0] $end
$upscope $end
$enddefinitions $end
#0
$dumpvars
0!
b00001010 "
r25.5 #
b101010101111000011110000101010101111000011110000101010101111000011110000101010101111000011110000 $
$end
#10
1!
b00001010 "
#20
0!
bxxxx1111 "
bad_line_without_valid_syntax
#30
1!
r30.25 #
bzzzz0000 "
#40
0!
1!
)VCD";

    WaveformDatabase db;
    bool ok = parse_vcd_buffer(sample, std::strlen(sample), db, 1);
    assert(ok);
    assert(db.timescale.magnitude == 10);
    assert(db.timescale.unit == TimeUnit::Ps);
    assert(db.signals.size() == 5);
    assert(db.errors.size() == 1); // bad_line_without_valid_syntax caught cleanly

    const Signal* clk = db.find_signal_by_path("top.clk");
    const Signal* clk_alias = db.find_signal_by_path("top.clk_alias");
    const Signal* bus = db.find_signal_by_path("top.bus[7:0]");
    const Signal* temp = db.find_signal_by_path("top.temp");
    const Signal* wide = db.find_signal_by_path("top.wide_bus[127:0]");
    assert(clk && clk_alias && bus && temp && wide);

    // Aliasing: both clk and clk_alias got identical transitions
    assert(clk->times == clk_alias->times);
    assert(clk->val_lo == clk_alias->val_lo);

    // Deduplication: b00001010 at #10 was identical to #0, so skipped!
    // Same-timestamp overwrite at #40: 0! then 1! -> #40 holds 1!
    assert(bus->times.size() == 3); // #0, #20, #30
    assert(clk->times.back() == 40);
    assert((clk->val_lo.back() & 1ULL) == 1ULL);

    // Binary search boundary checks
    assert(!value_at(db, *clk, 0).valid == false);
    assert(value_at(db, *clk, 5).val_lo == 0);
    assert(value_at(db, *clk, 10).val_lo == 1);
    assert(value_at(db, *clk, 19).val_lo == 1);
    assert(value_at(db, *clk, 20).val_lo == 0);

    // Real value lookup
    SignalValue tv = value_at(db, *temp, 35);
    assert(tv.valid && tv.is_real);
    assert(std::fabs(tv.real_val - 30.25) < 1e-9);

    // Wide 128-bit lookup
    SignalValue wv = value_at(db, *wide, 0);
    assert(wv.valid && wv.is_wide && wv.wide_words == 2);

    // Edge queries
    EdgeResult re = next_edge(db, *clk, 0, EdgeType::Rising);
    assert(re.found && re.time == 10);
    EdgeResult fe = next_edge(db, *clk, 10, EdgeType::Falling);
    assert(fe.found && fe.time == 20);
    EdgeResult pe = prev_edge(db, *clk, 25, EdgeType::Rising);
    assert(pe.found && pe.time == 10);

    // Wildcard search on bus (bxxxx1111 at #20)
    auto found = find_value(db, *bus, "xxxx????", 0);
    assert(found.has_value() && *found == 20);
    auto found_hex = find_value(db, *bus, "0x0a", 0);
    assert(found_hex.has_value() && *found_hex == 0);
}

void test_pyramid_vs_bruteforce_and_render_cap() {
    std::string vcd = generate_synthetic_vcd_string(12, 20000);
    WaveformDatabase db;
    assert(parse_vcd_buffer(vcd.data(), vcd.size(), db, 1));
    assert(db.signals.size() == 12);

    Signal& clk = *db.signals[0];
    ensure_pyramid(db, clk);
    assert(!clk.pyramid.levels.empty());

    // Verify top pyramid node equals brute-force aggregate across all samples
    const PyramidNode& top = clk.pyramid.levels.back()[0];
    assert(top.change_count == clk.times.size());
    assert(top.first_time == clk.times.front());
    assert(top.last_time == clk.times.back());

    // Verify render_query item bound <= ~2 * pixel_width + 1
    const uint32_t pixels = 200;
    auto items = render_query(db, clk, db.min_time, db.max_time, pixels);
    assert(items.size() <= pixels * 2 + 2);

    // Verify total change_count represented by render items covers full range
    uint64_t sum_changes = 0;
    for (const auto& it : items) {
        sum_changes += it.change_count;
    }
    assert(sum_changes == clk.times.size());
}

void test_multithreaded_equals_single_threaded() {
    // Generate > 512 KB so parallel threshold triggers
    std::string vcd = generate_synthetic_vcd_string(20, 60000);
    assert(vcd.size() > 300 * 1024);

    WaveformDatabase db1;
    WaveformDatabase db4;
    assert(parse_vcd_buffer(vcd.data(), vcd.size(), db1, 1));
    assert(parse_vcd_buffer(vcd.data(), vcd.size(), db4, 4));

    assert(db1.signals.size() == db4.signals.size());
    assert(db1.total_changes == db4.total_changes);
    assert(db1.min_time == db4.min_time);
    assert(db1.max_time == db4.max_time);
    assert(db1.time_index.size() == db4.time_index.size());

    for (size_t i = 0; i < db1.signals.size(); ++i) {
        const Signal& s1 = *db1.signals[i];
        const Signal& s4 = *db4.signals[i];
        assert(s1.times == s4.times);
        assert(s1.val_lo == s4.val_lo);
        assert(s1.xz_lo == s4.xz_lo);
        assert(s1.real_values == s4.real_values);
        if (s1.width > 64) {
            assert(s1.wide_offsets.size() == s4.wide_offsets.size());
            const uint32_t words = s1.word_count();
            for (size_t k = 0; k < s1.wide_offsets.size(); ++k) {
                for (uint32_t w = 0; w < 2 * words; ++w) {
                    assert(db1.wide_pool[s1.wide_offsets[k] + w] ==
                           db4.wide_pool[s4.wide_offsets[k] + w]);
                }
            }
        }
    }

    // Also test parallel batch render_query
    ThreadPool pool(4);
    std::vector<uint32_t> ids;
    for (uint32_t i = 0; i < db4.signals.size(); ++i) ids.push_back(i);
    auto batch = render_batch(db4, ids, db4.min_time, db4.max_time, 500, pool);
    assert(batch.size() == ids.size());
    for (const auto& items : batch) {
        assert(!items.empty());
        assert(items.size() <= 1002);
    }
}

} // namespace

int main() {
    test_parser_features_and_aliasing();
    std::printf("[PASS] test_parser_features_and_aliasing\n");

    test_pyramid_vs_bruteforce_and_render_cap();
    std::printf("[PASS] test_pyramid_vs_bruteforce_and_render_cap\n");

    test_multithreaded_equals_single_threaded();
    std::printf("[PASS] test_multithreaded_equals_single_threaded\n");

    std::printf("All WaveScope C++17 engine tests passed.\n");
    return 0;
}
