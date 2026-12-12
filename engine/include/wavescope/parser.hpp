#pragma once

/**
 * parser.hpp — Streaming Memory-Mapped VCD Parser (Single & Multi-Threaded)
 *
 * Algorithmic & Performance Rationale:
 * 1. Zero-Copy Memory Mapping:
 *    Files are mapped into virtual memory via POSIX mmap() / Win32 MapViewOfFile()
 *    wrapped in an RAII MappedFile object. No file bytes are copied into std::string.
 * 2. Zero-Allocation Tokenization:
 *    All parsing scans std::string_view slices directly over the mapped byte span.
 *    VCD identifier codes (1-char, 2-char, and 3+ char) are resolved via a flat
 *    two-tier ASCII LUT (94 entries for 1-char, 8836 entries for 2-char, sorted
 *    vector binary search for 3+ chars) — zero heap allocations per token.
 * 3. Two-Pass Parallel Execution:
 *    Pass 1 parses the VCD header ($date, $version, $timescale, $scope/$upscope,
 *    $var, $enddefinitions) on a single thread.
 *    Pass 2 partitions the value-change section at "\n#<digits>" timestamp boundaries
 *    into N time-ordered chunks, parses each chunk into thread-local SoA buffers
 *    without locks, and merges per-signal buffers (with cross-boundary value
 *    deduplication) so multithreaded output matches single-threaded output exactly.
 */

#include "wavescope/model.hpp"

#include <cstddef>
#include <string>

namespace wavescope {

class MappedFile {
public:
    MappedFile() = default;
    ~MappedFile();

    MappedFile(const MappedFile&) = delete;
    MappedFile& operator=(const MappedFile&) = delete;
    MappedFile(MappedFile&& other) noexcept;
    MappedFile& operator=(MappedFile&& other) noexcept;

    bool open(const std::string& path, std::string& error_out);
    void close();

    const char* data() const noexcept { return data_; }
    size_t size() const noexcept { return size_; }
    bool is_open() const noexcept { return data_ != nullptr; }

private:
    const char* data_ = nullptr;
    size_t size_ = 0;
#ifdef _WIN32
    void* file_handle_ = nullptr;
    void* mapping_handle_ = nullptr;
#else
    int fd_ = -1;
#endif
};

// Parse a VCD file using mmap / MapViewOfFile.
// num_threads == 0 selects std::thread::hardware_concurrency().
bool parse_vcd_file(const std::string& path, WaveformDatabase& db,
                    size_t num_threads = 0, std::string* io_error = nullptr);

// Parse an in-memory VCD byte buffer (used by tests & benchmarks).
bool parse_vcd_buffer(const char* data, size_t size, WaveformDatabase& db,
                      size_t num_threads = 1);

} // namespace wavescope
