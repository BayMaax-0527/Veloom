import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

export function isBenchmarkAddress(address: string): boolean {
  return isIP(address) === 4 && /^198\.(18|19)\./.test(address);
}

// A UDP connect asks the kernel to select a route. No datagram is sent.
async function routeSource(destination: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const socket = createSocket("udp4");
  try {
    socket.connect(443, destination);
    await once(socket, "connect", { signal });
    return socket.address().address;
  } finally {
    socket.close();
  }
}

const system = {
  interfaces: networkInterfaces,
  routeSource,
  // A real DNS answer cannot exist under .invalid. Use a fixed, non-user name
  // to detect DNS synthesis without consuming a new mapping on every request.
  control: () => lookup("veloom-tun.invalid.", { all: true, verbatim: true }),
};

// A benchmark IP alone never grants access. Require a point-to-point interface,
// DNS synthesis and a kernel route through that same interface for both mappings.
export async function webTunnelSource(
  destination: string,
  signal: AbortSignal,
  environment = system
): Promise<string | undefined> {
  signal.throwIfAborted();
  if (!isBenchmarkAddress(destination)) return;
  try {
    const sources = new Set<string>();
    const local = new BlockList();
    for (const entry of Object.values(environment.interfaces()).flat()) {
      if (!entry || !isBenchmarkAddress(entry.address)) continue;
      local.addAddress(entry.address);
      if (entry.internal || !entry.cidr) continue;
      const prefix = Number(entry.cidr.split("/")[1]);
      if (prefix < 30 || prefix > 32 || !Number.isInteger(prefix)) continue;
      // Exclude the tunnel's own address, gateway and peer addresses.
      local.addSubnet(entry.address, 30);
      sources.add(entry.address);
    }
    if (!sources.size || local.check(destination)) return;
    const [control, ...others] = await environment.control();
    signal.throwIfAborted();
    if (
      !control ||
      others.length ||
      !isBenchmarkAddress(control.address) ||
      control.address === destination ||
      local.check(control.address)
    )
      return;
    const source = await environment.routeSource(destination, signal);
    if (!source || !sources.has(source)) return;
    const controlSource = await environment.routeSource(control.address, signal);
    signal.throwIfAborted();
    if (controlSource === source) return source;
  } catch {
    // Unsupported environments keep the verified public address.
    signal.throwIfAborted();
  }
  return;
}
