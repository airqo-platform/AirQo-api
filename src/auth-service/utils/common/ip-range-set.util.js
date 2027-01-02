const ipaddr = require("ipaddr.js");

// The first `bits` bits of an address, as a Map key that is the same for every
// address in a range.
const networkKey = (address, bits) => {
  const bytes = address.toByteArray();
  const full = Math.floor(bits / 8);
  const network = bytes.slice(0, full);
  if (bits % 8) network.push(bytes[full] & (0xff00 >> (bits % 8)) & 0xff);
  return network.join(".");
};

/**
 * Tells whether an IP address is in any of many ranges, with the same answers
 * as ip-range-check. That library reads every range again for each address,
 * which blocks the service when there are thousands. Here each range is read
 * once, when added, and a check is one lookup per range size in use.
 */
class IpRangeSet {
  constructor() {
    this.networks = { ipv4: new Map(), ipv6: new Map() };
  }

  /** Adds "10.0.0.0/8" or a single address. Anything else is ignored. */
  add(range) {
    try {
      let address;
      let bits;
      if (range.includes("/")) {
        [address, bits] = ipaddr.parseCIDR(range);
      } else {
        address = ipaddr.process(range);
        bits = address.toByteArray().length * 8;
      }
      const sizes = this.networks[address.kind()];
      if (!sizes.has(bits)) sizes.set(bits, new Set());
      sizes.get(bits).add(networkKey(address, bits));
    } catch (_) {
      // Not an IP range, so no address can be in it.
    }
  }

  has(ip) {
    let address;
    try {
      address = ipaddr.process(ip);
    } catch (_) {
      return false;
    }
    for (const [bits, networks] of this.networks[address.kind()]) {
      if (networks.has(networkKey(address, bits))) return true;
    }
    return false;
  }
}

module.exports = { IpRangeSet };
