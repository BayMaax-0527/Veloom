import type { LookupOptions } from "node:dns";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

// The browser guest and download are simulated. Resolve only their fixture
// host locally so a system proxy's synthetic addresses don't change the case.
export function mockPublicHost(t: TestContext, host: string) {
  const lookup = dns.lookup;
  const mock = t.mock.method(dns, "lookup", async (name: string, options: LookupOptions) => {
    if (name !== host) return lookup(name, options);
    const address = { address: "93.184.216.34", family: 4 };
    return options?.all ? [address] : address;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}
