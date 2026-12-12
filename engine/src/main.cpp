#include "wavescope/bench.hpp"
#include "wavescope/generator.hpp"
#include "wavescope/parser.hpp"
#include "wavescope/query.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

namespace {

void print_usage() {
    std::printf(
        "WaveScope CLI\n"
        "Usage:\n"
        "  wavescope gen --signals N --changes M --out file.vcd\n"
        "  wavescope info file.vcd\n"
        "  wavescope query file.vcd --signal <path> [--t0 N] [--t1 N] [--pixels W]\n"
        "  wavescope bench file.vcd\n");
}

int cmd_gen(int argc, char** argv) {
    wavescope::GeneratorOptions opts;
    for (int i = 2; i < argc; ++i) {
        if (std::strcmp(argv[i], "--signals") == 0 && i + 1 < argc) {
            opts.num_signals = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        } else if (std::strcmp(argv[i], "--changes") == 0 && i + 1 < argc) {
            opts.target_changes = static_cast<uint64_t>(std::strtoull(argv[++i], nullptr, 10));
        } else if (std::strcmp(argv[i], "--out") == 0 && i + 1 < argc) {
            opts.out_path = argv[++i];
        }
    }
    if (opts.out_path.empty()) {
        std::fprintf(stderr, "Missing --out <file.vcd>\n");
        return 1;
    }
    std::string err;
    if (!wavescope::generate_synthetic_vcd_file(opts, &err)) {
        std::fprintf(stderr, "Generation failed: %s\n", err.c_str());
        return 1;
    }
    std::printf("Generated %s (%u signals, ~%llu changes)\n",
                opts.out_path.c_str(), opts.num_signals,
                static_cast<unsigned long long>(opts.target_changes));
    return 0;
}

int cmd_info(int argc, char** argv) {
    if (argc < 3) {
        std::fprintf(stderr, "Missing input VCD file\n");
        return 1;
    }
    wavescope::WaveformDatabase db;
    std::string err;
    if (!wavescope::parse_vcd_file(argv[2], db, 0, &err)) {
        std::fprintf(stderr, "Parse failed: %s\n", err.c_str());
        return 1;
    }
    std::printf("File:          %s\n", argv[2]);
    std::printf("Size:          %.2f MB\n", static_cast<double>(db.file_size_bytes) / (1024.0 * 1024.0));
    std::printf("Version:       %s\n", db.version.empty() ? "-" : db.version.c_str());
    std::printf("Date:          %s\n", db.date.empty() ? "-" : db.date.c_str());
    std::printf("Timescale:     %s\n", db.timescale.to_string().c_str());
    std::printf("Time Span:     [%llu .. %llu]\n",
                static_cast<unsigned long long>(db.min_time),
                static_cast<unsigned long long>(db.max_time));
    std::printf("Signals:       %zu\n", db.signals.size());
    std::printf("Total Changes: %llu\n", static_cast<unsigned long long>(db.total_changes));
    std::printf("Parse Time:    %.2f ms\n", db.parse_time_ms);
    std::printf("Errors:        %zu\n", db.errors.size());
    for (size_t i = 0; i < std::min<size_t>(10, db.errors.size()); ++i) {
        std::printf("  Line %llu: %s\n",
                    static_cast<unsigned long long>(db.errors[i].line),
                    db.errors[i].reason.c_str());
    }
    return 0;
}

int cmd_query(int argc, char** argv) {
    if (argc < 3) {
        std::fprintf(stderr, "Missing input VCD file\n");
        return 1;
    }
    const std::string path = argv[2];
    std::string sig_path;
    uint64_t t0 = 0;
    uint64_t t1 = 0;
    bool has_t1 = false;
    uint32_t pixels = 0;

    for (int i = 3; i < argc; ++i) {
        if (std::strcmp(argv[i], "--signal") == 0 && i + 1 < argc) {
            sig_path = argv[++i];
        } else if (std::strcmp(argv[i], "--t0") == 0 && i + 1 < argc) {
            t0 = std::strtoull(argv[++i], nullptr, 10);
        } else if (std::strcmp(argv[i], "--t1") == 0 && i + 1 < argc) {
            t1 = std::strtoull(argv[++i], nullptr, 10);
            has_t1 = true;
        } else if (std::strcmp(argv[i], "--pixels") == 0 && i + 1 < argc) {
            pixels = static_cast<uint32_t>(std::strtoul(argv[++i], nullptr, 10));
        }
    }

    if (sig_path.empty()) {
        std::fprintf(stderr, "Missing --signal <full.path>\n");
        return 1;
    }

    wavescope::WaveformDatabase db;
    std::string err;
    if (!wavescope::parse_vcd_file(path, db, 0, &err)) {
        std::fprintf(stderr, "Parse failed: %s\n", err.c_str());
        return 1;
    }

    wavescope::Signal* sig = db.find_signal_by_path(sig_path);
    if (!sig) {
        std::fprintf(stderr, "Signal not found: %s\n", sig_path.c_str());
        return 1;
    }

    if (!has_t1) {
        t1 = db.max_time;
    }

    if (pixels > 0) {
        auto items = wavescope::render_query(db, *sig, t0, t1, pixels);
        std::printf("render_query(%s, %llu..%llu, %u px) -> %zu items\n",
                    sig_path.c_str(),
                    static_cast<unsigned long long>(t0),
                    static_cast<unsigned long long>(t1),
                    pixels, items.size());
        for (size_t i = 0; i < std::min<size_t>(32, items.size()); ++i) {
            const auto& it = items[i];
            if (it.kind == wavescope::RenderItem::Kind::Dense) {
                std::printf("  [DENSE] %llu..%llu count=%u min=%.4g max=%.4g%s%s\n",
                            static_cast<unsigned long long>(it.t0),
                            static_cast<unsigned long long>(it.t1),
                            it.change_count, it.min_val, it.max_val,
                            it.has_x ? " X" : "", it.has_z ? " Z" : "");
            } else {
                wavescope::SignalValue sv = wavescope::value_at(db, *sig, it.t0);
                std::printf("  #%llu %s\n",
                            static_cast<unsigned long long>(it.t0),
                            wavescope::format_value(db, *sig, sv).c_str());
            }
        }
    } else {
        auto indices = wavescope::changes_in_range(*sig, t0, t1);
        std::printf("changes_in_range(%s, %llu..%llu) -> %zu transitions\n",
                    sig_path.c_str(),
                    static_cast<unsigned long long>(t0),
                    static_cast<unsigned long long>(t1),
                    indices.size());
        for (size_t i = 0; i < std::min<size_t>(50, indices.size()); ++i) {
            const uint64_t ct = sig->times[indices[i]];
            wavescope::SignalValue sv = wavescope::value_at(db, *sig, ct);
            std::printf("  #%llu %s\n",
                        static_cast<unsigned long long>(ct),
                        wavescope::format_value(db, *sig, sv).c_str());
        }
    }
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    if (argc < 2) {
        print_usage();
        return 1;
    }
    const std::string cmd = argv[1];
    if (cmd == "gen") return cmd_gen(argc, argv);
    if (cmd == "info") return cmd_info(argc, argv);
    if (cmd == "query") return cmd_query(argc, argv);
    if (cmd == "bench") {
        if (argc < 3) {
            std::fprintf(stderr, "Missing input VCD file\n");
            return 1;
        }
        return wavescope::run_benchmark(argv[2]);
    }
    print_usage();
    return 1;
}
