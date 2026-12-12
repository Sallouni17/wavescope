# WaveScope

**WaveScope** is a compact, high-performance digital/analog simulation waveform viewer built in two parts sharing an identical data model, indexing strategy, and query API:

- **Part A (`/engine`)**: A zero-dependency C++17 engine (STL + Threads + `mmap`/`MapViewOfFile`) with CLI (`gen`, `info`, `query`, `bench`), unit tests, and ThreadSanitizer target.
- **Part B (`/src`)**: An immediate-run browser application (React + TypeScript + Vite + Canvas 2D + Web Workers) porting the C++ algorithms faithfully to `TypedArray` Structure-of-Arrays storage and multi-worker streaming execution.

---

## Architecture Diagram

```
+------------------------------------------------------------------------------+
|                              VCD Input Stream                                |
|     C++: mmap / MapViewOfFile        Web: File.slice(8MB) / Synth Chunks     |
+--------------------------------------+---------------------------------------+
                                       |
                        Pass 1: Single-Thread Header Parse
                  ($scope/$upscope, $var, $timescale, Flat ID LUT)
                                       |
                        Pass 2: Split on "\n#<timestamp>"
            +--------------------------+--------------------------+
            |                          |                          |
     [Worker / Thread 0]        [Worker / Thread 1]        [Worker / Thread N-1]
     Zero-alloc tokenizer       Zero-alloc tokenizer       Zero-alloc tokenizer
     Thread-local SoA           Thread-local SoA           Thread-local SoA
            |                          |                          |
            +--------------------------+--------------------------+
                                       |
               Deterministic Time-Ordered Merge + Deduplication
                                       |
        +------------------------------+------------------------------+
        |                              |                              |
   [Shard / Signal 0]             [Shard / Signal 1]            [Shard / Signal S]
   SoA: times[], val_lo[],        SoA: times[], val_lo[],       SoA: times[], ...
        xz_lo[], wide_pool[],          xz_lo[], wide_pool[],    Lazy Pyramid Mip-Map
        real_values[]                  real_values[]            (2^k block summaries)
        |                              |                              |
        +------------------------------+------------------------------+
                                       |
                      render_query(sig, t0, t1, pixelWidth)
                      O(pixels * log(n / pixels)) -> <= ~2*W items
                                       |
        +------------------------------+------------------------------+
        |                              |                              |
  Layer 1: Grid Cache            Layer 2: Waveforms             Layer 3: Cursors
  (OffscreenCanvas)              (1b/Bus/Real/Dense)            (C1/C2/Δt/BoxZoom)
```

---

## Data-Flow Description

1. **Header Ingestion (Pass 1)**:
   - Reads `$date`, `$version`, `$timescale`, nested `$scope`/`$upscope`, `$var` (including multi-alias identifier codes and `[msb:lsb]` bit ranges), and `$enddefinitions`.
   - Builds the `Scope` hierarchy tree and registers every VCD identifier code in a flat two-tier ASCII lookup table (`94` slots for 1-char codes, `8,836` slots for 2-char codes, sorted binary search / map for 3+ char codes).
   - Malformed lines or unsupported directives are recorded as `{ line, reason }` entries without aborting parsing.

2. **Parallel Value-Change Ingestion (Pass 2)**:
   - Splits the value-change section at `\n#<digits>` timestamp boundaries across `N` threads (C++) or `W = max(2, cores - 1)` Web Workers (Browser).
   - Each worker parses into thread-local **Structure-of-Arrays (SoA)** buffers (`times`, `val_lo`/`xz_lo` 4-state bit-planes for `width <= 64`, shared `wide_pool` offsets for `width > 64`, and `double`/`Float64Array` for `real`), deduplicating consecutive identical values and overwriting same-timestamp updates.
   - Chunks are merged in strict timestamp order with cross-boundary deduplication. In the browser, 8 MB slices stream into shard owners (`sigId % W`) continuously so the user can pan and zoom before large files finish loading.

3. **Lazy Multi-Resolution Summary Pyramid**:
   - On the first `render_query` for a signal, a binary min-max mip-map is built and cached: level `k` aggregates `2^(k+1)` transitions into `{ first_time, last_time, change_count, has_x, has_z, min_val, max_val }`.
   - Sub-pixel intervals collapse into a single `Dense` activity glyph in `O(log(n / pixels))` instead of scanning every transition.

4. **Layered Canvas 2D Rendering**:
   - Each `requestAnimationFrame` composites three cached layers (grid/bands via `OffscreenCanvas`, waveforms, and cursor/box-zoom overlays) with device-pixel-ratio scaling and `0.5px` stroke alignment.

---

## Query Complexity Table

Let `n` = deduplicated transitions in a signal, `k` = transitions inside `[t0, t1]`, `W` = viewport width in pixels, `S` = visible signal count, `T` = thread/worker count.

| Query | Time Complexity | Space / Output Bound | Mechanism |
| :--- | :--- | :--- | :--- |
| `value_at(sig, t)` | `O(log n)` | `O(1)` | `std::upper_bound` / binary search on contiguous `times` |
| `changes_in_range(sig, t0, t1)` | `O(log n + k)` | `O(k)` | `lower_bound(t0)` + `upper_bound(t1)` index slice |
| `render_query(sig, t0, t1, W)` | `O(W * log(n / W))` | `<= ~2 * W` items | Pixel bucketing + pyramid node jumps (`Exact` or `Dense` glyphs) |
| `render_batch(sigs, t0, t1, W)` | `O((S / T) * W * log(n / W))` | `O(S * W)` | Parallel execution across `ThreadPool` / sharded Web Workers |
| `next_edge(sig, t, edge)` | `O(log n)` (bounded scan on edge filter) | `O(1)` | `upper_bound(t)` + adjacent state check |
| `prev_edge(sig, t, edge)` | `O(log n)` (bounded scan on edge filter) | `O(1)` | `lower_bound(t)` + backward adjacent state check |
| `find_value(sig, pattern, t0)` | `O(log n + m)` (`m` scanned samples) | `O(1)` | Binary search to `t0` + 4-state `0/1/x/z/?` wildcard bitmask compare |

---

## Build & Run Instructions

### Part A: C++17 Engine (`/engine`)

Requires CMake >= 3.16 and a C++17 compiler (`g++`, `clang++`, or MSVC). Zero third-party dependencies.

```bash
cd engine
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j

# Run unit tests
ctest --test-dir build --output-on-failure

# Generate a synthetic 5M-change VCD, inspect it, query a signal, and run benchmarks
./build/wavescope gen --signals 24 --changes 5000000 --out /tmp/sample_5m.vcd
./build/wavescope info /tmp/sample_5m.vcd
./build/wavescope query /tmp/sample_5m.vcd --signal top.cpu.pc --t0 0 --t1 5000 --pixels 120
./build/wavescope bench /tmp/sample_5m.vcd
```

#### ThreadSanitizer (Data-Race Verification)

```bash
cd engine
cmake -B build-tsan -DCMAKE_BUILD_TYPE=RelWithDebInfo
cmake --build build-tsan --target wavescope_tests_tsan -j
./build-tsan/wavescope_tests_tsan
```

### Part B: Browser App (`/src`)

Runs immediately at the repository root with Vite:

```bash
npm install
npm run dev      # Starts dev server on http://localhost:3000
npm run lint     # Strict TypeScript check (tsc --noEmit)
npm run build    # Production bundle into dist/
```

---

## Benchmark Results

### Reference C++17 Measurement (8.12 MB / 411,989 deduplicated changes, `-O2`)

| Threads | Time (ms) | Throughput (MB/s) | Speedup | Memory (MB) | Bytes / Change |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | 124.96 | 64.9 | 1.00x | 24.65 | 62.74 |
| 2 | 105.37 | 77.0 | 1.19x | 10.78 | 27.45 |
| 4 | 96.03 | 84.5 | 1.30x | 10.78 | 27.45 |
| 8 | 89.74 | 90.4 | 1.39x | 10.78 | 27.45 |

| Query (`N = 1000` random windows) | p50 (µs) | p95 (µs) | p99 (µs) |
| :--- | :--- | :--- | :--- |
| `value_at` | 0.52 | 1.49 | 6.48 |
| `changes_in_range` | 1.41 | 6.90 | 12.35 |
| `render_query(1200)` | 27.40 | 281.74 | 392.82 |

### Benchmark Template (Your Target Machine)

| Environment | Dataset Size / Changes | Workers / Threads | Parse Time (ms) | Throughput (MB/s) | Speedup | `render_query` p95 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| C++17 CLI | | 1 / 2 / 4 / 8 | | | | |
| Browser App | | 1 .. N | | | | |

---

## Limitations & Future Work

- **FST & GHW Support**: VCD is ASCII and bandwidth-limited by text scanning; supporting GTKWave's compressed binary **FST** format (via zlib/lz4 block readers) would shrink file size 10–30× and enable direct block-seeking without Pass 2 full-file scans.
- **WASM Build of the C++ Engine**: Compiling `/engine` to WebAssembly with Emscripten + pthreads (`SharedArrayBuffer`) would let the browser app reuse the exact native C++ parser and bit-plane storage directly inside Web Workers.
- **WebGL2 / WebGPU Instanced Rendering**: Canvas 2D comfortably hits 60 fps for ~50–100 visible tracks; scaling to thousands of simultaneous tracks or continuous spectrogram waterfalls would benefit from GPU instanced quad rendering of `RenderItem` buffers.
- **Cross-Origin Isolation (`COOP`/`COEP`)**: Browsers restrict `SharedArrayBuffer` to cross-origin isolated contexts; WaveScope uses `SharedArrayBuffer` atomics when enabled and transparently falls back to zero-copy Transferable `ArrayBuffer`s otherwise.
