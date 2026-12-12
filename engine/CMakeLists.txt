cmake_minimum_required(VERSION 3.16)
project(wavescope_engine VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(WAVESCOPE_ENABLE_TSAN "Build with ThreadSanitizer instrumentation" OFF)

find_package(Threads REQUIRED)

add_library(wavescope_lib STATIC
    src/thread_pool.cpp
    src/parser.cpp
    src/pyramid.cpp
    src/query.cpp
    src/generator.cpp
    src/bench.cpp
)

target_include_directories(wavescope_lib
    PUBLIC
        ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_link_libraries(wavescope_lib
    PUBLIC
        Threads::Threads
)

if(MSVC)
    target_compile_options(wavescope_lib PRIVATE /W4 /permissive-)
else()
    target_compile_options(wavescope_lib PRIVATE -Wall -Wextra -Wpedantic)
endif()

if(WAVESCOPE_ENABLE_TSAN AND NOT MSVC)
    target_compile_options(wavescope_lib PUBLIC -fsanitize=thread -g -O1 -fno-omit-frame-pointer)
    target_link_options(wavescope_lib PUBLIC -fsanitize=thread)
endif()

add_executable(wavescope src/main.cpp)
target_link_libraries(wavescope PRIVATE wavescope_lib)
if(NOT MSVC)
    target_compile_options(wavescope PRIVATE -Wall -Wextra -Wpedantic)
endif()

enable_testing()
add_executable(wavescope_tests tests/test_wavescope.cpp)
target_link_libraries(wavescope_tests PRIVATE wavescope_lib)
if(NOT MSVC)
    target_compile_options(wavescope_tests PRIVATE -Wall -Wextra -Wpedantic)
endif()
add_test(NAME wavescope_unit_tests COMMAND wavescope_tests)

# Dedicated ThreadSanitizer executable target when requested on non-MSVC platforms
if(NOT MSVC)
    add_executable(wavescope_tests_tsan
        tests/test_wavescope.cpp
        src/thread_pool.cpp
        src/parser.cpp
        src/pyramid.cpp
        src/query.cpp
        src/generator.cpp
        src/bench.cpp
    )
    target_include_directories(wavescope_tests_tsan PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/include)
    target_link_libraries(wavescope_tests_tsan PRIVATE Threads::Threads)
    target_compile_options(wavescope_tests_tsan PRIVATE -Wall -Wextra -Wpedantic -fsanitize=thread -g -O1 -fno-omit-frame-pointer)
    target_link_options(wavescope_tests_tsan PRIVATE -fsanitize=thread)
endif()
