#include "wavescope/thread_pool.hpp"

#include <algorithm>

namespace wavescope {

ThreadPool::ThreadPool(size_t num_threads) {
    if (num_threads == 0) {
        num_threads = std::thread::hardware_concurrency();
        if (num_threads == 0) {
            num_threads = 4;
        }
    }
    workers_.reserve(num_threads);
    for (size_t i = 0; i < num_threads; ++i) {
        workers_.emplace_back(&ThreadPool::worker_loop, this);
    }
}

ThreadPool::~ThreadPool() {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        stopping_ = true;
    }
    cv_.notify_all();
    for (auto& w : workers_) {
        if (w.joinable()) {
            w.join();
        }
    }
}

void ThreadPool::worker_loop() {
    while (true) {
        std::function<void()> task;
        {
            std::unique_lock<std::mutex> lock(mutex_);
            cv_.wait(lock, [this]() { return stopping_ || !tasks_.empty(); });
            if (stopping_ && tasks_.empty()) {
                return;
            }
            task = std::move(tasks_.front());
            tasks_.pop();
        }
        task();
    }
}

void ThreadPool::parallel_for(size_t begin, size_t end,
                              const std::function<void(size_t, size_t)>& fn,
                              size_t min_grain) {
    if (begin >= end) {
        return;
    }
    const size_t total = end - begin;
    const size_t n_threads = workers_.size();
    if (n_threads <= 1 || total <= min_grain) {
        fn(begin, end);
        return;
    }

    const size_t max_chunks = std::min(n_threads, (total + min_grain - 1) / min_grain);
    if (max_chunks <= 1) {
        fn(begin, end);
        return;
    }

    const size_t chunk_size = (total + max_chunks - 1) / max_chunks;
    std::vector<std::future<void>> futures;
    futures.reserve(max_chunks - 1);

    size_t cur = begin;
    // Submit first (max_chunks - 1) chunks to pool; run last chunk on caller thread
    // so caller contributes without extra context-switch latency.
    for (size_t i = 0; i + 1 < max_chunks && cur < end; ++i) {
        const size_t c_begin = cur;
        const size_t c_end = std::min(end, cur + chunk_size);
        cur = c_end;
        futures.push_back(submit([&fn, c_begin, c_end]() { fn(c_begin, c_end); }));
    }
    if (cur < end) {
        fn(cur, end);
    }
    for (auto& f : futures) {
        f.get();
    }
}

} // namespace wavescope
