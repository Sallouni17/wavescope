#include "wavescope/generator.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <random>
#include <sstream>
#include <vector>

namespace wavescope {

namespace {

std::string make_id_code(uint32_t index) {
    constexpr char kAlphabetStart = 33; // '!'
    constexpr uint32_t kBase = 94;      // '!' .. '~'
    std::string code;
    uint32_t n = index;
    do {
        code.push_back(static_cast<char>(kAlphabetStart + (n % kBase)));
        n /= kBase;
    } while (n > 0);
    return code;
}

void write_bin(std::string& out, uint64_t val, uint32_t width) {
    out.push_back('b');
    for (int b = static_cast<int>(width) - 1; b >= 0; --b) {
        out.push_back(((val >> b) & 1ULL) ? '1' : '0');
    }
}

struct GenSig {
    std::string code;
    std::string scope;
    std::string name;
    std::string type;
    uint32_t width = 1;
    uint32_t kind = 0; // 0=clk, 1=rst, 2=counter/bus, 3=ctrl, 4=real, 5=wide128
};

std::vector<GenSig> build_signal_list(uint32_t num_signals) {
    std::vector<GenSig> sigs;
    sigs.reserve(num_signals);

    const std::vector<GenSig> presets = {
        {"", "top", "clk", "wire", 1, 0},
        {"", "top", "rst_n", "wire", 1, 1},
        {"", "top.cpu", "pc", "reg", 32, 2},
        {"", "top.cpu", "instr", "wire", 32, 2},
        {"", "top.cpu", "alu_out", "wire", 32, 2},
        {"", "top.cpu", "stall", "wire", 1, 3},
        {"", "top.cpu", "branch_taken", "wire", 1, 3},
        {"", "top.cpu", "fsm_state", "reg", 4, 2},
        {"", "top.bus", "req_valid", "wire", 1, 3},
        {"", "top.bus", "req_ready", "wire", 1, 3},
        {"", "top.bus", "addr", "wire", 32, 2},
        {"", "top.bus", "wdata", "wire", 32, 2},
        {"", "top.bus", "cache_line", "wire", 128, 5},
        {"", "top.power", "vdd_rail", "real", 64, 4},
        {"", "top.power", "core_temp", "real", 64, 4},
    };

    const uint32_t count = std::max<uint32_t>(4, num_signals);
    for (uint32_t i = 0; i < count; ++i) {
        GenSig s;
        if (i < presets.size()) {
            s = presets[i];
        } else {
            s.scope = (i % 3 == 0) ? "top.cpu" : ((i % 3 == 1) ? "top.bus" : "top.periph");
            s.name = "sig_" + std::to_string(i);
            if (i % 7 == 0) {
                s.type = "real";
                s.width = 64;
                s.kind = 4;
            } else if (i % 5 == 0) {
                s.type = "wire";
                s.width = 16;
                s.kind = 2;
            } else if (i % 11 == 0) {
                s.type = "wire";
                s.width = 8;
                s.kind = 2;
            } else {
                s.type = "wire";
                s.width = 1;
                s.kind = 3;
            }
        }
        s.code = make_id_code(i);
        sigs.push_back(std::move(s));
    }
    return sigs;
}

template <typename Sink>
void emit_vcd(uint32_t num_signals, uint64_t target_changes, Sink& emit) {
    const auto sigs = build_signal_list(num_signals);

    emit("$date\n  2026-01-01 00:00:00\n$end\n");
    emit("$version\n  WaveScope Synthetic Generator\n$end\n");
    emit("$timescale 1ns $end\n");

    // Group signals by scope
    std::vector<std::string> scopes = {"top", "top.cpu", "top.bus", "top.power", "top.periph"};
    emit("$scope module top $end\n");
    for (const auto& s : sigs) {
        if (s.scope == "top") {
            emit("$var " + s.type + " " + std::to_string(s.width) + " " + s.code + " " + s.name +
                 (s.width > 1 && s.type != "real" ? " [" + std::to_string(s.width - 1) + ":0]" : "") +
                 " $end\n");
        }
    }
    for (const char* sub : {"cpu", "bus", "power", "periph"}) {
        const std::string full = std::string("top.") + sub;
        bool any = false;
        for (const auto& s : sigs) {
            if (s.scope == full) { any = true; break; }
        }
        if (!any) continue;
        emit(std::string("$scope module ") + sub + " $end\n");
        for (const auto& s : sigs) {
            if (s.scope == full) {
                emit("$var " + s.type + " " + std::to_string(s.width) + " " + s.code + " " + s.name +
                     (s.width > 1 && s.type != "real" ? " [" + std::to_string(s.width - 1) + ":0]" : "") +
                     " $end\n");
            }
        }
        emit("$upscope $end\n");
    }
    emit("$upscope $end\n");
    emit("$enddefinitions $end\n");

    // Initial dumpvars
    emit("#0\n$dumpvars\n");
    std::string line;
    line.reserve(256);
    for (const auto& s : sigs) {
        line.clear();
        if (s.kind == 4) {
            line = "r1.2 " + s.code + "\n";
        } else if (s.width == 1) {
            line = std::string(s.kind == 1 ? "0" : "0") + s.code + "\n";
        } else {
            line.push_back('b');
            line.append(s.width, '0');
            line.push_back(' ');
            line += s.code;
            line.push_back('\n');
        }
        emit(line);
    }
    emit("$end\n");

    std::mt19937_64 rng(0xC0FFEE1234ULL);
    uint64_t emitted = sigs.size();
    uint64_t t = 0;
    uint64_t clk = 0;
    uint64_t pc = 0x80000000ULL;

    while (emitted < target_changes) {
        t += 5; // 100 MHz clock half-period = 5ns
        clk ^= 1ULL;
        line.clear();
        line.push_back('#');
        line += std::to_string(t);
        line.push_back('\n');
        emit(line);

        for (size_t i = 0; i < sigs.size() && emitted < target_changes; ++i) {
            const auto& s = sigs[i];
            if (s.kind == 0) {
                line.clear();
                line.push_back(clk ? '1' : '0');
                line += s.code;
                line.push_back('\n');
                emit(line);
                ++emitted;
            } else if (s.kind == 1) {
                if (t == 25) {
                    emit("1" + s.code + "\n");
                    ++emitted;
                }
            } else if (s.kind == 2 && clk == 1) {
                if ((rng() & 1ULL) == 0 || s.name == "pc") {
                    line.clear();
                    if (s.name == "pc") {
                        pc += ((rng() % 16) == 0) ? 0x10 : 0x4;
                        write_bin(line, pc, s.width);
                    } else if ((rng() % 97) == 0) {
                        // Occasional X hazard on bus
                        line = "bx";
                    } else {
                        const uint64_t mask = (s.width >= 64) ? ~0ULL : ((1ULL << s.width) - 1ULL);
                        write_bin(line, rng() & mask, s.width);
                    }
                    line.push_back(' ');
                    line += s.code;
                    line.push_back('\n');
                    emit(line);
                    ++emitted;
                }
            } else if (s.kind == 3 && ((rng() % 4) == 0)) {
                line.clear();
                const uint64_t r = rng() % 64;
                char ch = (r == 0) ? 'x' : ((r == 1) ? 'z' : ((r & 1) ? '1' : '0'));
                line.push_back(ch);
                line += s.code;
                line.push_back('\n');
                emit(line);
                ++emitted;
            } else if (s.kind == 4 && clk == 1 && ((rng() % 3) == 0)) {
                const double val = (s.name == "vdd_rail")
                                       ? (1.2 + 0.08 * std::sin(static_cast<double>(t) * 0.005))
                                       : (42.0 + 12.5 * std::sin(static_cast<double>(t) * 0.001));
                char buf[96];
                std::snprintf(buf, sizeof(buf), "r%.5f %s\n", val, s.code.c_str());
                emit(std::string(buf));
                ++emitted;
            } else if (s.kind == 5 && clk == 1 && ((rng() % 6) == 0)) {
                line.clear();
                line.push_back('b');
                for (int b = 0; b < 128; ++b) {
                    line.push_back(((rng() >> (b & 15)) & 1ULL) ? '1' : '0');
                }
                line.push_back(' ');
                line += s.code;
                line.push_back('\n');
                emit(line);
                ++emitted;
            }
        }
    }
}

} // namespace

bool generate_synthetic_vcd_file(const GeneratorOptions& opts, std::string* error_out) {
    std::ofstream ofs(opts.out_path, std::ios::binary | std::ios::trunc);
    if (!ofs) {
        if (error_out) *error_out = "Failed to open output file: " + opts.out_path;
        return false;
    }
    auto sink = [&ofs](const std::string& s) { ofs.write(s.data(), static_cast<std::streamsize>(s.size())); };
    emit_vcd(opts.num_signals, opts.target_changes, sink);
    return ofs.good();
}

std::string generate_synthetic_vcd_string(uint32_t num_signals, uint64_t target_changes) {
    std::string out;
    out.reserve(static_cast<size_t>(target_changes * 12));
    auto sink = [&out](const std::string& s) { out.append(s); };
    emit_vcd(num_signals, target_changes, sink);
    return out;
}

} // namespace wavescope
