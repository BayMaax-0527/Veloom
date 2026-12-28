import { getServers } from "node:dns";
import { get as httpsGet } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isBenchmarkAddress, webTunnelSource } from "./PublicWebTunnel.js";

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const octets = v4Part.split(".").map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4String(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const kind = isIP(clean);
  if (kind === 4) return isPrivateOrReservedIpv4(clean);
  if (kind === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // Unspecified :: and loopback ::1
    if (allZeroPrefix6 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-compatible ::a.b.c.d
    if (allZeroPrefix6 && (g[6] !== 0 || g[7] !== 0)) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
    }
    // IPv4-mapped ::ffff:a.b.c.d / ::ffff:7f00:1
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
    }
    // IPv4-translated ::ffff:0:a.b.c.d
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
    }
    // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 1) return true;
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
      }
    }
    // 6to4 2002::/16 (embeds IPv4 in g[1], g[2])
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[1]!, g[2]!));
    }
    // Teredo 2001:0000::/32 and documentation 2001:db8::/32
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
    // Unique local fc00::/7
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

// Use only a configured public resolver on this machine, over its
// certificate-checked HTTPS endpoint. Never skip a private/local resolver
// (split-horizon safety) and never choose a new resolver on failure.
const resolverPaths = new Map([
  ["223.5.5.5", "/resolve"],
  ["223.6.6.6", "/resolve"],
  ["1.12.12.12", "/resolve"],
  ["120.53.53.53", "/resolve"],
  ["8.8.8.8", "/resolve"],
  ["8.8.4.4", "/resolve"],
  ["1.1.1.1", "/dns-query"],
  ["1.0.0.1", "/dns-query"],
]);

function selectConfiguredPublicDohResolver(
  servers: readonly string[]
): { server: string; path: string } | null {
  for (const raw of servers) {
    const server = raw.trim().replace(/^\[|\]$/g, "");
    if (!server || isIP(server) === 0 || isPrivateOrReservedIp(server)) {
      return null;
    }
    const path = resolverPaths.get(server);
    if (path) return { server, path };
  }
  return null;
}
const localSuffixes = new Set([
  "internal",
  "local",
  "localhost",
  "invalid",
  "test",
  "example",
  "onion",
  "arpa",
  "lan",
  "home",
  "corp",
  "intranet",
  "localdomain",
  "private",
  "alt",
]);
export function publicWebHostname(host: string) {
  const labels = host.split(".");
  const suffix = labels.at(-1)!;
  return (
    host.length <= 253 &&
    labels.length > 1 &&
    /^[a-z]{2,63}$/i.test(suffix) &&
    !localSuffixes.has(suffix.toLowerCase()) &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

type Address = { address: string };
type RecordData = { name?: unknown; type?: unknown; data?: unknown };
function dnsName(raw: unknown) {
  if (typeof raw !== "string") throw new Error("无效域名");
  const name = raw.toLowerCase().replace(/\.$/, "");
  if (!publicWebHostname(name)) throw new Error("无效域名");
  return name;
}
function checkedAnswers(host: string, data: unknown): Address[] {
  const reply = data as {
    Status?: number;
    TC?: boolean;
    Question?: RecordData | RecordData[];
    Answer?: RecordData[];
  };
  const questions = Array.isArray(reply?.Question) ? reply.Question : [reply?.Question];
  if (
    reply?.Status !== 0 ||
    reply.TC !== false ||
    questions.length !== 1 ||
    questions[0]?.type !== 1 ||
    dnsName(questions[0].name) !== host ||
    !Array.isArray(reply.Answer) ||
    !reply.Answer.length ||
    reply.Answer.length > 64
  )
    throw new Error("DNS 回答与请求不符");
  const aliases = new Map<string, string>();
  const addresses: Address[] = [];
  const owners = new Set<string>();
  for (const record of reply.Answer) {
    const owner = dnsName(record.name);
    if (record.type === 5 && !aliases.has(owner)) {
      aliases.set(owner, dnsName(record.data));
    } else if (
      record.type === 1 &&
      typeof record.data === "string" &&
      isIP(record.data) === 4 &&
      !isPrivateOrReservedIp(record.data)
    ) {
      owners.add(owner);
      addresses.push({ address: record.data });
    } else throw new Error("包含非公网或无效记录");
  }
  let name = host;
  while (aliases.has(name)) {
    const next = aliases.get(name)!;
    aliases.delete(name);
    name = next;
  }
  if (aliases.size || owners.size !== 1 || !owners.has(name)) throw new Error("DNS 别名不匹配");
  return addresses;
}

function queryResolver(url: URL, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpsGet(
      url,
      {
        agent: false,
        rejectUnauthorized: true,
        signal,
        headers: { Accept: "application/dns-json" },
      },
      (res) => {
        // Do not follow redirects, accept compressed payloads or buffer arbitrary bodies.
        if (res.statusCode !== 200 || res.headers["content-encoding"]) {
          res.destroy();
          reject(new Error("DNS 服务未返回有效响应"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 32768) {
            res.destroy(new Error("DNS 响应过大"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on("error", reject);
  });
}

const systemDns = { servers: getServers, query: queryResolver };

export async function verifyPublicWebAddresses(
  url: URL,
  resolved: Address[],
  signal: AbortSignal,
  dns = systemDns
): Promise<Address[]> {
  signal.throwIfAborted();
  // This independent check only returns public records for eligible fake-IP lookups.
  // Their addresses are not necessarily the endpoints used by the local tunnel.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !publicWebHostname(host) ||
    !resolved.length ||
    !resolved.every(({ address }) => isBenchmarkAddress(address))
  )
    return resolved;
  try {
    const selected = selectConfiguredPublicDohResolver(dns.servers());
    if (!selected) throw new Error("未配置支持复核的 DNS");
    const endpoint = new URL(`https://${selected.server}${selected.path}`);
    endpoint.searchParams.set("name", host);
    endpoint.searchParams.set("type", "A");
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    const reply = await dns.query(endpoint, bounded);
    bounded.throwIfAborted();
    return checkedAnswers(host, reply);
  } catch {
    signal.throwIfAborted();
    throw new Error(
      `域名「${host}」仅返回代理虚拟地址，无法通过系统 DNS 核实公网地址，已拒绝访问。请检查代理的域名解析模式，勿关闭内网保护或改用命令绕过。`
    );
  }
}

export interface PublicWebRoute {
  pinnedAddress: string;
  localAddress?: string;
}

export async function pinPublicWebRoute(
  url: URL,
  resolved: Address[],
  signal?: AbortSignal,
  dns = systemDns,
  tunnelSource = webTunnelSource
): Promise<PublicWebRoute> {
  const virtual =
    resolved.length === 1 && isBenchmarkAddress(resolved[0].address) ? resolved[0].address : undefined;
  const checked = signal ? await verifyPublicWebAddresses(url, resolved, signal, dns) : resolved;
  for (const entry of checked) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(
        `出于安全限制，域名「${url.hostname}」解析到内网/保留地址 (${entry.address})，已拒绝访问`
      );
    }
  }
  if (!checked.length) throw new Error("域名未解析出有效地址");
  // A reserved address could only pass the check above after independent
  // verification of every public answer. Never use a virtual IP as a URL.
  if (signal && virtual) {
    const localAddress = await tunnelSource(virtual, signal);
    signal.throwIfAborted();
    if (localAddress) return { pinnedAddress: virtual, localAddress };
  }
  return { pinnedAddress: checked[0].address };
}

// Both web tools use exactly the selected address, including on redirects.
// Binding the source prevents silently moving to another interface if the TUN exits.
export function pinnedWebSocketOptions(url: URL, route: PublicWebRoute) {
  const { pinnedAddress, localAddress } = route;
  const family = isIP(pinnedAddress) === 6 ? 6 : 4;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const lookup: LookupFunction = (_host, options, callback) => {
    if (options.all) callback(null, [{ address: pinnedAddress, family }]);
    else callback(null, pinnedAddress, family);
  };
  return {
    agent: false as const,
    family,
    localAddress,
    lookup,
    ...(url.protocol === "https:"
      ? { rejectUnauthorized: true, ...(!isIP(host) ? { servername: host } : {}) }
      : {}),
  };
}
