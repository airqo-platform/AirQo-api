require("module-alias/register");
const { expect } = require("chai");
const rangeCheck = require("ip-range-check");
const { IpRangeSet } = require("@utils/common/ip-range-set.util");

const setOf = (ranges) => {
  const set = new IpRangeSet();
  ranges.forEach((range) => set.add(range));
  return set;
};

describe("IpRangeSet", () => {
  it("finds addresses in ranges of any size, and single addresses", () => {
    const set = setOf(["10.0.0.0/8", "41.75.176.0/20", "3.4.5.6", "2001:db8::/33"]);
    for (const ip of ["10.255.0.1", "41.75.191.255", "3.4.5.6", "2001:db8:7fff::1", "::ffff:10.1.1.1"]) {
      expect(set.has(ip), ip).to.equal(true);
    }
    for (const ip of ["11.0.0.1", "41.75.192.0", "3.4.5.7", "2001:db8:8000::1", "not an ip", undefined]) {
      expect(set.has(ip), String(ip)).to.equal(false);
    }
  });

  it("ignores anything that isn't a range", () => {
    const set = setOf(["", "x/8", "10.0.0.0/33", "10.0.0.0/", null, undefined, 5, {}]);
    expect(set.has("10.0.0.1")).to.equal(false);
    expect(set.has("::1")).to.equal(false);
    expect(new IpRangeSet().has("10.0.0.1")).to.equal(false);
  });

  it("gives the same answers as ip-range-check", () => {
    // Repeatable numbers, over few enough networks for plenty of matches.
    let seed = 7;
    const next = (n) => (seed = (seed * 16807) % 2147483647) % n;
    const v4 = () => `${next(4) + 1}.${next(4) * 64}.${next(256)}.${next(256)}`;
    const v6 = () => `2001:db8:${next(4).toString(16)}:${next(65536).toString(16)}::${next(9)}`;
    const mapped = () => `::ffff:${v4()}`;
    const ips = Array.from({ length: 300 }, (_, i) => [v4, v6, mapped][i % 3]());
    let matches = 0;
    for (let round = 0; round < 40; round++) {
      const ranges = [
        `${v4()}/${next(33)}`, `${v4()}/${next(20) + 12}`, v4(), `${v6()}/${next(129)}`, v6(), mapped(),
        `${mapped()}/${next(33) + 96}`, ips[next(300)], "0.0.0.0/33",
      ].slice(next(9));
      const set = setOf(ranges);
      for (const ip of ips) {
        const expected = rangeCheck(ip, ranges);
        if (expected) matches++;
        expect(set.has(ip), `${ip} in ${ranges}`).to.equal(expected);
      }
    }
    expect(matches).to.be.within(500, 11500);
  });
});
