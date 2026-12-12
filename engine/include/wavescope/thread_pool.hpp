#pragma once

/**
 * thread_pool.hpp — Fixed-size C++17 STL Thread Pool
 *
 * Algorithmic & Concurrency Design:
 * - Pre-spawns N worker threads (default: hardware_concurrency) once, avoiding thread
 *   creation overhead during parallel parsing, pyramid construction, and batch queries.
 * - Uses a bounded-overhead task queue protected by a mutex/condition_variable for
 *   coarse tasks (e.g. file chunks, signal batches), while keeping inner parsing and
 *   query loops completely lock-free using thread-local buffers and atomic counters.
 * - `parallel_for(begin, end, fn)` automatically partitions ranges into balanced chunks
 *   and waits until all chunks complete via an atomic completion counter.
 */

#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <functional>
#include <future>
#include <mutex>
#include <queue>
#include <thread>
#include <vector>

namespace wavescope {

class ThreadPool {
public:
    explicit ThreadPool(size_t num_threads = 0);
    ~ThreadPool();

    ThreadPool(const ThreadPool&) = delete;
    ThreadPool& operator=(const ThreadPool&) = delete;

    size_t thread_count() const noexcept { return workers_.size(); }

    template <typename F>
    auto submit(F&& task) -> std::future<decltype(task())> {
        using ReturnT = decltype(task());
        auto pkg = std::make_shared<std::packaged_task<ReturnT()>>(std::forward<F>(task));
        std::future<ReturnT> fut = pkg->get_future();
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (stopping_) {
                return fut;
            }
            tasks_.emplace([pkg]() { (*pkg)(); });
        }
        cv_.notify_one();
        return fut;
    }

    // Executes fn(chunk_begin, chunk_end) across worker threads for [begin, end).
    void parallel_for(size_t begin, size_t end,
                      const std::function<void(size_t, size_t)>& fn,
                      size_t min_grain = 1);

private:
    void worker_loop();

    std::vector<std::thread> workers_;
    std::queue<std::function<void()>> tasks_;
    std::mutex mutex_;
    std::condition_variable cv_;
    bool stopping_ = false;
};

} // namespace wavescope
