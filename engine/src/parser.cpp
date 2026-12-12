#include "wavescope/parser.hpp"
#include "wavescope/thread_pool.hpp"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <string_view>
#include <unordered_map>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace wavescope {

// ---------------------------------------------------------------------------
// MappedFile (RAII mmap / MapViewOfFile)
// ---------------------------------------------------------------------------

MappedFile::~MappedFile() {
    close();
}

MappedFile::MappedFile(MappedFile&& other) noexcept
    : data_(other.data_), size_(other.size_)
#ifdef _WIN32
    , file_handle_(other.file_handle_), mapping_handle_(other.mapping_handle_)
#else
    , fd_(other.fd_)
#endif
{
    other.data_ = nullptr;
    other.size_ = 0;
#ifdef _WIN32
    other.file_handle_ = nullptr;
    other.mapping_handle_ = nullptr;
#else
    other.fd_ = -1;
#endif
}

MappedFile& MappedFile::operator=(MappedFile&& other) noexcept {
    if (this != &other) {
        close();
        data_ = other.data_;
        size_ = other.size_;
        other.data_ = nullptr;
        other.size_ = 0;
#ifdef _WIN32
        file_handle_ = other.file_handle_;
        mapping_handle_ = other.mapping_handle_;
        other.file_handle_ = nullptr;
        other.mapping_handle_ = nullptr;
#else
        fd_ = other.fd_;
        other.fd_ = -1;
#endif
    }
    return *this;
}

bool MappedFile::open(const std::string& path, std::string& error_out) {
    close();
#ifdef _WIN32
    HANDLE fh = CreateFileA(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (fh == INVALID_HANDLE_VALUE) {
        error_out = "Failed to open file: " + path;
        return false;
    }
    LARGE_INTEGER li{};
    if (!GetFileSizeEx(fh, &li)) {
        CloseHandle(fh);
        error_out = "Failed to query file size: " + path;
        return false;
    }
    if (li.QuadPart == 0) {
        CloseHandle(fh);
        data_ = "";
        size_ = 0;
        return true;
    }
    HANDLE mh = CreateFileMappingA(fh, nullptr, PAGE_READONLY, 0, 0, nullptr);
    if (!mh) {
        CloseHandle(fh);
        error_out = "CreateFileMappingA failed for: " + path;
        return false;
    }
    void* view = MapViewOfFile(mh, FILE_MAP_READ, 0, 0, 0);
    if (!view) {
        CloseHandle(mh);
        CloseHandle(fh);
        error_out = "MapViewOfFile failed for: " + path;
        return false;
    }
    file_handle_ = fh;
    mapping_handle_ = mh;
    data_ = static_cast<const char*>(view);
    size_ = static_cast<size_t>(li.QuadPart);
    return true;
#else
    int fd = ::open(path.c_str(), O_RDONLY);
    if (fd < 0) {
        error_out = "Failed to open file: " + path;
        return false;
    }
    struct stat st{};
    if (::fstat(fd, &st) != 0) {
        ::close(fd);
        error_out = "fstat failed for: " + path;
        return false;
    }
    if (st.st_size == 0) {
        ::close(fd);
        data_ = "";
        size_ = 0;
        return true;
    }
    void* mapped = ::mmap(nullptr, static_cast<size_t>(st.st_size), PROT_READ, MAP_PRIVATE, fd, 0);
    if (mapped == MAP_FAILED) {
        ::close(fd);
        error_out = "mmap failed for: " + path;
        return false;
    }
#ifdef MADV_SEQUENTIAL
    ::madvise(mapped, static_cast<size_t>(st.st_size), MADV_SEQUENTIAL);
#endif
    fd_ = fd;
    data_ = static_cast<const char*>(mapped);
    size_ = static_cast<size_t>(st.st_size);
    return true;
#endif
}

void MappedFile::close() {
#ifdef _WIN32
    if (data_ != nullptr && size_ > 0) {
        UnmapViewOfFile(data_);
    }
    if (mapping_handle_) {
        CloseHandle(static_cast<HANDLE>(mapping_handle_));
        mapping_handle_ = nullptr;
    }
    if (file_handle_) {
        CloseHandle(static_cast<HANDLE>(file_handle_));
        file_handle_ = nullptr;
    }
#else
    if (data_ != nullptr && size_ > 0) {
        ::munmap(const_cast<char*>(data_), size_);
    }
    if (fd_ >= 0) {
        ::close(fd_);
        fd_ = -1;
    }
#endif
    data_ = nullptr;
    size_ = 0;
}

// ---------------------------------------------------------------------------
// Flat ID-Code Lookup Table (supports 1-char, 2-char, and 3+ char VCD codes)
// ---------------------------------------------------------------------------

namespace {

constexpr uint32_t kInvalidBucket = std::numeric_limits<uint32_t>::max();
constexpr uint32_t kAsciiMin = 33;
constexpr uint32_t kAsciiMax = 126;
constexpr uint32_t kAsciiSpan = kAsciiMax - kAsciiMin + 1; // 94 printable chars

struct IdLookupTable {
    // Each bucket holds one or more aliased signal indices.
    std::vector<std::vector<uint32_t>> buckets;
    std::vector<uint32_t> lut1; // 94 entries
    std::vector<uint32_t> lut2; // 94 * 94 = 8836 entries
    std::vector<std::pair<std::string, uint32_t>> long_codes;

    IdLookupTable()
        : lut1(kAsciiSpan, kInvalidBucket),
          lut2(kAsciiSpan * kAsciiSpan, kInvalidBucket) {}

    void register_alias(std::string_view code, uint32_t sig_id) {
        if (code.empty()) {
            return;
        }
        if (code.size() == 1) {
            const uint8_t c0 = static_cast<uint8_t>(code[0]);
            if (c0 >= kAsciiMin && c0 <= kAsciiMax) {
                uint32_t& b = lut1[c0 - kAsciiMin];
                if (b == kInvalidBucket) {
                    b = static_cast<uint32_t>(buckets.size());
                    buckets.emplace_back();
                }
                buckets[b].push_back(sig_id);
                return;
            }
        } else if (code.size() == 2) {
            const uint8_t c0 = static_cast<uint8_t>(code[0]);
            const uint8_t c1 = static_cast<uint8_t>(code[1]);
            if (c0 >= kAsciiMin && c0 <= kAsciiMax && c1 >= kAsciiMin && c1 <= kAsciiMax) {
                uint32_t& b = lut2[(c0 - kAsciiMin) * kAsciiSpan + (c1 - kAsciiMin)];
                if (b == kInvalidBucket) {
                    b = static_cast<uint32_t>(buckets.size());
                    buckets.emplace_back();
                }
                buckets[b].push_back(sig_id);
                return;
            }
        }
        for (auto& kv : long_codes) {
            if (kv.first == code) {
                buckets[kv.second].push_back(sig_id);
                return;
            }
        }
        const uint32_t b = static_cast<uint32_t>(buckets.size());
        buckets.emplace_back();
        buckets[b].push_back(sig_id);
        long_codes.emplace_back(std::string(code), b);
    }

    void finalize() {
        std::sort(long_codes.begin(), long_codes.end(),
                  [](const auto& a, const auto& b) { return a.first < b.first; });
    }

    const std::vector<uint32_t>* find(std::string_view code) const noexcept {
        if (code.size() == 1) {
            const uint8_t c0 = static_cast<uint8_t>(code[0]);
            if (c0 >= kAsciiMin && c0 <= kAsciiMax) {
                const uint32_t b = lut1[c0 - kAsciiMin];
                return (b == kInvalidBucket) ? nullptr : &buckets[b];
            }
        } else if (code.size() == 2) {
            const uint8_t c0 = static_cast<uint8_t>(code[0]);
            const uint8_t c1 = static_cast<uint8_t>(code[1]);
            if (c0 >= kAsciiMin && c0 <= kAsciiMax && c1 >= kAsciiMin && c1 <= kAsciiMax) {
                const uint32_t b = lut2[(c0 - kAsciiMin) * kAsciiSpan + (c1 - kAsciiMin)];
                return (b == kInvalidBucket) ? nullptr : &buckets[b];
            }
        }
        if (long_codes.empty()) {
            return nullptr;
        }
        auto it = std::lower_bound(
            long_codes.begin(), long_codes.end(), code,
            [](const auto& kv, std::string_view key) {
                return std::string_view(kv.first) < key;
            });
        if (it != long_codes.end() && std::string_view(it->first) == code) {
            return &buckets[it->second];
        }
        return nullptr;
    }
};

// ---------------------------------------------------------------------------
// Fast ASCII helpers (no locale, no iostream, no regex)
// ---------------------------------------------------------------------------

inline bool is_ws(char c) noexcept {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

inline std::string_view trim_sv(std::string_view sv) noexcept {
    while (!sv.empty() && is_ws(sv.front())) {
        sv.remove_prefix(1);
    }
    while (!sv.empty() && is_ws(sv.back())) {
        sv.remove_suffix(1);
    }
    return sv;
}

inline bool parse_u64(std::string_view sv, uint64_t& out) noexcept {
    if (sv.empty()) {
        return false;
    }
    uint64_t val = 0;
    for (char c : sv) {
        if (c < '0' || c > '9') {
            return false;
        }
        val = val * 10 + static_cast<uint64_t>(c - '0');
    }
    out = val;
    return true;
}

inline bool parse_i32(std::string_view sv, int32_t& out) noexcept {
    if (sv.empty()) {
        return false;
    }
    bool neg = false;
    size_t idx = 0;
    if (sv[0] == '-') {
        neg = true;
        idx = 1;
    } else if (sv[0] == '+') {
        idx = 1;
    }
    if (idx >= sv.size()) {
        return false;
    }
    int64_t val = 0;
    for (; idx < sv.size(); ++idx) {
        char c = sv[idx];
        if (c < '0' || c > '9') {
            return false;
        }
        val = val * 10 + (c - '0');
    }
    out = static_cast<int32_t>(neg ? -val : val);
    return true;
}

inline bool parse_double_fast(std::string_view sv, double& out) noexcept {
    if (sv.empty() || sv.size() > 63) {
        return false;
    }
    char buf[64];
    std::memcpy(buf, sv.data(), sv.size());
    buf[sv.size()] = '\0';
    char* end_ptr = nullptr;
    out = std::strtod(buf, &end_ptr);
    return end_ptr == buf + sv.size();
}

inline void encode_char_bit(char c, uint64_t& val_bit, uint64_t& xz_bit) noexcept {
    switch (c) {
        case '0': val_bit = 0; xz_bit = 0; break;
        case '1': val_bit = 1; xz_bit = 0; break;
        case 'x':
        case 'X': val_bit = 0; xz_bit = 1; break;
        case 'z':
        case 'Z': val_bit = 1; xz_bit = 1; break;
        default:  val_bit = 0; xz_bit = 1; break; // treat unknown as X
    }
}

inline bool is_logic_char(char c) noexcept {
    return c == '0' || c == '1' || c == 'x' || c == 'X' || c == 'z' || c == 'Z';
}

// Encode binary bitstring (MSB-first, left-extended per IEEE 1364 VCD rules:
// '0' -> '0', '1' -> '0' zero-extended, 'x' -> 'x' extended, 'z' -> 'z' extended)
// into width <= 64 bit-planes.
inline void encode_vector_u64(std::string_view bits, uint32_t width,
                              uint64_t& val_out, uint64_t& xz_out) noexcept {
    val_out = 0;
    xz_out = 0;
    if (bits.empty()) {
        return;
    }
    const uint32_t effective_width = std::min<uint32_t>(width, 64u);
    const size_t n = bits.size();
    for (uint32_t bit = 0; bit < effective_width; ++bit) {
        char c = '0';
        if (bit < n) {
            c = bits[n - 1 - bit];
        } else {
            // Left extension per VCD spec: MSB of 'x'/'X'/'z'/'Z' extends, '0'/'1' zero-extends
            char msb = bits[0];
            c = (msb == 'x' || msb == 'X' || msb == 'z' || msb == 'Z') ? msb : '0';
        }
        uint64_t vb = 0, xzb = 0;
        encode_char_bit(c, vb, xzb);
        val_out |= (vb << bit);
        xz_out |= (xzb << bit);
    }
}

// Encode binary bitstring into wide_pool scratch buffers of length `words`.
inline void encode_vector_wide(std::string_view bits, uint32_t width, uint32_t words,
                               uint64_t* val_dst, uint64_t* xz_dst) noexcept {
    std::fill_n(val_dst, words, 0ULL);
    std::fill_n(xz_dst, words, 0ULL);
    if (bits.empty()) {
        return;
    }
    const size_t n = bits.size();
    for (uint32_t bit = 0; bit < width; ++bit) {
        char c = '0';
        if (bit < n) {
            c = bits[n - 1 - bit];
        } else {
            char msb = bits[0];
            c = (msb == 'x' || msb == 'X' || msb == 'z' || msb == 'Z') ? msb : '0';
        }
        uint64_t vb = 0, xzb = 0;
        encode_char_bit(c, vb, xzb);
        const uint32_t w = bit >> 6;
        const uint32_t b = bit & 63u;
        val_dst[w] |= (vb << b);
        xz_dst[w] |= (xzb << b);
    }
}

// ---------------------------------------------------------------------------
// Pass 1: Header Parser
// ---------------------------------------------------------------------------

struct HeaderScanner {
    const char* data;
    size_t size;
    size_t pos = 0;
    uint64_t line = 1;

    std::string_view next_token() noexcept {
        while (pos < size && is_ws(data[pos])) {
            if (data[pos] == '\n') {
                ++line;
            }
            ++pos;
        }
        if (pos >= size) {
            return {};
        }
        const size_t start = pos;
        while (pos < size && !is_ws(data[pos])) {
            ++pos;
        }
        return std::string_view(data + start, pos - start);
    }

    std::string collect_until_end() {
        std::string result;
        while (true) {
            std::string_view tok = next_token();
            if (tok.empty() || tok == "$end") {
                break;
            }
            if (!result.empty()) {
                result.push_back(' ');
            }
            result.append(tok.data(), tok.size());
        }
        return result;
    }

    void skip_until_end() noexcept {
        while (true) {
            std::string_view tok = next_token();
            if (tok.empty() || tok == "$end") {
                break;
            }
        }
    }
};

bool parse_timescale_str(std::string_view text, Timescale& out) {
    text = trim_sv(text);
    if (text.empty()) {
        return false;
    }
    size_t split = 0;
    while (split < text.size() && text[split] >= '0' && text[split] <= '9') {
        ++split;
    }
    if (split == 0) {
        return false;
    }
    uint64_t mag = 1;
    if (!parse_u64(text.substr(0, split), mag)) {
        return false;
    }
    std::string_view unit_sv = trim_sv(text.substr(split));
    if (unit_sv == "s") out.unit = TimeUnit::S;
    else if (unit_sv == "ms") out.unit = TimeUnit::Ms;
    else if (unit_sv == "us") out.unit = TimeUnit::Us;
    else if (unit_sv == "ns") out.unit = TimeUnit::Ns;
    else if (unit_sv == "ps") out.unit = TimeUnit::Ps;
    else if (unit_sv == "fs") out.unit = TimeUnit::Fs;
    else return false;

    out.magnitude = static_cast<uint32_t>(mag);
    return true;
}

bool parse_bit_range(std::string_view tok, int32_t& msb, int32_t& lsb, uint32_t& derived_width) {
    if (tok.size() < 3 || tok.front() != '[' || tok.back() != ']') {
        return false;
    }
    std::string_view inner = tok.substr(1, tok.size() - 2);
    size_t colon = inner.find(':');
    if (colon == std::string_view::npos) {
        int32_t bit = 0;
        if (!parse_i32(inner, bit)) {
            return false;
        }
        msb = bit;
        lsb = bit;
        derived_width = 1;
        return true;
    }
    if (!parse_i32(inner.substr(0, colon), msb) ||
        !parse_i32(inner.substr(colon + 1), lsb)) {
        return false;
    }
    int64_t diff = static_cast<int64_t>(msb) - static_cast<int64_t>(lsb);
    if (diff < 0) diff = -diff;
    derived_width = static_cast<uint32_t>(diff + 1);
    return true;
}

SignalType parse_signal_type(std::string_view tok, bool& ok) {
    ok = true;
    if (tok == "wire") return SignalType::Wire;
    if (tok == "reg") return SignalType::Reg;
    if (tok == "integer") return SignalType::Integer;
    if (tok == "real" || tok == "realtime") return SignalType::Real;
    if (tok == "parameter" || tok == "localparam") return SignalType::Parameter;
    if (tok == "tri" || tok == "tri0" || tok == "tri1" || tok == "supply0" ||
        tok == "supply1" || tok == "wand" || tok == "wor" || tok == "event") {
        return SignalType::Wire;
    }
    ok = false;
    return SignalType::Wire;
}

void parse_header(const char* data, size_t size, WaveformDatabase& db,
                  IdLookupTable& lut, size_t& data_offset, uint64_t& header_end_line) {
    HeaderScanner sc{data, size, 0, 1};
    std::vector<Scope*> scope_stack;
    db.root_scope = std::make_unique<Scope>();
    db.root_scope->name = "root";
    scope_stack.push_back(db.root_scope.get());

    auto build_full_path = [&scope_stack](std::string_view sig_name) {
        std::string path;
        for (size_t i = 1; i < scope_stack.size(); ++i) {
            if (!path.empty()) path.push_back('.');
            path.append(scope_stack[i]->name);
        }
        if (!path.empty()) path.push_back('.');
        path.append(sig_name.data(), sig_name.size());
        return path;
    };

    while (true) {
        std::string_view tok = sc.next_token();
        if (tok.empty()) {
            break;
        }
        if (tok == "$date") {
            db.date = sc.collect_until_end();
        } else if (tok == "$version") {
            db.version = sc.collect_until_end();
        } else if (tok == "$timescale") {
            std::string ts = sc.collect_until_end();
            if (!parse_timescale_str(ts, db.timescale)) {
                db.errors.push_back({sc.line, "Invalid $timescale value: " + ts});
            }
        } else if (tok == "$comment") {
            sc.skip_until_end();
        } else if (tok == "$scope") {
            std::string_view stype = sc.next_token();
            (void)stype;
            std::string_view sname = sc.next_token();
            sc.skip_until_end();
            if (!sname.empty()) {
                Scope* parent = scope_stack.back();
                Scope* found = nullptr;
                for (const auto& child : parent->children) {
                    if (child->name == sname) {
                        found = child.get();
                        break;
                    }
                }
                if (!found) {
                    auto node = std::make_unique<Scope>();
                    node->name = std::string(sname);
                    found = node.get();
                    parent->children.push_back(std::move(node));
                }
                scope_stack.push_back(found);
            } else {
                db.errors.push_back({sc.line, "Malformed $scope directive"});
            }
        } else if (tok == "$upscope") {
            sc.skip_until_end();
            if (scope_stack.size() > 1) {
                scope_stack.pop_back();
            } else {
                db.errors.push_back({sc.line, "$upscope at root scope"});
            }
        } else if (tok == "$var") {
            const uint64_t var_line = sc.line;
            std::string_view type_tok = sc.next_token();
            std::string_view width_tok = sc.next_token();
            std::string_view id_tok = sc.next_token();
            std::string_view name_tok = sc.next_token();
            std::string_view extra_tok = sc.next_token();

            int32_t msb = 0;
            int32_t lsb = 0;
            uint32_t width = 1;
            uint64_t parsed_w = 1;
            if (!parse_u64(width_tok, parsed_w) || parsed_w == 0) {
                db.errors.push_back({var_line, "Invalid $var width: " + std::string(width_tok)});
                if (extra_tok != "$end") sc.skip_until_end();
                continue;
            }
            width = static_cast<uint32_t>(parsed_w);
            msb = static_cast<int32_t>(width > 0 ? width - 1 : 0);
            lsb = 0;

            std::string full_name(name_tok);
            while (!extra_tok.empty() && extra_tok != "$end") {
                uint32_t range_w = 0;
                if (extra_tok.front() == '[' && parse_bit_range(extra_tok, msb, lsb, range_w)) {
                    // Preserve bit range metadata; keep declared width if wider or match
                    if (width == 1 && range_w > 1) {
                        width = range_w;
                    }
                    full_name.append(extra_tok.data(), extra_tok.size());
                } else {
                    full_name.push_back(' ');
                    full_name.append(extra_tok.data(), extra_tok.size());
                }
                extra_tok = sc.next_token();
            }

            bool type_ok = false;
            SignalType stype = parse_signal_type(type_tok, type_ok);
            if (!type_ok) {
                db.errors.push_back({var_line, "Unsupported $var type: " + std::string(type_tok)});
            }

            auto sig = std::make_unique<Signal>();
            sig->id = static_cast<uint32_t>(db.signals.size());
            sig->name = std::move(full_name);
            sig->full_path = build_full_path(sig->name);
            sig->id_code = std::string(id_tok);
            sig->width = (stype == SignalType::Real) ? 64u : width;
            sig->msb = msb;
            sig->lsb = lsb;
            sig->type = stype;
            sig->timescale = db.timescale;

            scope_stack.back()->signal_ids.push_back(sig->id);
            lut.register_alias(id_tok, sig->id);
            db.signals.push_back(std::move(sig));
        } else if (tok == "$enddefinitions") {
            sc.skip_until_end();
            break;
        } else {
            // Skip unknown header block safely
            if (tok.front() == '$') {
                sc.skip_until_end();
            }
        }
    }

    lut.finalize();
    data_offset = sc.pos;
    header_end_line = sc.line;
}

// ---------------------------------------------------------------------------
// Pass 2: Thread-Local Chunk Buffers & Line-Based Value-Change Parser
// ---------------------------------------------------------------------------

struct LocalSignalBuf {
    std::vector<uint64_t> times;
    std::vector<uint64_t> val_lo;
    std::vector<uint64_t> xz_lo;
    std::vector<uint64_t> wide_offsets;
    std::vector<double> real_values;
};

struct ChunkParseResult {
    std::vector<LocalSignalBuf> signals;
    std::vector<uint64_t> wide_pool;
    std::vector<GlobalTimeEntry> time_index;
    std::vector<ParseError> errors;
    uint64_t max_time = 0;
    uint64_t min_time = std::numeric_limits<uint64_t>::max();
    bool has_time = false;
};

void parse_value_change_chunk(
    const char* base_ptr,
    size_t chunk_start,
    size_t chunk_end,
    uint64_t start_line,
    uint64_t initial_time,
    const WaveformDatabase& db,
    const IdLookupTable& lut,
    size_t reserve_per_signal,
    ChunkParseResult& out) {

    const size_t n_sigs = db.signals.size();
    out.signals.resize(n_sigs);
    if (reserve_per_signal > 0) {
        for (size_t i = 0; i < n_sigs; ++i) {
            out.signals[i].times.reserve(reserve_per_signal);
            if (db.signals[i]->type == SignalType::Real) {
                out.signals[i].real_values.reserve(reserve_per_signal);
            } else if (db.signals[i]->width <= 64) {
                out.signals[i].val_lo.reserve(reserve_per_signal);
                out.signals[i].xz_lo.reserve(reserve_per_signal);
            } else {
                out.signals[i].wide_offsets.reserve(reserve_per_signal);
            }
        }
    }

    uint64_t current_time = initial_time;
    uint64_t line_no = start_line;
    size_t pos = chunk_start;
    bool in_comment = false;

    std::vector<uint64_t> scratch_val;
    std::vector<uint64_t> scratch_xz;

    auto record_scalar_or_u64 = [&](uint32_t sig_id, uint64_t val_lo, uint64_t xz_lo) {
        LocalSignalBuf& ls = out.signals[sig_id];
        if (!ls.times.empty()) {
            const size_t last = ls.times.size() - 1;
            if (ls.val_lo[last] == val_lo && ls.xz_lo[last] == xz_lo) {
                return; // deduplicate identical consecutive value
            }
            if (ls.times[last] == current_time) {
                // Overwrite same-timestamp update in place
                ls.val_lo[last] = val_lo;
                ls.xz_lo[last] = xz_lo;
                return;
            }
        }
        ls.times.push_back(current_time);
        ls.val_lo.push_back(val_lo);
        ls.xz_lo.push_back(xz_lo);
    };

    auto record_wide = [&](uint32_t sig_id, std::string_view bits, uint32_t width, uint32_t words) {
        scratch_val.resize(words);
        scratch_xz.resize(words);
        encode_vector_wide(bits, width, words, scratch_val.data(), scratch_xz.data());

        LocalSignalBuf& ls = out.signals[sig_id];
        if (!ls.times.empty()) {
            const size_t last = ls.times.size() - 1;
            const uint64_t prev_off = ls.wide_offsets[last];
            if (std::equal(scratch_val.begin(), scratch_val.end(),
                           out.wide_pool.begin() + static_cast<std::ptrdiff_t>(prev_off)) &&
                std::equal(scratch_xz.begin(), scratch_xz.end(),
                           out.wide_pool.begin() + static_cast<std::ptrdiff_t>(prev_off + words))) {
                return;
            }
            if (ls.times[last] == current_time) {
                std::copy(scratch_val.begin(), scratch_val.end(),
                          out.wide_pool.begin() + static_cast<std::ptrdiff_t>(prev_off));
                std::copy(scratch_xz.begin(), scratch_xz.end(),
                          out.wide_pool.begin() + static_cast<std::ptrdiff_t>(prev_off + words));
                return;
            }
        }
        const uint64_t off = static_cast<uint64_t>(out.wide_pool.size());
        out.wide_pool.insert(out.wide_pool.end(), scratch_val.begin(), scratch_val.end());
        out.wide_pool.insert(out.wide_pool.end(), scratch_xz.begin(), scratch_xz.end());
        ls.times.push_back(current_time);
        ls.wide_offsets.push_back(off);
    };

    auto record_real = [&](uint32_t sig_id, double rv) {
        LocalSignalBuf& ls = out.signals[sig_id];
        if (!ls.times.empty()) {
            const size_t last = ls.times.size() - 1;
            if (ls.real_values[last] == rv) {
                return;
            }
            if (ls.times[last] == current_time) {
                ls.real_values[last] = rv;
                return;
            }
        }
        ls.times.push_back(current_time);
        ls.real_values.push_back(rv);
    };

    while (pos < chunk_end) {
        // Find end of current line
        const size_t line_start = pos;
        const void* nl = std::memchr(base_ptr + pos, '\n', chunk_end - pos);
        const size_t line_end = nl ? static_cast<const char*>(nl) - base_ptr : chunk_end;
        pos = nl ? (line_end + 1) : chunk_end;

        std::string_view sv(base_ptr + line_start, line_end - line_start);
        sv = trim_sv(sv);
        if (sv.empty()) {
            ++line_no;
            continue;
        }

        if (in_comment) {
            if (sv.find("$end") != std::string_view::npos) {
                in_comment = false;
            }
            ++line_no;
            continue;
        }

        const char first = sv[0];
        if (first == '#') {
            uint64_t ts = 0;
            if (parse_u64(sv.substr(1), ts)) {
                current_time = ts;
                if (!out.has_time) {
                    out.min_time = ts;
                    out.has_time = true;
                }
                if (ts < out.min_time) out.min_time = ts;
                if (ts > out.max_time) out.max_time = ts;
                out.time_index.push_back({ts, static_cast<uint64_t>(line_start)});
            } else {
                out.errors.push_back({line_no, "Malformed timestamp: " + std::string(sv)});
            }
            ++line_no;
            continue;
        }

        if (first == '$') {
            if (sv.rfind("$comment", 0) == 0) {
                if (sv.find("$end") == std::string_view::npos) {
                    in_comment = true;
                }
            }
            // $dumpvars, $dumpon, $dumpoff, $dumpall, $end — values inside are parsed normally
            ++line_no;
            continue;
        }

        // Scalar change: [01xXzZ]<id_code> (no whitespace between value and code)
        if (is_logic_char(first)) {
            std::string_view code = trim_sv(sv.substr(1));
            const auto* bucket = lut.find(code);
            if (!bucket) {
                out.errors.push_back({line_no, "Unknown scalar signal id: " + std::string(code)});
                ++line_no;
                continue;
            }
            uint64_t vb = 0, xzb = 0;
            encode_char_bit(first, vb, xzb);
            for (uint32_t sig_id : *bucket) {
                const Signal& sig = *db.signals[sig_id];
                if (sig.type == SignalType::Real) {
                    record_real(sig_id, vb ? 1.0 : 0.0);
                } else if (sig.width <= 64) {
                    record_scalar_or_u64(sig_id, vb, xzb);
                } else {
                    const char bit_ch[1] = {first};
                    record_wide(sig_id, std::string_view(bit_ch, 1), sig.width, sig.word_count());
                }
            }
            ++line_no;
            continue;
        }

        // Vector change: [bB]<bits> <id_code>
        if (first == 'b' || first == 'B') {
            size_t sp = 1;
            while (sp < sv.size() && !is_ws(sv[sp])) {
                ++sp;
            }
            std::string_view bits = sv.substr(1, sp - 1);
            while (sp < sv.size() && is_ws(sv[sp])) {
                ++sp;
            }
            std::string_view code = sv.substr(sp);
            const auto* bucket = lut.find(code);
            if (!bucket || bits.empty()) {
                out.errors.push_back({line_no, "Malformed or unknown vector change: " + std::string(sv)});
                ++line_no;
                continue;
            }
            for (uint32_t sig_id : *bucket) {
                const Signal& sig = *db.signals[sig_id];
                if (sig.width <= 64) {
                    uint64_t vlo = 0, xzlo = 0;
                    encode_vector_u64(bits, sig.width, vlo, xzlo);
                    record_scalar_or_u64(sig_id, vlo, xzlo);
                } else {
                    record_wide(sig_id, bits, sig.width, sig.word_count());
                }
            }
            ++line_no;
            continue;
        }

        // Real change: [rR]<float> <id_code>
        if (first == 'r' || first == 'R') {
            size_t sp = 1;
            while (sp < sv.size() && !is_ws(sv[sp])) {
                ++sp;
            }
            std::string_view val_sv = sv.substr(1, sp - 1);
            while (sp < sv.size() && is_ws(sv[sp])) {
                ++sp;
            }
            std::string_view code = sv.substr(sp);
            double rv = 0.0;
            const auto* bucket = lut.find(code);
            if (!bucket || !parse_double_fast(val_sv, rv)) {
                out.errors.push_back({line_no, "Malformed or unknown real change: " + std::string(sv)});
                ++line_no;
                continue;
            }
            for (uint32_t sig_id : *bucket) {
                const Signal& sig = *db.signals[sig_id];
                if (sig.type == SignalType::Real) {
                    record_real(sig_id, rv);
                } else if (sig.width <= 64) {
                    record_scalar_or_u64(sig_id, static_cast<uint64_t>(rv), 0ULL);
                }
            }
            ++line_no;
            continue;
        }

        out.errors.push_back({line_no, "Unrecognized VCD line: " + std::string(sv)});
        ++line_no;
    }
}

uint64_t count_lines(const char* data, size_t begin, size_t end) noexcept {
    uint64_t lines = 0;
    size_t pos = begin;
    while (pos < end) {
        const void* nl = std::memchr(data + pos, '\n', end - pos);
        if (!nl) break;
        ++lines;
        pos = static_cast<const char*>(nl) - data + 1;
    }
    return lines;
}

// Find start of next line beginning with "#<digit>" at or after `from`, < `limit`.
size_t find_timestamp_boundary(const char* data, size_t from, size_t limit) noexcept {
    size_t pos = from;
    if (pos > 0 && data[pos - 1] != '\n') {
        const void* nl = std::memchr(data + pos, '\n', limit - pos);
        if (!nl) return limit;
        pos = static_cast<const char*>(nl) - data + 1;
    }
    while (pos < limit) {
        if (data[pos] == '#' && pos + 1 < limit &&
            data[pos + 1] >= '0' && data[pos + 1] <= '9') {
            return pos;
        }
        const void* nl = std::memchr(data + pos, '\n', limit - pos);
        if (!nl) break;
        pos = static_cast<const char*>(nl) - data + 1;
    }
    return limit;
}

} // namespace

bool parse_vcd_buffer(const char* data, size_t size, WaveformDatabase& db,
                      size_t num_threads) {
    const auto t0 = std::chrono::steady_clock::now();

    db.file_size_bytes = size;
    db.errors.clear();
    db.signals.clear();
    db.wide_pool.clear();
    db.time_index.clear();
    db.total_changes = 0;
    db.min_time = 0;
    db.max_time = 0;

    if (size == 0) {
        db.errors.push_back({1, "Empty VCD input"});
        return false;
    }

    IdLookupTable lut;
    size_t data_offset = 0;
    uint64_t header_end_line = 1;
    parse_header(data, size, db, lut, data_offset, header_end_line);

    const size_t n_sigs = db.signals.size();
    if (n_sigs == 0 || data_offset >= size) {
        const auto t1 = std::chrono::steady_clock::now();
        db.parse_time_ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
        return true;
    }

    if (num_threads == 0) {
        num_threads = std::thread::hardware_concurrency();
        if (num_threads == 0) num_threads = 4;
    }

    const size_t remaining = size - data_offset;
    // Heuristic reserve: ~10 bytes per value change distributed across signals
    const size_t est_total_changes = remaining / 10;
    const size_t est_per_sig_total = std::max<size_t>(16, est_total_changes / std::max<size_t>(1, n_sigs));

    // Only parallelize when payload is large enough to amortize chunking & merging
    constexpr size_t kMinParallelBytes = 256 * 1024;
    if (num_threads <= 1 || remaining < kMinParallelBytes) {
        ChunkParseResult single;
        parse_value_change_chunk(data, data_offset, size, header_end_line, 0,
                                 db, lut, est_per_sig_total, single);

        db.wide_pool = std::move(single.wide_pool);
        db.time_index = std::move(single.time_index);
        for (auto& e : single.errors) {
            db.errors.push_back(std::move(e));
        }

        uint64_t total_ch = 0;
        for (size_t s = 0; s < n_sigs; ++s) {
            Signal& dst = *db.signals[s];
            LocalSignalBuf& src = single.signals[s];
            dst.times = std::move(src.times);
            dst.val_lo = std::move(src.val_lo);
            dst.xz_lo = std::move(src.xz_lo);
            dst.wide_offsets = std::move(src.wide_offsets);
            dst.real_values = std::move(src.real_values);
            total_ch += dst.times.size();
        }
        db.total_changes = total_ch;
        if (single.has_time) {
            db.min_time = single.min_time;
            db.max_time = single.max_time;
        }
    } else {
        // Build N chunk boundaries aligned to "\n#<timestamp>"
        struct ChunkRange {
            size_t start;
            size_t end;
            uint64_t start_line;
        };
        std::vector<ChunkRange> chunks;
        chunks.reserve(num_threads);

        const size_t approx_chunk = remaining / num_threads;
        size_t cur_start = data_offset;
        for (size_t i = 0; i < num_threads - 1; ++i) {
            const size_t target = data_offset + (i + 1) * approx_chunk;
            if (target <= cur_start) continue;
            if (target >= size) break;
            const size_t bnd = find_timestamp_boundary(data, target, size);
            if (bnd < size && bnd > cur_start) {
                chunks.push_back({cur_start, bnd, 0});
                cur_start = bnd;
            }
        }
        if (cur_start < size) {
            chunks.push_back({cur_start, size, 0});
        }

        // Compute accurate starting line numbers per chunk in one fast pass
        uint64_t running_line = header_end_line;
        for (auto& c : chunks) {
            c.start_line = running_line;
            running_line += count_lines(data, c.start, c.end);
        }

        const size_t n_chunks = chunks.size();
        std::vector<ChunkParseResult> results(n_chunks);
        const size_t reserve_per_chunk = std::max<size_t>(8, est_per_sig_total / n_chunks);

        ThreadPool pool(std::min(num_threads, n_chunks));
        pool.parallel_for(0, n_chunks, [&](size_t b, size_t e) {
            for (size_t ci = b; ci < e; ++ci) {
                parse_value_change_chunk(
                    data, chunks[ci].start, chunks[ci].end, chunks[ci].start_line,
                    0, db, lut, reserve_per_chunk, results[ci]);
            }
        });

        // Compute deterministic wide_pool offsets per chunk and concatenate wide_pool
        std::vector<uint64_t> wide_base(n_chunks, 0);
        uint64_t total_wide_words = 0;
        for (size_t ci = 0; ci < n_chunks; ++ci) {
            wide_base[ci] = total_wide_words;
            total_wide_words += results[ci].wide_pool.size();
        }
        db.wide_pool.resize(total_wide_words);
        for (size_t ci = 0; ci < n_chunks; ++ci) {
            if (!results[ci].wide_pool.empty()) {
                std::memcpy(db.wide_pool.data() + wide_base[ci],
                            results[ci].wide_pool.data(),
                            results[ci].wide_pool.size() * sizeof(uint64_t));
            }
        }

        // Merge per-signal buffers in parallel across signals (no shared writes!)
        std::vector<uint64_t> sig_counts(n_sigs, 0);
        pool.parallel_for(0, n_sigs, [&](size_t sb, size_t se) {
            for (size_t s = sb; s < se; ++s) {
                Signal& dst = *db.signals[s];
                size_t total_n = 0;
                for (size_t ci = 0; ci < n_chunks; ++ci) {
                    total_n += results[ci].signals[s].times.size();
                }
                dst.times.reserve(total_n);

                if (dst.type == SignalType::Real) {
                    dst.real_values.reserve(total_n);
                    for (size_t ci = 0; ci < n_chunks; ++ci) {
                        const auto& src = results[ci].signals[s];
                        for (size_t k = 0; k < src.times.size(); ++k) {
                            if (!dst.times.empty()) {
                                const size_t last = dst.times.size() - 1;
                                if (dst.real_values[last] == src.real_values[k]) {
                                    continue; // cross-boundary deduplication
                                }
                                if (dst.times[last] == src.times[k]) {
                                    dst.real_values[last] = src.real_values[k];
                                    continue;
                                }
                            }
                            dst.times.push_back(src.times[k]);
                            dst.real_values.push_back(src.real_values[k]);
                        }
                    }
                } else if (dst.width <= 64) {
                    dst.val_lo.reserve(total_n);
                    dst.xz_lo.reserve(total_n);
                    for (size_t ci = 0; ci < n_chunks; ++ci) {
                        const auto& src = results[ci].signals[s];
                        for (size_t k = 0; k < src.times.size(); ++k) {
                            if (!dst.times.empty()) {
                                const size_t last = dst.times.size() - 1;
                                if (dst.val_lo[last] == src.val_lo[k] &&
                                    dst.xz_lo[last] == src.xz_lo[k]) {
                                    continue; // cross-boundary deduplication
                                }
                                if (dst.times[last] == src.times[k]) {
                                    dst.val_lo[last] = src.val_lo[k];
                                    dst.xz_lo[last] = src.xz_lo[k];
                                    continue;
                                }
                            }
                            dst.times.push_back(src.times[k]);
                            dst.val_lo.push_back(src.val_lo[k]);
                            dst.xz_lo.push_back(src.xz_lo[k]);
                        }
                    }
                } else {
                    const uint32_t words = dst.word_count();
                    dst.wide_offsets.reserve(total_n);
                    for (size_t ci = 0; ci < n_chunks; ++ci) {
                        const auto& src = results[ci].signals[s];
                        const uint64_t base = wide_base[ci];
                        for (size_t k = 0; k < src.times.size(); ++k) {
                            const uint64_t shifted_off = base + src.wide_offsets[k];
                            if (!dst.times.empty()) {
                                const size_t last = dst.times.size() - 1;
                                const uint64_t prev_off = dst.wide_offsets[last];
                                if (std::equal(db.wide_pool.begin() + static_cast<std::ptrdiff_t>(shifted_off),
                                               db.wide_pool.begin() + static_cast<std::ptrdiff_t>(shifted_off + 2ULL * words),
                                               db.wide_pool.begin() + static_cast<std::ptrdiff_t>(prev_off))) {
                                    continue;
                                }
                                if (dst.times[last] == src.times[k]) {
                                    dst.wide_offsets[last] = shifted_off;
                                    continue;
                                }
                            }
                            dst.times.push_back(src.times[k]);
                            dst.wide_offsets.push_back(shifted_off);
                        }
                    }
                }
                sig_counts[s] = dst.times.size();
            }
        });

        uint64_t total_ch = 0;
        for (uint64_t c : sig_counts) {
            total_ch += c;
        }
        db.total_changes = total_ch;

        // Concatenate global time_index & errors in chunk order
        size_t total_ti = 0;
        for (const auto& r : results) {
            total_ti += r.time_index.size();
        }
        db.time_index.reserve(total_ti);
        bool has_any_time = false;
        uint64_t gmin = std::numeric_limits<uint64_t>::max();
        uint64_t gmax = 0;
        for (auto& r : results) {
            if (r.has_time) {
                has_any_time = true;
                if (r.min_time < gmin) gmin = r.min_time;
                if (r.max_time > gmax) gmax = r.max_time;
            }
            db.time_index.insert(db.time_index.end(),
                                 r.time_index.begin(), r.time_index.end());
            for (auto& err : r.errors) {
                db.errors.push_back(std::move(err));
            }
        }
        if (has_any_time) {
            db.min_time = gmin;
            db.max_time = gmax;
        }
    }

    // Deduplicate consecutive identical timestamps in global time_index
    if (db.time_index.size() > 1) {
        size_t w = 1;
        for (size_t i = 1; i < db.time_index.size(); ++i) {
            if (db.time_index[i].time != db.time_index[w - 1].time) {
                db.time_index[w++] = db.time_index[i];
            }
        }
        db.time_index.resize(w);
    }

    const auto t1 = std::chrono::steady_clock::now();
    db.parse_time_ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
    return true;
}

bool parse_vcd_file(const std::string& path, WaveformDatabase& db,
                    size_t num_threads, std::string* io_error) {
    MappedFile mf;
    std::string err;
    if (!mf.open(path, err)) {
        if (io_error) {
            *io_error = err;
        }
        db.errors.push_back({0, err});
        return false;
    }
    return parse_vcd_buffer(mf.data(), mf.size(), db, num_threads);
}

} // namespace wavescope
