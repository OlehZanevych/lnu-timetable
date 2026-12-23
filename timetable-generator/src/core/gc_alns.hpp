// GC-ALNS — an adaptive large neighbourhood search whose operators are built to close вікна.
//
// The second search of this program, beside the portfolio in `search.cpp`; ALGORITHM.md §8 states
// it formally and STUDY.md §10 has the measurements behind every default. Both walk the same `State`
// and return the same thing, so everything around them — the runner, the window, the trajectory
// files, the validator — is indifferent to which of the two produced a timetable.
#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <vector>

#include "search.hpp"

namespace tg {

/// What the workers of one run share. They do **not** share timetables: every worker is an
/// independent run under its own seed and the best of them is returned (ALGORITHM.md §8.7).
struct GcShared {
  const Problem* problem = nullptr;
  const SearchOptions* options = nullptr;
  /// Communities of the class conflict graph, as `search.cpp` builds them for its own ruin selector.
  const std::vector<std::vector<int>>* clusters = nullptr;
  std::chrono::steady_clock::time_point started;
  std::chrono::steady_clock::time_point deadline;
  /// Receives every trajectory row. Called from worker threads; the receiver does the locking.
  std::function<void(const TrajectoryPoint&)> publish;
  /// Set by the first worker to reach a complete timetable with f(σ) = 0: nobody can beat it, so
  /// nobody should go on spending the deanery's hour trying.
  std::atomic<bool> optimumFound{false};
};

struct GcOutcome {
  std::vector<Spot> spots;
  int64_t unplaced = 0;
  int64_t hard = 0;
  double objective = 0;
  WorkerReport report;
};

/// One worker's whole run: construct, search until the deadline, return its best timetable.
GcOutcome runGcAlns(GcShared& shared, int workerId);

}  // namespace tg
