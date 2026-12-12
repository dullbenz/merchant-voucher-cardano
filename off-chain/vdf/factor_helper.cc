// Off-chain hints only. No IO beyond stdin (decimal candidates) and stdout.
// All factors must still pass the unmodified Aiken proper-factor branch.
#include <algorithm>
#include <gmpxx.h>
#include <iostream>
#include <string>
#include <vector>
using Z = mpz_class;
using namespace std;
static const int max_prime = 550000;
static vector<int> primes;
static void sieve() {
  vector<bool> composite(max_prime + 1);
  for (int p = 2; p <= max_prime; p++) {
    if (composite[p])
      continue;
    primes.push_back(p);
    if (p <= max_prime / p)
      for (int q = p * p; q <= max_prime; q += p)
        composite[q] = true;
  }
}
static Z lcm_bound(int B) {
  Z x = 1;
  for (int p : primes) {
    if (p > B)
      break;
    int q = p;
    while (q <= B / p)
      q *= p;
    x *= q;
  }
  return x;
}
static Z gcd_n(const Z &x, const Z &n) {
  Z g;
  mpz_gcd(g.get_mpz_t(), x.get_mpz_t(), n.get_mpz_t());
  return g;
}
static bool good(const Z &g, const Z &n) {
  return g > 1 && g < n && n % g == 0;
}
// M is lcm(1..B). Stage two groups prime offsets from multiples
// of D. Montgomery points with opposite signs share one X:Z value.
struct Plan {
  int B, hi, D;
  Z M;
  vector<vector<int>> groups;
  Plan(int b, int high, int d, bool pm = false)
      : B(b), hi(high), D(d), M(lcm_bound(b)) {
    groups.resize(hi / D + 2);
    for (int p : primes) {
      if (p <= B)
        continue;
      if (p > hi)
        break;
      int k = (p + (pm ? D - 1 : D / 2)) / D;
      groups[k].push_back(abs(k * D - p));
    }
    for (auto &g : groups) {
      sort(g.begin(), g.end());
      g.erase(unique(g.begin(), g.end()), g.end());
    }
  }
};
static Z pm1_extra(const Plan &pl, const Z &n, const Z &a) {
  vector<Z> baby(pl.D + 1);
  baby[0] = 1;
  for (int j = 1; j <= pl.D; j++)
    baby[j] = baby[j - 1] * a % n;
  Z giant = 1, batch = 1;
  for (size_t k = 1; k < pl.groups.size(); k++) {
    giant = giant * baby.back() % n;
    for (int d : pl.groups[k])
      batch = batch * (giant - baby[d]) % n;
    if (k % 16 == 0 || k + 1 == pl.groups.size()) {
      Z g = gcd_n(n, batch);
      if (g != 1)
        return g;
      batch = 1;
    }
  }
  return 1;
}
struct Point {
  Z x, z;
};
static Z ecm(const Plan &pl, const Z &n, int sigma, bool second, int &phase) {
  phase = 1;
  Z u = sigma * sigma - 5, v = 4 * sigma;
  Point base{u * u * u % n, v * v * v % n};
  Z den = 16 * base.x * v % n, inv;
  if (!mpz_invert(inv.get_mpz_t(), den.get_mpz_t(), n.get_mpz_t()))
    return gcd_n(n, den);
  Z d = v - u;
  Z a24 = (d * d * d * (3 * u + v) * inv) % n;
  auto dbl = [&](const Point &p) -> Point {
    Z a = p.x + p.z, b = p.x - p.z;
    a = a * a % n;
    b = b * b % n;
    Z c = a - b;
    return Point{a * b % n, c * (b + a24 * c % n) % n};
  };
  auto add = [&](const Point &p, const Point &q, const Point &delta) -> Point {
    Z a = (p.x + p.z) * (q.x - q.z) % n, b = (p.x - p.z) * (q.x + q.z) % n;
    Z s = a + b, t = a - b;
    return Point{delta.z * (s * s % n) % n, delta.x * (t * t % n) % n};
  };
  // Stage one computes [M]base. Every unsuccessful test returns
  // to the original MR hint unless another curve gives a divisor.
  Point p = base, q = dbl(base);
  for (int i = int(mpz_sizeinbase(pl.M.get_mpz_t(), 2)) - 2; i >= 0; i--) {
    Point s = add(p, q, base);
    if (mpz_tstbit(pl.M.get_mpz_t(), i)) {
      q = dbl(q);
      p = std::move(s);
    } else {
      p = dbl(p);
      q = std::move(s);
    }
  }
  Z g = gcd_n(n, p.z);
  if (!second || g != 1)
    return g;
  // For p = k*D +/- j in (B, hi], compare [k*D]P with [j]P.
  // Batched gcd may be trivial. Only proper divisors are accepted.
  phase = 2;
  vector<Point> baby(pl.D + 1);
  baby[1] = p;
  baby[2] = dbl(p);
  for (int i = 3; i <= pl.D; i++)
    baby[i] = add(baby[i - 1], p, baby[i - 2]);
  Point step = baby.back(), prev = step, cur = dbl(step);
  Z batch = 1;
  for (size_t k = 1; k < pl.groups.size(); k++) {
    if (k >= 3) {
      Point next = add(cur, step, prev);
      prev = std::move(cur);
      cur = std::move(next);
    }
    const auto &giant = k == 1 ? step : cur;
    for (int j : pl.groups[k]) {
      const auto &b = baby[j];
      batch = batch * ((giant.x * b.z - giant.z * b.x) % n) % n;
    }
    if (k % 32 == 0 || k + 1 == pl.groups.size()) {
      g = gcd_n(n, batch);
      if (g != 1)
        return g;
      batch = 1;
    }
  }
  return 1;
}
int main(int argc, char **argv) {
  if (argc != 2)
    return 2;
  int mode = stoi(argv[1]);
  if (mode < 1 || mode > 5)
    return 2;
  sieve();
  // Modes 1 and 2 only use stage one. Mode 3 adds stage two.
  // Mode 4 adds sigma 14..21. Mode 5 is the larger cost comparison.
  vector<Plan> plans;
  for (int b : {1000, 3000, 5000, 11000})
    plans.emplace_back(b, b * 50, b < 4000 ? 210 : 630);
  Plan pm(25000, 500000, 840, true);
  Z M1 = lcm_bound(1000), M2 = lcm_bound(10000) / M1, M3 = pm.M / (M1 * M2);
  Z n;
  while (cin >> n) {
    if (n <= 3 || mpz_sizeinbase(n.get_mpz_t(), 2) > 1024 ||
        mpz_even_p(n.get_mpz_t()))
      return 3;
    auto solve = [&]() -> pair<Z, string> {
      Z a = 2;
      for (auto m : {&M1, &M2, &M3}) {
        mpz_powm(a.get_mpz_t(), a.get_mpz_t(), m->get_mpz_t(), n.get_mpz_t());
        Z g = gcd_n(n, a - 1);
        if (good(g, n))
          return {g, "pm1"};
      }
      if (mode >= 3) {
        Z g = pm1_extra(pm, n, a);
        if (good(g, n))
          return {g, "pm1-extra"};
      }
      int end = mode == 1 ? 5 : mode <= 3 ? 13 : mode == 4 ? 21 : 29;
      for (int sigma = 6; sigma <= end; sigma++) {
        const Plan &pl = plans[sigma < 10   ? 0
                               : sigma < 14 ? 1
                               : sigma < 22 ? 2
                                            : 3];
        int phase = 1;
        Z g = ecm(pl, n, sigma, mode >= 3, phase);
        if (good(g, n))
          return {g, "ecm-" + to_string(pl.B) + "-" + to_string(sigma) + "-" +
                         to_string(phase)};
      }
      return {0, "mr"};
    };
    auto r = solve();
    if (r.first > 0 && n / r.first < r.first)
      r.first = n / r.first;
    cout << r.first << " " << r.second << endl;
  }
  return cin.eof() ? 0 : 4;
}
