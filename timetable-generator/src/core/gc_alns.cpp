// GC-ALNS. See gc_alns.hpp for where it stands and ALGORITHM.md §8 for the method itself.
//
// Shape of it, in one paragraph. Construct greedily; then lift a few dozen classes out, put them
// back greedily, and accept the result by simulated annealing whose temperature is a function of the
// *spent share of the budget* — so a ten-second run and an hour-long one both finish cold. There is
// no escape ladder, no kick, no restart and no exchange between workers: with a schedule that knows
// when the run ends, nothing is left for them to do. That frame is worth about three quarters of the
// gain over the portfolio (STUDY.md §10.4). The rest comes from four components that all attack one defect, the
// вікно:
//
//   · gap pricing      — the insertion scan charges an idle bell what the *squared* objective would
//                        charge for it right now, not what it costs in β;
//   · block shift      — a contiguous run of classes slides one bell into the gap beside it, and
//                        whoever it lands on is lifted and re-inserted;
//   · one-day closure  — the ruin set is one person's whole day plus the days of everyone they meet;
//   · two-day closure  — the same over two of that person's days, so a class can change day.
//
// The two-day closure is the one of the four whose effect shows on its own. A gap in one lecturer's
// Tuesday is usually held open by the groups in front of that lecturer, whose own Tuesdays are packed
// against other lecturers; lifting any one of them alone puts every class back where it was.
#include "gc_alns.hpp"

#include <algorithm>
#include <cmath>
#include <cstdlib>

#include "hungarian.hpp"
#include "rng.hpp"

namespace tg {
namespace {

using Clock = std::chrono::steady_clock;

// Scan-ordering prices, not the acceptance test's λ: a placement that double-books somebody is never
// preferred to one that merely leaves a gap, and an impossible journey sits between the two.
constexpr double kClashPrice = 1e9;
constexpr double kTravelPrice = 1e7;
constexpr double kInfeasible = 1e18;
// Once a scan holds a placement cheaper than this, one with any clash at all has lost: the clash price
// is far above every gap price, so there is no need to count how many clashes it has.
constexpr double kClashLoses = 0.5 * kClashPrice;

// The longest break between two consecutive classes that still leaves them one block, in minutes.
// The bells of a grid are 10–20 minutes apart and the large breaks are shorter than 40.
constexpr int kBlockBreak = 40;

enum GcOp : int { kGcRuin = 0, kGcRepack, kGcKopt, kGcShift, kGcOpCount };
const char* const kGcOpNames[kGcOpCount] = {"ruin", "repack", "kopt", "shift"};

enum GcSelector : int {
  kSelUniform = 0, kSelRelated, kSelBucket, kSelCommunity, kSelGapBuckets, kSelDayClosure,
  kSelTwoDayClosure, kSelRescue, kSelCount
};
const char* const kSelNames[kSelCount] = {"ruin:uniform", "ruin:related", "ruin:bucket",
                                          "ruin:community", "ruin:gap", "ruin:day-closure",
                                          "ruin:two-day-closure", "ruin:rescue"};

class GcWorker {
 public:
  GcWorker(GcShared& sh, int id)
      : sh_(sh), p_(*sh.problem), o_(*sh.options), id_(id), st_(p_),
        rng_(o_.seed + static_cast<uint64_t>(id) * 7919ULL) {
    for (int k = 0; k < kGcOpCount; ++k) ops_[k].name = kGcOpNames[k];
    for (int k = 0; k < kSelCount; ++k) sels_[k].name = kSelNames[k];
    active_[kGcRuin] = true;
    active_[kGcRepack] = o_.useRepack;
    active_[kGcKopt] = o_.useKopt;
    active_[kGcShift] = o_.gcShift;
    buildPeople();
    const double n = static_cast<double>(p_.movable.size());
    ruinMin_ = std::max(2, o_.gcRuinMin);
    ruinMax_ = std::max(ruinMin_ + 1, static_cast<int>(std::lround(o_.gcRuinScale * std::sqrt(n))));
    for (int i : p_.movable) {
      const Gene& g = p_.genes[static_cast<size_t>(i)];
      if (g.slotCount == 0 || g.roomCount == 0) ++hopeless_;
    }
  }

  GcOutcome run();

 private:
  // ── who a class involves ─────────────────────────────────────────────────
  //
  // `people_` lists, per class, its lecturers and groups that have *another* class somewhere in the
  // problem. Someone with a single class can neither clash nor have a gap, so counting them would
  // only make the class look harder to place, and drawing them would waste a closure on an empty day.
  void buildPeople() {
    const size_t V = p_.genes.size();
    std::vector<int32_t> load(static_cast<size_t>(p_.nLecturers + p_.nGroups), 0);
    const auto each = [&](const Gene& g, auto&& f) {
      for (int k = 0; k < g.lecCount; ++k) f(st_.personOfLecturer(p_.lecPool[static_cast<size_t>(g.lecFrom + k)]));
      for (int k = 0; k < g.grpCount; ++k) f(st_.personOfGroup(p_.grpPool[static_cast<size_t>(g.grpFrom + k)]));
    };
    for (const Gene& g : p_.genes) each(g, [&](int e) { ++load[static_cast<size_t>(e)]; });
    peopleFrom_.assign(V + 1, 0);
    for (size_t i = 0; i < V; ++i) {
      each(p_.genes[i], [&](int e) { if (load[static_cast<size_t>(e)] > 1) people_.push_back(e); });
      peopleFrom_[i + 1] = static_cast<int32_t>(people_.size());
    }
  }
  const int32_t* peopleBegin(int i) const { return people_.data() + peopleFrom_[static_cast<size_t>(i)]; }
  const int32_t* peopleEnd(int i) const { return people_.data() + peopleFrom_[static_cast<size_t>(i) + 1]; }
  int peopleCount(int i) const { return peopleFrom_[static_cast<size_t>(i) + 1] - peopleFrom_[static_cast<size_t>(i)]; }

  // ── the candidate journal ────────────────────────────────────────────────
  void lift(int i) { jr_.emplace_back(i, st_.spotOf(i)); st_.placeRaw(i, -1, -1, st_.gene(i).parity, -1); }
  void moveTo(int i, int day, int ti, int par, int room) {
    jr_.emplace_back(i, st_.spotOf(i));
    st_.placeRaw(i, day, ti, par, room);
  }
  void rollback() {
    for (auto it = jr_.rbegin(); it != jr_.rend(); ++it) st_.placeRaw(it->first, it->second);
    st_.flush();
    jr_.clear();
  }
  /// Where the class stood when this candidate began — the first time it was journalled.
  const Spot* originOf(int i) const {
    for (const auto& j : jr_) if (j.first == i) return &j.second;
    return nullptr;
  }

  double cost() const {
    return st_.surrogate() + lambda_ * (static_cast<double>(st_.hard()) + 8.0 * st_.unplacedMovable());
  }

  // ── scoring ──────────────────────────────────────────────────────────────
  void priceGaps();
  double peopleScore(int i, int day, int par, const Mask& mask, double best) const;
  int travelAt(int i, int day, int ti, int par, const Mask& mask, int room) const;
  bool peopleCapOk(int i, int day, int par) const;
  bool roomAllowed(int i, int day, int ti, int par, int room) const;
  double roomScore(int i, int day, int par, const Mask& mask, int room, double best) const {
    if (room < 0) return 0;
    const BucketStat& s = st_.roomStat(room, day);
    if (!((inWeek(static_cast<uint8_t>(par), 1) && mask.intersects(s.occNum)) ||
          (inWeek(static_cast<uint8_t>(par), 2) && mask.intersects(s.occDen)))) return 0;
    if (best < kClashLoses) return kInfeasible;
    return kClashPrice * st_.roomClashesAt(i, day, mask, par, room);
  }
  bool scan(int i, bool wide, Spot& out);
  bool insertBest(int i);

  bool hasSlot(const Gene& g, int slot) const {
    const int* a = p_.slotsOf(g);
    return std::binary_search(a, a + g.slotCount, slot);
  }
  bool hasRoom(const Gene& g, int room) const {
    if (g.anyRoom) return room >= 0 && room < p_.nRooms && p_.isFacultyRoom[static_cast<size_t>(room)];
    const int* a = p_.roomsOf(g);
    return std::binary_search(a, a + g.roomCount, room);
  }

  // ── search ───────────────────────────────────────────────────────────────
  void construct();
  void refreshLists();
  int pick();
  int pickWarm() {
    return warm_.empty() ? pick() : warm_[static_cast<size_t>(rng_.belowI(static_cast<int>(warm_.size())))];
  }
  int pickPerson(int i) { const int n = peopleCount(i); return n == 0 ? -1 : peopleBegin(i)[rng_.belowI(n)]; }
  template <class T> void shuffle(std::vector<T>& v) {
    for (size_t k = v.size(); k > 1; --k) std::swap(v[k - 1], v[static_cast<size_t>(rng_.belowI(static_cast<int>(k)))]);
  }
  bool selectVictims(int selector, int size, std::vector<int>& out);
  bool selectClosure(bool twoDays, int size, std::vector<int>& out);
  bool selectRescue(int size, std::vector<int>& out);
  bool legal(const std::vector<int>& members) const;
  void recreate(std::vector<int>& victims);
  void refinePairs(const std::vector<int>& members, int rounds);
  bool opRuin();
  bool opRepack();
  bool opKopt();
  bool opShift();

  bool noteIncumbent();
  void publish(const char* phase);

  GcShared& sh_;
  const Problem& p_;
  const SearchOptions& o_;
  int id_;
  State st_;
  Rng rng_;

  std::vector<int32_t> people_;
  std::vector<int32_t> peopleFrom_;
  int ruinMin_ = 3, ruinMax_ = 4;
  int hopeless_ = 0;

  mutable Gene probe_;

  double lambda_ = 1e6;
  double t0_ = 1, temperature_ = 1;
  double priceLec_ = 1, priceGrp_ = 4, priceMix_ = 0;

  std::vector<std::pair<int, Spot>> jr_;
  std::vector<int> victims_, own_, others_, lifted_, unplacedList_;
  std::vector<int> hot_, warm_;
  std::vector<Spot> held_;
  std::vector<double> matrix_;
  std::vector<int> assign_;

  std::vector<Spot> bestSpots_;
  Counters bestCounters_;
  int64_t bestUnplaced_ = 0, bestHard_ = 0;
  double bestObjective_ = 0, bestSurrogate_ = 0;
  bool haveBest_ = false;

  bool active_[kGcOpCount]{};
  double weight_[kGcOpCount] = {1, 1, 1, 1};
  double segReward_[kGcOpCount]{};
  int64_t segDraws_[kGcOpCount]{};
  int64_t segApplied_ = 0;
  int lastSelector_ = -1;
  int64_t candidates_ = 0;
  OperatorReport ops_[kGcOpCount];
  OperatorReport sels_[kSelCount];
};

// ── scoring ─────────────────────────────────────────────────────────────────

/// Gap pricing. f(σ) squares its counters, so one more idle bell costs β·((Π+½)² − Π²) = β·(Π+¼) per
/// half — the more windows there are of a kind, the dearer the next one — while the constant weights
/// `State::windowCostOfAdding` uses are that slope at Π = 0 whatever Π is. With forty group windows
/// against two hundred lecturer ones the constants say a group's gap is worth four of a lecturer's
/// and the objective says less than one. Both prices share a unit, so only their ratio matters to the
/// scan; the unit keeps them far below the clash price.
void GcWorker::priceGaps() {
  const Weights& w = st_.weights();
  if (!o_.gcPricing) {
    priceLec_ = 1.0;
    priceGrp_ = w.groupWindows / std::max(1e-9, w.lecturerWindows);
    return;
  }
  const Counters& c = st_.counters();
  const double unit = std::max(1e-9, w.lecturerWindows * 0.5);
  priceLec_ = w.lecturerWindows * (static_cast<double>(c.lecWinHalves) + 0.5) / unit;
  priceGrp_ = w.groupWindows * (static_cast<double>(c.grpWinHalves) + 0.5) / unit;
  if (o_.gcPriceMixed) priceMix_ = w.mixedOnlineDays * (static_cast<double>(c.mixedHalves) + 0.5) / unit;
}

/// The room-independent half of a candidate's score: clashes with its people, and the change in their
/// idle bells at the current prices. Negative when the class fills a gap that is there already. `best` is
/// what the scan already holds.
double GcWorker::peopleScore(int i, int day, int par, const Mask& mask, double best) const {
  double clashes = 0, gaps = 0;
  const bool w1 = inWeek(static_cast<uint8_t>(par), 1), w2 = inWeek(static_cast<uint8_t>(par), 2);
  // The kind of class that would mix this one's day: bit 1 (in a place) for an online class, bit 0
  // (online) for any other — in each week's pair of bits.
  const int foe = st_.gene(i).placeKind == kPlaceOnline ? 2 : 1;
  for (const int32_t* e = peopleBegin(i); e != peopleEnd(i); ++e) {
    const BucketStat& s = st_.personStat(*e, day);
    if (priceMix_ > 0 && s.kinds != 0 && st_.personIsGroup(*e)) {
      if (w1 && !s.mixNum && (s.kinds & foe)) gaps += 0.5 * priceMix_;
      if (w2 && !s.mixDen && (s.kinds & (foe << 2))) gaps += 0.5 * priceMix_;
    }
    // A class that clashes with this one lies in the occupancy of a week they share, so an empty
    // intersection settles the question without walking the bucket. Exact, because the statistics are
    // flushed before every scan.
    if ((w1 && mask.intersects(s.occNum)) || (w2 && mask.intersects(s.occDen))) {
      if (best < kClashLoses) return kInfeasible;
      for (int32_t j : st_.personBucket(*e, day)) {
        if (j == i) continue;
        const Gene& o = st_.gene(j);
        if (weeksOverlap(static_cast<uint8_t>(par), o.parity) && mask.intersects(o.mask)) clashes += 1;
      }
    }
    int delta = 0;
    if (w1) delta += st_.windowsOf(s.occNum | mask) - s.winNum;
    if (w2) delta += st_.windowsOf(s.occDen | mask) - s.winDen;
    gaps += 0.5 * delta * (st_.personIsGroup(*e) ? priceGrp_ : priceLec_);
  }
  return kClashPrice * clashes + gaps;
}

int GcWorker::travelAt(int i, int day, int ti, int par, const Mask& mask, int room) const {
  if (!p_.travelKnown) return 0;
  // Only the four fields `journeyMinutes` reads: copying the whole gene for every candidate room was a
  // tenth of the run.
  const Gene& g = st_.gene(i);
  Gene& self = probe_;
  self.placeKind = g.placeKind;
  self.abstractRoom = g.abstractRoom;
  self.homeBuilding = g.homeBuilding;
  self.building = p_.buildingFor(self, room);
  const int start = p_.times[static_cast<size_t>(ti)].startMinutes;
  const int end = start + g.durationMinutes;
  int bad = 0;
  for (const int32_t* e = peopleBegin(i); e != peopleEnd(i); ++e) {
    for (int32_t j : st_.personBucket(*e, day)) {
      if (j == i) continue;
      const Gene& o = st_.gene(j);
      if (!weeksOverlap(static_cast<uint8_t>(par), o.parity) || mask.intersects(o.mask)) continue;
      const bool first = start <= o.start;
      const int need = first ? p_.journeyMinutes(self, o) : p_.journeyMinutes(o, self);
      if (need > 0 && (first ? o.start - end : start - o.end) < need) ++bad;
    }
  }
  return bad;
}

/// MAX_CLASSES_PER_DAY for the class's own people — the half of `State::placementAllowed` that does
/// not depend on the room or the bell, hoisted out of both loops.
bool GcWorker::peopleCapOk(int i, int day, int par) const {
  const Gene& g = st_.gene(i);
  const auto fits = [&](int person, int cap) {
    if (cap < 0) return true;
    int num = inWeek(static_cast<uint8_t>(par), 1) ? 1 : 0;
    int den = inWeek(static_cast<uint8_t>(par), 2) ? 1 : 0;
    for (int32_t j : st_.personBucket(person, day)) {
      if (j == i) continue;
      const uint8_t pj = st_.gene(j).parity;
      num += inWeek(pj, 1) ? 1 : 0;
      den += inWeek(pj, 2) ? 1 : 0;
    }
    return num <= cap && den <= cap;
  };
  for (int k = 0; k < g.lecCount; ++k) {
    const int l = p_.lecPool[static_cast<size_t>(g.lecFrom + k)];
    if (!fits(st_.personOfLecturer(l), p_.lecturerRules[static_cast<size_t>(l) * kDayStride + static_cast<size_t>(day)].maxPerDay)) return false;
  }
  for (int k = 0; k < g.grpCount; ++k) {
    const int gr = p_.grpPool[static_cast<size_t>(g.grpFrom + k)];
    if (!fits(st_.personOfGroup(gr), p_.groupRules[static_cast<size_t>(gr) * kDayStride + static_cast<size_t>(day)].maxPerDay)) return false;
  }
  return true;
}

bool GcWorker::roomAllowed(int i, int day, int ti, int par, int room) const {
  if (room < 0) return true;
  const DayRules& r = p_.roomRules[static_cast<size_t>(room) * kDayStride + static_cast<size_t>(day)];
  if (r.trivial()) return true;
  const int start = p_.times[static_cast<size_t>(ti)].startMinutes;
  if (!r.allows(start, start + st_.gene(i).durationMinutes)) return false;
  if (r.maxPerDay < 0) return true;
  return st_.placementAllowed(i, day, ti, par, room);
}

/// The best placement of a lifted class: every (day, bell, week) of its domain against every room of
/// it — or a random `roomSample` of them where the domain is the whole faculty, unless `wide`.
///
/// Unlike the portfolio's scan it does not stop at the first placement costing nothing. A placement
/// that *fills* a gap costs less than nothing, and stopping early is how such a one gets passed over.
bool GcWorker::scan(int i, bool wide, Spot& out) {
  const Gene& g = st_.gene(i);
  if (g.slotCount == 0 || g.roomCount == 0) return false;
  const int* slots = p_.slotsOf(g);
  const int* rooms = p_.roomsOf(g);
  const int take = (wide || g.roomCount <= o_.roomScanFullBelow) ? g.roomCount : std::min(g.roomCount, o_.roomSample);
  const int offset = rng_.belowI(g.roomCount);
  const int first = rng_.belowI(g.slotCount);

  double best = 1e300;
  bool found = false;
  int capDay = -1, capPar = -1;
  bool capOk = false;
  for (int k = 0; k < g.slotCount; ++k) {
    const int s = slots[(first + k) % g.slotCount];
    const int day = slotDay(s), ti = slotTime(s), par = slotParity(s);
    if (day != capDay || par != capPar) {
      capDay = day;
      capPar = par;
      capOk = peopleCapOk(i, day, par);
    }
    if (!capOk) continue;
    const Mask mask = p_.maskAt(ti, g.durSlot);
    const double base = peopleScore(i, day, par, mask, best);
    if (base >= best) continue;
    for (int m = 0; m < take; ++m) {
      const int room = rooms[(offset + m) % g.roomCount];
      double score = base + roomScore(i, day, par, mask, room, best);
      if (score >= best) continue;
      if (!roomAllowed(i, day, ti, par, room)) continue;
      score += kTravelPrice * travelAt(i, day, ti, par, mask, room);
      if (score >= best) continue;
      best = score;
      out = Spot{day, ti, room, static_cast<uint8_t>(par)};
      found = true;
      if (score <= base) break;   // no other room of this bell can do better
    }
  }
  return found;
}

bool GcWorker::insertBest(int i) {
  priceGaps();
  Spot s;
  if (!scan(i, false, s) && !scan(i, true, s)) return false;
  st_.placeRaw(i, s);
  st_.flush();
  return true;
}

// ── construction and targeting ──────────────────────────────────────────────

void GcWorker::construct() {
  std::vector<int> order = p_.movable;
  if (!o_.keepExisting) {
    for (int i : order) st_.placeRaw(i, -1, -1, st_.gene(i).parity, -1);
    st_.flush();
  }
  // Shuffled, then sorted stably by a coarse key: "most constrained first" with thousands of ties
  // broken differently by every worker.
  shuffle(order);
  std::stable_sort(order.begin(), order.end(), [this](int a, int b) {
    const Gene& ga = st_.gene(a);
    const Gene& gb = st_.gene(b);
    const int64_t da = static_cast<int64_t>(ga.slotCount) * ga.roomCount;
    const int64_t db = static_cast<int64_t>(gb.slotCount) * gb.roomCount;
    if (da != db) return da < db;
    return peopleCount(a) > peopleCount(b);
  });
  for (int i : order) if (st_.gene(i).day < 0) insertBest(i);
}

void GcWorker::refreshLists() {
  if (st_.hard() > 0) st_.collectHot(hot_); else hot_.clear();
  st_.collectWarm(warm_);
  unplacedList_.clear();
  if (st_.unplacedMovable() > hopeless_) {
    for (int i : p_.movable) {
      const Gene& g = st_.gene(i);
      if (g.day < 0 && g.slotCount > 0 && g.roomCount > 0) unplacedList_.push_back(i);
    }
  }
}

int GcWorker::pick() {
  const std::vector<int>& list = st_.hard() > 0 ? hot_ : warm_;
  if (!list.empty() && rng_.chance(o_.hotShare)) return list[static_cast<size_t>(rng_.belowI(static_cast<int>(list.size())))];
  return p_.movable[static_cast<size_t>(rng_.belowI(static_cast<int>(p_.movable.size())))];
}

// ── ruin selectors ──────────────────────────────────────────────────────────

/// The closure of a person's gap: every movable class of that person on the seed's day — and, for the
/// two-day form, on another day they are taught — together with the classes everyone else in those
/// rooms has on the same day or days, sampled down to the ruin size. The person's own classes always
/// go in first: they are what has to move, and the others are what is holding them.
bool GcWorker::selectClosure(bool twoDays, int size, std::vector<int>& out) {
  out.clear();
  const int seed = pickWarm();
  const int day = st_.gene(seed).day;
  if (day < 0) return false;
  const int e = pickPerson(seed);
  if (e < 0) { out.push_back(seed); return true; }

  int days[2] = {day, day};
  int nDays = 1;
  if (twoDays) {
    int other[kDayStride];
    int n = 0;
    for (int d : p_.days) if (d != day && !st_.personBucket(e, d).empty()) other[n++] = d;
    if (n > 0) { days[1] = other[rng_.belowI(n)]; nDays = 2; }
  }
  own_.clear();
  others_.clear();
  for (int q = 0; q < nDays; ++q) {
    for (int32_t m : st_.personBucket(e, days[q])) {
      if (st_.gene(m).movable) own_.push_back(m);
      for (const int32_t* f = peopleBegin(m); f != peopleEnd(m); ++f) {
        if (*f == e) continue;
        for (int32_t x : st_.personBucket(*f, days[q])) if (st_.gene(x).movable) others_.push_back(x);
      }
    }
  }
  std::sort(others_.begin(), others_.end());
  others_.erase(std::unique(others_.begin(), others_.end()), others_.end());
  shuffle(others_);
  shuffle(own_);
  if (static_cast<int>(own_.size()) > size) own_.resize(static_cast<size_t>(size));
  out = own_;
  std::sort(own_.begin(), own_.end());
  for (int x : others_) {
    if (static_cast<int>(out.size()) >= size) break;
    if (!std::binary_search(own_.begin(), own_.end(), x)) out.push_back(x);
  }
  return !out.empty();
}

/// While a class has no place at all: that class, and what its people have on one day of its domain.
/// A day held at MAX_CLASSES_PER_DAY admits nothing until something leaves it, and no operator that
/// lifts only *placed* classes would ever offer the unplaced one the room it made.
bool GcWorker::selectRescue(int size, std::vector<int>& out) {
  out.clear();
  others_.clear();
  for (int i : unplacedList_) if (st_.gene(i).day < 0) others_.push_back(i);
  if (others_.empty()) return false;
  const int u = others_[static_cast<size_t>(rng_.belowI(static_cast<int>(others_.size())))];
  const Gene& g = st_.gene(u);
  const int day = slotDay(p_.slotsOf(g)[rng_.belowI(g.slotCount)]);
  others_.clear();
  for (const int32_t* f = peopleBegin(u); f != peopleEnd(u); ++f) {
    for (int32_t x : st_.personBucket(*f, day)) if (st_.gene(x).movable) others_.push_back(x);
  }
  std::sort(others_.begin(), others_.end());
  others_.erase(std::unique(others_.begin(), others_.end()), others_.end());
  shuffle(others_);
  out.push_back(u);
  for (int x : others_) {
    if (static_cast<int>(out.size()) >= std::max(size, 2)) break;
    out.push_back(x);
  }
  return true;
}

bool GcWorker::selectVictims(int selector, int size, std::vector<int>& out) {
  out.clear();
  const auto takeBucket = [&](int e, int d) {
    for (int32_t m : st_.personBucket(e, d)) if (st_.gene(m).movable) out.push_back(m);
  };
  switch (selector) {
    case kSelUniform:
      for (int k = 0; k < size; ++k) out.push_back(p_.movable[static_cast<size_t>(rng_.belowI(static_cast<int>(p_.movable.size())))]);
      break;
    case kSelRelated: {
      const int seed = pick();
      out.push_back(seed);
      for (const int32_t* e = peopleBegin(seed); e != peopleEnd(seed); ++e) for (int d : p_.days) takeBucket(*e, d);
      break;
    }
    case kSelBucket: {
      const int seed = pick();
      const int day = st_.gene(seed).day;
      const int e = pickPerson(seed);
      if (day < 0) return false;
      if (e < 0) { out.push_back(seed); break; }
      takeBucket(e, day);
      break;
    }
    case kSelCommunity: {
      if (!sh_.clusters || sh_.clusters->empty()) return false;
      const auto& c = (*sh_.clusters)[static_cast<size_t>(rng_.belowI(static_cast<int>(sh_.clusters->size())))];
      if (static_cast<int>(c.size()) > 4 * size) {
        // A community can be a third of the faculty; draw from it rather than copy it.
        for (int k = 0; k < size; ++k) out.push_back(c[static_cast<size_t>(rng_.belowI(static_cast<int>(c.size())))]);
      } else {
        out = c;
      }
      break;
    }
    case kSelDayClosure: return selectClosure(false, size, out);
    case kSelTwoDayClosure: return selectClosure(true, size, out);
    case kSelGapBuckets:
    default: {
      const int seed = pickWarm();
      const int day = st_.gene(seed).day;
      if (day < 0) return false;
      for (const int32_t* e = peopleBegin(seed); e != peopleEnd(seed); ++e) {
        const BucketStat& s = st_.personStat(*e, day);
        if (s.winNum || s.winDen) takeBucket(*e, day);
      }
      break;
    }
  }
  std::sort(out.begin(), out.end());
  out.erase(std::unique(out.begin(), out.end()), out.end());
  if (static_cast<int>(out.size()) > size) {
    shuffle(out);
    out.resize(static_cast<size_t>(size));
  }
  return !out.empty();
}

// ── recreate ────────────────────────────────────────────────────────────────

/// Every rule that is not a clash, asked again of a finished set. `MAX_CLASSES_PER_DAY` is a property
/// of a set of placements: k classes that each passed can break it together. An unplaced class breaks
/// nothing — it is paid for in `cost()`, eight times a hard violation.
bool GcWorker::legal(const std::vector<int>& members) const {
  for (int i : members) {
    const Gene& g = st_.gene(i);
    if (g.day >= 0 && !st_.placementAllowed(i, g.day, g.timeIdx, g.parity, g.room)) return false;
  }
  return true;
}

/// Puts the lifted classes back one at a time, the class with most people first — it has the fewest
/// bells everyone is free at — except that a class which came in unplaced goes before all of them.
void GcWorker::recreate(std::vector<int>& victims) {
  shuffle(victims);
  std::stable_sort(victims.begin(), victims.end(), [this](int a, int b) { return peopleCount(a) > peopleCount(b); });
  if (st_.unplacedMovable() > static_cast<int>(victims.size()) || !unplacedList_.empty()) {
    std::stable_partition(victims.begin(), victims.end(), [this](int v) {
      const Spot* s = originOf(v);
      return s && s->day < 0;
    });
  }
  for (int v : victims) {
    if (insertBest(v)) continue;
    // Nothing admissible is left for it. Back where it was: a class silently dropped lowers every Π.
    if (const Spot* s = originOf(v)) { st_.placeRaw(v, *s); st_.flush(); }
  }
}

/// Exact pairwise exchanges under the true surrogate, over at most 48 pairs — past a few dozen the
/// repair is worth less than the draws it takes from the other operators.
void GcWorker::refinePairs(const std::vector<int>& members, int rounds) {
  int budget = 48;
  std::vector<int> pair(2);
  for (int r = 0; r < rounds && budget > 0; ++r) {
    bool changed = false;
    for (size_t a = 0; a < members.size() && budget > 0; ++a) {
      for (size_t b = a + 1; b < members.size() && budget > 0; ++b) {
        --budget;
        const int x = members[a], y = members[b];
        const Spot sx = st_.spotOf(x), sy = st_.spotOf(y);
        if (sx.day < 0 || sy.day < 0) continue;
        const Gene& gx = st_.gene(x);
        const Gene& gy = st_.gene(y);
        if (!hasSlot(gx, packSlot(sy.day, sy.timeIdx, sy.parity)) || !hasRoom(gx, sy.room)) continue;
        if (!hasSlot(gy, packSlot(sx.day, sx.timeIdx, sx.parity)) || !hasRoom(gy, sx.room)) continue;
        const double before = cost();
        st_.placeRaw(x, sy);
        st_.placeRaw(y, sx);
        st_.flush();
        pair[0] = x;
        pair[1] = y;
        if (cost() < before - 1e-9 && legal(pair)) {
          jr_.emplace_back(x, sx);
          jr_.emplace_back(y, sy);
          changed = true;
        } else {
          st_.placeRaw(x, sx);
          st_.placeRaw(y, sy);
          st_.flush();
        }
      }
    }
    if (!changed) break;
  }
}

// ── operators ───────────────────────────────────────────────────────────────

bool GcWorker::opRuin() {
  const int size = ruinMin_ + rng_.belowI(ruinMax_ - ruinMin_ + 1);
  lastSelector_ = -1;
  bool ok = false;
  if (!unplacedList_.empty() && o_.gcRescue > 0 && rng_.chance(o_.gcRescue)) {
    lastSelector_ = kSelRescue;
    ok = selectRescue(size, victims_);
  }
  if (!ok) {
    if (o_.gcTwoDay > 0 && rng_.chance(o_.gcTwoDay)) {
      lastSelector_ = kSelTwoDayClosure;
    } else {
      static constexpr int kAll[6] = {kSelUniform, kSelRelated, kSelBucket, kSelGapBuckets, kSelDayClosure, kSelCommunity};
      static constexpr int kNoDay[5] = {kSelUniform, kSelRelated, kSelBucket, kSelGapBuckets, kSelCommunity};
      const bool community = sh_.clusters && !sh_.clusters->empty();
      lastSelector_ = o_.gcDayClosure ? kAll[rng_.belowI(community ? 6 : 5)] : kNoDay[rng_.belowI(community ? 5 : 4)];
    }
    ok = selectVictims(lastSelector_, size, victims_);
  }
  if (!ok) return false;
  for (int v : victims_) lift(v);
  st_.flush();
  recreate(victims_);
  return legal(victims_);
}

bool GcWorker::opRepack() {
  if (!selectVictims(kSelBucket, 16, victims_)) return false;
  for (int v : victims_) lift(v);
  st_.flush();
  recreate(victims_);
  refinePairs(victims_, 1);
  return legal(victims_);
}

/// Which permutation of the placements these classes hold between them is best? With all of them
/// lifted the cost of each (class, placement) pair reads independently, so it is an assignment
/// problem, solved exactly; the coupling the relaxation ignored is repaired by `refinePairs`.
bool GcWorker::opKopt() {
  const bool community = sh_.clusters && !sh_.clusters->empty() && rng_.chance(0.35);
  if (!selectVictims(community ? kSelCommunity : kSelGapBuckets, std::max(2, o_.koptK), victims_)) return false;
  const int k = static_cast<int>(victims_.size());
  if (k < 2) return false;
  held_.clear();
  for (int v : victims_) {
    const Spot s = st_.spotOf(v);
    if (s.day < 0) return false;
    held_.push_back(s);
  }
  for (int v : victims_) lift(v);
  st_.flush();
  priceGaps();
  matrix_.assign(static_cast<size_t>(k) * static_cast<size_t>(k), kInfeasible);
  for (int r = 0; r < k; ++r) {
    const int i = victims_[static_cast<size_t>(r)];
    const Gene& g = st_.gene(i);
    for (int q = 0; q < k; ++q) {
      const Spot& s = held_[static_cast<size_t>(q)];
      if (!hasSlot(g, packSlot(s.day, s.timeIdx, s.parity)) || !hasRoom(g, s.room)) continue;
      if (!st_.placementAllowed(i, s.day, s.timeIdx, s.parity, s.room)) continue;
      const Mask mask = p_.maskAt(s.timeIdx, g.durSlot);
      matrix_[static_cast<size_t>(r) * static_cast<size_t>(k) + static_cast<size_t>(q)] =
          peopleScore(i, s.day, s.parity, mask, kInfeasible) + roomScore(i, s.day, s.parity, mask, s.room, kInfeasible) +
          kTravelPrice * travelAt(i, s.day, s.timeIdx, s.parity, mask, s.room);
    }
  }
  hungarian(matrix_, k, assign_);
  bool identity = true;
  for (int r = 0; r < k; ++r) {
    const int q = assign_[static_cast<size_t>(r)];
    if (q < 0 || matrix_[static_cast<size_t>(r) * static_cast<size_t>(k) + static_cast<size_t>(q)] >= kInfeasible) return false;
    identity = identity && q == r;
  }
  // Putting everybody back costs exactly zero, is always accepted, and would be most of what this
  // operator did.
  if (identity) return false;
  for (int r = 0; r < k; ++r) st_.placeRaw(victims_[static_cast<size_t>(r)], held_[static_cast<size_t>(assign_[static_cast<size_t>(r)])]);
  st_.flush();
  if (!legal(victims_)) return false;
  refinePairs(victims_, 3);
  return true;
}

/// Slides the block of classes on one side of a gap one bell towards it, then repairs what it hit.
///
/// Moving the single class next to a gap only moves the gap to its other side. Closing one means
/// moving everything between it and the edge of the day, which no single-class neighbourhood
/// proposes and which `winfix` in the portfolio — one class, from the far side — does not either.
bool GcWorker::opShift() {
  const std::vector<int>& src = warm_.empty() ? hot_ : warm_;
  if (src.empty()) return false;
  const int seed = src[static_cast<size_t>(rng_.belowI(static_cast<int>(src.size())))];
  const int day = st_.gene(seed).day;
  if (day < 0) return false;
  // one of the seed's people who has a gap that day
  int e = -1, seen = 0;
  for (const int32_t* f = peopleBegin(seed); f != peopleEnd(seed); ++f) {
    const BucketStat& s = st_.personStat(*f, day);
    if ((s.winNum || s.winDen) && rng_.belowI(++seen) == 0) e = *f;
  }
  if (e < 0) return false;
  int week = 1 + rng_.belowI(2);
  Mask holes = st_.holesOf(State::personBucketId(e, day), week);
  if (holes.empty()) { week = 3 - week; holes = st_.holesOf(State::personBucketId(e, day), week); }
  if (holes.empty()) return false;
  int skip = rng_.belowI(holes.popcount());
  int tick = holes.lowest();
  for (;; ++tick) if (holes.testBit(tick) && skip-- == 0) break;
  const int gap = p_.ticks[static_cast<size_t>(tick)];

  const bool earlier = rng_.chance(0.5);   // the block after the gap moves earlier, or the one before it later
  own_.clear();
  for (int32_t m : st_.personBucket(e, day)) if (inWeek(st_.gene(m).parity, week)) own_.push_back(m);
  std::sort(own_.begin(), own_.end(), [this](int a, int b) {
    return std::make_pair(st_.gene(a).start, a) < std::make_pair(st_.gene(b).start, b);
  });
  if (!earlier) std::reverse(own_.begin(), own_.end());
  // The contiguous block nearest the gap, cut at the first class this run may not move.
  victims_.clear();
  int edge = -1;
  for (int m : own_) {
    const Gene& g = st_.gene(m);
    if (earlier ? g.start < gap : g.start >= gap) continue;
    if (edge >= 0 && (earlier ? g.start > edge + kBlockBreak : g.end + kBlockBreak < edge)) break;
    if (!g.movable) break;
    victims_.push_back(m);
    edge = earlier ? g.end : g.start;
  }
  if (victims_.empty()) return false;

  bool moved = false;
  for (int m : victims_) {
    const Gene& g = st_.gene(m);
    // the neighbouring bell of the class's *own* domain — the two grids of bells do not line up
    int to = -1, toStart = 0;
    const int* slots = p_.slotsOf(g);
    for (int k = 0; k < g.slotCount; ++k) {
      const int s = slots[k];
      if (slotDay(s) != day || slotParity(s) != g.parity) continue;
      const int start = p_.times[static_cast<size_t>(slotTime(s))].startMinutes;
      if (earlier ? (start < g.start && (to < 0 || start > toStart)) : (start > g.start && (to < 0 || start < toStart))) {
        to = slotTime(s);
        toStart = start;
      }
    }
    if (to < 0) break;
    int room = g.room;
    if (!st_.placementAllowed(m, day, to, g.parity, room)) {
      if (room < 0) break;
      const int* rooms = p_.roomsOf(g);
      int found = -2;
      for (int k = 0; k < std::min(g.roomCount, 12) && found == -2; ++k) {
        const int r = rooms[rng_.belowI(g.roomCount)];
        if (st_.placementAllowed(m, day, to, g.parity, r)) found = r;
      }
      if (found == -2) break;
      room = found;
    }
    moveTo(m, day, to, g.parity, room);
    moved = true;
  }
  if (!moved) return false;
  st_.flush();

  // Whoever the block now sits on is lifted and re-inserted: one level of ejection.
  own_.clear();
  for (const auto& j : jr_) own_.push_back(j.first);
  std::sort(own_.begin(), own_.end());
  lifted_.clear();
  for (int m : own_) {
    const Gene& g = st_.gene(m);
    const auto collect = [&](const std::vector<int32_t>& bucket) {
      for (int32_t x : bucket) {
        const Gene& o = st_.gene(x);
        if (x == m || !o.movable || !weeksOverlap(g.parity, o.parity) || !g.mask.intersects(o.mask)) continue;
        if (!std::binary_search(own_.begin(), own_.end(), x)) lifted_.push_back(x);
      }
    };
    for (const int32_t* f = peopleBegin(m); f != peopleEnd(m); ++f) collect(st_.personBucket(*f, day));
    if (g.room >= 0) collect(st_.roomBucket(g.room, day));
  }
  std::sort(lifted_.begin(), lifted_.end());
  lifted_.erase(std::unique(lifted_.begin(), lifted_.end()), lifted_.end());
  if (!lifted_.empty()) {
    for (int v : lifted_) lift(v);
    st_.flush();
    recreate(lifted_);
  }
  return legal(own_) && legal(lifted_);
}

// ── the incumbent and the log ───────────────────────────────────────────────

bool GcWorker::noteIncumbent() {
  const int64_t un = st_.unplacedMovable(), h = st_.hard();
  if (haveBest_ && (un > bestUnplaced_ || (un == bestUnplaced_ && h > bestHard_))) return false;
  const double obj = st_.objective();
  if (haveBest_ && un == bestUnplaced_ && h == bestHard_ && obj >= bestObjective_) return false;
  haveBest_ = true;
  bestUnplaced_ = un;
  bestHard_ = h;
  bestObjective_ = obj;
  bestSurrogate_ = st_.surrogate();
  bestCounters_ = st_.counters();
  st_.snapshotInto(bestSpots_);
  return true;
}

void GcWorker::publish(const char* phase) {
  const Counters& c = bestCounters_;
  const auto half = [](int64_t v) { return static_cast<int64_t>(std::llround(static_cast<double>(v) / 2.0)); };
  TrajectoryPoint pt;
  pt.seconds = std::chrono::duration<double>(Clock::now() - sh_.started).count();
  pt.worker = id_;
  pt.moves = candidates_;
  pt.hard = bestHard_;
  pt.objective = bestObjective_;
  pt.surrogate = bestSurrogate_;
  pt.lecConflicts = c.lecConflicts;
  pt.grpConflicts = c.grpConflicts;
  pt.roomConflicts = c.roomConflicts;
  pt.grpTravel = c.grpTravel;
  pt.lecTravel = c.lecTravel;
  pt.absOverflow = c.absOverflow;
  pt.lecWindows = half(c.lecWinHalves);
  pt.grpWindows = half(c.grpWinHalves);
  pt.mixedDays = half(c.mixedHalves);
  pt.soft = pt.lecWindows + pt.grpWindows + pt.mixedDays;
  pt.phase = phase;
  if (sh_.publish) sh_.publish(pt);
}

// ── the loop ────────────────────────────────────────────────────────────────

GcOutcome GcWorker::run() {
  construct();
  st_.rebuild();
  noteIncumbent();
  if (!p_.movable.empty()) {
    const double s0 = std::max(1.0, st_.surrogate());
    lambda_ = o_.hardWeight > 0 ? o_.hardWeight : std::max(1e6, 0.02 * s0);
    t0_ = temperature_ = o_.gcT0 * s0;
    refreshLists();
    publish("start");

    const auto begun = Clock::now();
    const double total = std::max(1e-3, std::chrono::duration<double>(sh_.deadline - begun).count());
    auto lastPublish = begun;
    int64_t draws = 0, listAge = 0;
    double current = cost();
    while (true) {
      if (st_.hard() == 0 && st_.unplacedMovable() == hopeless_ && st_.surrogate() <= 0) {
        sh_.optimumFound.store(true, std::memory_order_relaxed);
        break;
      }
      if ((draws++ & 63) == 0) {
        const auto now = Clock::now();
        if (now >= sh_.deadline || sh_.optimumFound.load(std::memory_order_relaxed)) break;
        if (o_.stopFlag && o_.stopFlag->load(std::memory_order_relaxed)) break;
        // The temperature is a function of how much of the budget is gone, not of how many candidates
        // have been tried: whatever the machine, the size and the budget, the run ends cold.
        const double spent = std::chrono::duration<double>(now - begun).count() / total;
        temperature_ = t0_ * std::pow(o_.gcCooling, std::min(1.0, spent));
        if (now - lastPublish >= std::chrono::milliseconds(o_.logEveryMs)) {
          publish(bestHard_ > 0 ? "repair" : "windows");
          lastPublish = now;
        }
      }

      double sum = 0;
      for (int k = 0; k < kGcOpCount; ++k) if (active_[k]) sum += weight_[k];
      double roll = rng_.unit() * sum;
      int op = kGcRuin;
      for (int k = 0; k < kGcOpCount; ++k) {
        if (!active_[k]) continue;
        op = k;
        roll -= weight_[k];
        if (roll <= 0) break;
      }
      ++segDraws_[op];
      jr_.clear();
      bool applied = false;
      switch (op) {
        case kGcRuin: applied = opRuin(); break;
        case kGcRepack: applied = opRepack(); break;
        case kGcKopt: applied = opKopt(); break;
        default: applied = opShift(); break;
      }
      if (!applied) { rollback(); continue; }

      ++candidates_;
      OperatorReport& rep = ops_[op];
      OperatorReport* sel = op == kGcRuin && lastSelector_ >= 0 ? &sels_[lastSelector_] : nullptr;
      ++rep.uses;
      if (sel) ++sel->uses;
      const double after = cost();
      const double d = after - current;
      if (d <= 0 || (d < 40 * temperature_ && rng_.unit() < std::exp(-d / temperature_))) {
        jr_.clear();
        ++rep.accepted;
        if (sel) ++sel->accepted;
        double credit = 0.3;
        if (d < -1e-9) {
          credit = 1.5;
          ++rep.improved;
          rep.gain -= d;
          if (sel) { ++sel->improved; sel->gain -= d; }
        }
        current = after;
        if (noteIncumbent()) credit = 4.0;
        segReward_[op] += credit;
      } else {
        rollback();
      }

      // Credit per *draw*, not per unit of work or of time: ALGORITHM.md §8.6.
      if (++segApplied_ >= 4000) {
        for (int k = 0; k < kGcOpCount; ++k) {
          const double rate = segReward_[k] / static_cast<double>(std::max<int64_t>(1, segDraws_[k]));
          weight_[k] = std::clamp(0.95 * weight_[k] + 0.05 * (1.0 + 300.0 * rate), 0.05, 40.0);
          segReward_[k] = 0;
          segDraws_[k] = 0;
        }
        segApplied_ = 0;
      }
      if (++listAge >= o_.hotRefresh) { refreshLists(); listAge = 0; }
    }
  }
  publish("end");

  GcOutcome out;
  out.spots = bestSpots_;
  out.unplaced = bestUnplaced_;
  out.hard = bestHard_;
  out.objective = bestObjective_;
  out.report.worker = id_;
  out.report.moves = candidates_;
  out.report.hard = bestHard_;
  out.report.objective = bestObjective_;
  for (int k = 0; k < kGcOpCount; ++k) if (active_[k]) out.report.operators.push_back(ops_[k]);
  for (int k = 0; k < kSelCount; ++k) if (sels_[k].uses > 0) out.report.operators.push_back(sels_[k]);
  return out;
}

}  // namespace

GcOutcome runGcAlns(GcShared& shared, int workerId) { return GcWorker(shared, workerId).run(); }

}  // namespace tg
