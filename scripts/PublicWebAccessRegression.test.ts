import test from "node:test";
import assert from "node:assert/strict";
import { webTunnelSource } from "../apps/desktop/src/PublicWebTunnel.js";
import {
  pinPublicWebRoute,
  pinnedWebSocketOptions,
  verifyPublicWebAddresses,
  isPrivateOrReservedIp,
} from "../apps/desktop/src/PublicWebDns.js";
import { resolveSafePublicHttpTarget } from "../apps/desktop/src/WorkspaceToolsExtra.js";
import { validateSearchEndpointTarget } from "../apps/desktop/src/WebSearchHttp.js";
import { taskAuthorization } from "../apps/desktop/src/TaskAuthorization.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";

const url = new URL("https://www.example.com/doc?token=not-for-dns");
const virtual = [{ address: "198.18.5.158" }, { address: "198.19.0.2" }];
const answer = { name: "edge.example.com.", type: 1, data: "93.184.216.34" };
const alias = { name: "www.example.com.", type: 5, data: answer.name };
const response = { Status: 0, TC: false, Question: { name: alias.name, type: 1 }, Answer: [alias, answer] };
const signal = new AbortController().signal;

test("TUN: verify only the domain with the system primary resolver, never accept virtual IP literals", async () => {
  let calls = 0;
  const dns = {
    servers: () => ["223.5.5.5"],
    query: async (endpoint: URL, bounded: AbortSignal) => {
      calls++;
      assert.equal(endpoint.href, "https://223.5.5.5/resolve?name=www.example.com&type=A");
      assert.notEqual(bounded, signal);
      return response;
    },
  };
  assert.deepEqual(await verifyPublicWebAddresses(url, virtual, signal, dns), [{ address: answer.data }]);
  assert.equal(calls, 1);
  for (const target of [
    "http://www.example.com",
    "https://www.example.com:8443",
    "https://user@www.example.com",
    "https://198.18.5.158",
    "https://printer",
    "https://server.local",
    "https://example.internal",
    "https://a.invalid",
    "https://name.home.arpa",
  ]) {
    assert.equal(await verifyPublicWebAddresses(new URL(target), virtual, signal, dns), virtual);
  }
  for (const address of ["127.0.0.1", "93.184.216.34", "169.254.169.254", "::1"]) {
    const mixed = [...virtual, { address }];
    assert.equal(await verifyPublicWebAddresses(url, mixed, signal, dns), mixed);
    await assert.rejects(
      resolveSafePublicHttpTarget(url.href, async () => mixed, false, signal),
      /拒绝/
    );
    await assert.rejects(
      validateSearchEndpointTarget(url.href, { lookupImpl: async () => mixed }, signal),
      /拒绝/
    );
  }
  await assert.rejects(
    verifyPublicWebAddresses(url, virtual, signal, { ...dns, servers: () => ["127.0.0.1", "223.5.5.5"] }),
    /拒绝/
  );
  await assert.rejects(
    verifyPublicWebAddresses(url, virtual, signal, { ...dns, servers: () => ["192.168.1.1", "223.5.5.5"] }),
    /拒绝/
  );
  await assert.rejects(
    verifyPublicWebAddresses(url, virtual, signal, { ...dns, servers: () => ["198.18.0.2", "223.5.5.5"] }),
    /拒绝/
  );
  await assert.rejects(
    verifyPublicWebAddresses(url, virtual, signal, {
      ...dns,
      servers: () => ["114.114.114.114", "127.0.0.1", "223.5.5.5"],
    }),
    /拒绝/
  );
  // Leading public non-DoH resolvers (e.g. 114.114.114.114) may advance to a configured public DoH resolver
  let multiPublicQueries = 0;
  const multiPublicDns = {
    servers: () => ["114.114.114.114", "223.5.5.5", "1.1.1.1"],
    query: async (endpoint: URL) => {
      multiPublicQueries++;
      assert.equal(endpoint.href, "https://223.5.5.5/resolve?name=www.example.com&type=A");
      return response;
    },
  };
  assert.deepEqual(await verifyPublicWebAddresses(url, virtual, signal, multiPublicDns), [
    { address: answer.data },
  ]);
  assert.equal(multiPublicQueries, 1);
  // Never switch to another configured resolver after a DoH query failure
  let failedQueries = 0;
  await assert.rejects(
    verifyPublicWebAddresses(url, virtual, signal, {
      servers: () => ["114.114.114.114", "223.5.5.5", "1.1.1.1"],
      query: async () => {
        failedQueries++;
        throw new Error("boom");
      },
    }),
    /拒绝/
  );
  assert.equal(failedQueries, 1);
  // DNSPod public DoH IP endpoints are supported as configured public resolvers
  let dnspodEndpoint = "";
  assert.deepEqual(
    await verifyPublicWebAddresses(url, virtual, signal, {
      servers: () => ["119.29.29.29", "1.12.12.12"],
      query: async (endpoint: URL) => {
        dnspodEndpoint = endpoint.href;
        return response;
      },
    }),
    [{ address: answer.data }]
  );
  assert.equal(dnspodEndpoint, "https://1.12.12.12/resolve?name=www.example.com&type=A");
  await assert.rejects(verifyPublicWebAddresses(url, virtual, AbortSignal.abort(), dns), /abort/i);
  assert.equal(calls, 1);
  for (const { address } of virtual) {
    assert.ok(isPrivateOrReservedIp(address));
    await assert.rejects(resolveSafePublicHttpTarget("https://" + address, undefined, false, signal), /拒绝/);
    await assert.rejects(validateSearchEndpointTarget("https://" + address, {}, signal), /拒绝/);
  }
  await assert.rejects(
    resolveSafePublicHttpTarget(url.href, async () => virtual, true, signal),
    /拒绝/
  );
  await assert.rejects(
    validateSearchEndpointTarget(url.href, { isCustomEndpoint: true, proxyActive: true }, signal),
    /代理/
  );
});

test("TUN: reject forged, truncated, unbound, mixed, reserved and cyclic DNS answers", async () => {
  const valid = { ...response, Question: [response.Question] };
  const verify = (data: unknown) =>
    verifyPublicWebAddresses(url, virtual, signal, { servers: () => ["1.1.1.1"], query: async () => data });
  assert.deepEqual(await verify(valid), [{ address: answer.data }]);
  for (const changed of [
    { Status: 3 },
    { TC: true },
    { Question: { name: "other.com", type: 1 } },
    { Question: [response.Question, response.Question] },
    { Answer: [] },
    { Answer: [answer] },
    { Answer: [alias, answer, { ...alias, name: answer.name, data: alias.name }] },
    { Answer: [alias, answer, { ...answer, name: "other.example.com" }] },
    ...[
      "198.18.0.1",
      "10.0.0.1",
      "0.0.0.0",
      "127.0.0.1",
      "169.254.169.254",
      "192.168.0.1",
      "100.64.0.1",
      "198.51.100.1",
      "203.0.113.2",
      "::1",
      "junk",
    ].map((data) => ({ Answer: [alias, answer, { ...answer, data }] })),
  ])
    await assert.rejects(verify({ ...valid, ...changed }), /拒绝/);
});

test("TUN: a verified public record is a safety check, not the target of a confirmed tunnel", async () => {
  const source = "198.18.0.1";
  const mapping = [virtual[0]];
  const dns = { servers: () => ["223.5.5.5"], query: async () => response };
  const route = await pinPublicWebRoute(url, mapping, signal, dns, async (address) => {
    assert.equal(address, mapping[0].address);
    return source;
  });
  assert.deepEqual(route, { pinnedAddress: mapping[0].address, localAddress: source });
  const options = pinnedWebSocketOptions(url, route);
  assert.equal(options.agent, false);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.servername, url.hostname);
  assert.equal(options.localAddress, source);
  options.lookup(url.hostname, { all: true }, (error, addresses) => {
    assert.ifError(error);
    assert.deepEqual(addresses, [{ ...mapping[0], family: 4 }]);
  });
  options.lookup(url.hostname, {}, (error, address, family) => {
    assert.ifError(error);
    assert.equal(address, mapping[0].address);
    assert.equal(family, 4);
  });
  const direct = { pinnedAddress: answer.data };
  assert.deepEqual(await pinPublicWebRoute(url, mapping, signal, dns, async () => undefined), direct);
  const unexpected = async () => assert.fail("must not use a virtual route");
  assert.deepEqual(await pinPublicWebRoute(url, virtual, signal, dns, unexpected), direct);
  assert.deepEqual(
    await pinPublicWebRoute(
      url,
      [{ address: answer.data }],
      signal,
      { ...dns, query: unexpected },
      unexpected
    ),
    direct
  );
  for (const target of [
    "http://www.example.com",
    "https://www.example.com:8443",
    "https://printer.local",
    "https://198.18.0.1",
  ])
    await assert.rejects(pinPublicWebRoute(new URL(target), mapping, signal, dns, unexpected), /拒绝/);
  await assert.rejects(pinPublicWebRoute(url, mapping, undefined, dns, unexpected), /拒绝/);
  await assert.rejects(
    pinPublicWebRoute(url, [...mapping, { address: "127.0.0.1" }], signal, dns, unexpected),
    /拒绝/
  );
  await assert.rejects(
    pinPublicWebRoute(
      url,
      mapping,
      signal,
      {
        ...dns,
        query: async () => ({ ...response, Answer: [alias, answer, { ...answer, data: "169.254.169.254" }] }),
      },
      unexpected
    ),
    /拒绝/
  );
  const controller = new AbortController();
  await assert.rejects(
    pinPublicWebRoute(url, mapping, controller.signal, dns, async () => {
      controller.abort();
      return source;
    }),
    /abort/i
  );
});

test("TUN: require synthetic DNS and matching OS routes, exclude interface and peer addresses", async () => {
  const source = "198.18.0.1";
  const destination = virtual[0].address;
  const nic = {
    address: source,
    netmask: "255.255.255.252",
    mac: "00:00:00:00:00:00",
    family: "IPv4" as const,
    internal: false,
    cidr: source + "/30",
  };
  const control = { address: "198.18.0.17", family: 4 };
  const system = {
    interfaces: () => ({ utun4: [nic] }),
    control: async () => [control],
    routeSource: async () => source,
  };
  assert.equal(await webTunnelSource(destination, signal, system), source);
  for (const address of [
    source,
    "198.18.0.0",
    "198.18.0.2",
    "198.18.0.3",
    control.address,
    "192.168.1.1",
    answer.data,
    "::1",
  ])
    assert.equal(await webTunnelSource(address, signal, system), undefined, address);
  for (const invalid of [
    { ...system, interfaces: () => ({}) },
    { ...system, interfaces: () => ({ en0: [{ ...nic, cidr: source + "/16" }] }) },
    { ...system, interfaces: () => ({ utun4: [{ ...nic, internal: true }] }) },
    { ...system, interfaces: () => ({ utun4: [nic], en0: [{ ...nic, address: destination, cidr: null }] }) },
    { ...system, control: async () => [] },
    { ...system, control: async () => [control, { address: answer.data, family: 4 }] },
    { ...system, control: async () => [{ address: answer.data, family: 4 }] },
    {
      ...system,
      control: async () => {
        throw new Error("ENOTFOUND");
      },
    },
    { ...system, routeSource: async () => "192.168.0.10" },
    { ...system, routeSource: async (address: string) => (address === destination ? source : "198.18.12.1") },
  ])
    assert.equal(await webTunnelSource(destination, signal, invalid), undefined);
  await assert.rejects(webTunnelSource(destination, AbortSignal.abort(), system), /abort/i);
});

import { createTaskReviewer, parseTaskReview } from "../apps/desktop/src/TaskAutoReview.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

for (const preset of ["ask", "assist", "full"] as const) {
  test("web_fetch, search and revocation independent of page wording: " + preset, async () => {
    const cards: string[] = [];
    let current = true;
    const access = { providerId: "api:demo", modelId: "m", preset };
    const settings = {
      access,
      policy: DEFAULT_PERMISSION_POLICY,
      root: process.cwd(),
      current: () => current,
      ask: async (p: { permKey: string; onceOnly?: boolean }) => {
        assert.equal(p.onceOnly, true);
        cards.push(p.permKey);
        return false;
      },
    };
    const { authorize } = taskAuthorization(settings);
    const page = (page: string, key = page) => ({
      page,
      permKey: key,
      kind: "read",
      summary: page,
      title: "page",
    });
    const search = (searchQuery: string) => ({
      searchQuery,
      permKey: searchQuery,
      kind: "search",
      summary: searchQuery,
      title: "query",
    });
    for (const link of [
      "https://api.github.com/",
      "https://news.ycombinator.com/item?id=12345678",
      "https://www.example.com/docs/v2?page=2",
      "http://example.com/article?a=b",
    ])
      assert.equal(await authorize(page(link), signal, preset === "assist"), true);
    assert.equal(cards.length, 0);
    for (const query of ["RFC 9110", "HTTP Semantics", "site:example.com example"])
      assert.equal(await authorize(search(query), signal, preset === "assist"), preset !== "ask");
    assert.equal(cards.length, preset === "ask" ? 3 : 0);
    const local = taskAuthorization({ ...settings, access: { ...access, noNetwork: true } });
    assert.equal(await local.authorize(page("https://example.com/"), signal, true), false);
    assert.equal(await local.authorize(search("联网"), signal, true), false);
    current = false;
    assert.equal(await authorize(page("https://example.com/"), signal, true), false);
    assert.equal(await authorize(search("联网"), signal, true), false);
    assert.equal(cards.length, preset === "ask" ? 3 : 0);
  });
}

test("Auto review rejects malformed, duplicated and contradictory decisions", () => {
  for (const raw of [
    "{}",
    "null",
    "[]",
    "yes",
    '{"risk":"low","decision":"deny"}',
    '{"risk":"high","decision":"allow"}',
    '{"risk":"low","decision":"allow","reason":"yes"}',
    '{"risk":"medium","decision":"deny","decision":"allow"}',
    '{"risk":"medium","decision":"allow","extra":true}',
  ])
    assert.throws(() => parseTaskReview(raw));
  assert.equal(parseTaskReview('{"risk":"medium","decision":"allow"}').allowed, true);
  assert.equal(parseTaskReview('{"risk":"high","decision":"deny","reason":"a: b"}').allowed, false);
});

test("Auto uses the active model for each real dispatch, human fallback once, error and revocation stop execution", async (t) => {
  const root = process.cwd();
  let current = true,
    human = false,
    cards = 0,
    requests = 0,
    usage = 0;
  let reply = '{"risk":"low","decision":"allow"}';
  const ask = async (p: { onceOnly?: boolean }) => {
    cards++;
    assert.equal(p.onceOnly, true);
    return human;
  };
  const access = { providerId: "api:demo", modelId: "model-a", preset: "assist" as const };
  const review = createTaskReviewer({
    projectRoot: root,
    signal,
    current: () => current,
    modelId: access.modelId,
    ask,
    prompt: "查看说明",
    onUsage: () => {
      usage++;
    },
    profile: {
      id: "demo",
      name: "Demo",
      baseUrl: "https://model.example.com/v1",
      apiKey: "test",
      models: ["model-a"],
      defaultModel: "other",
      enabled: true,
      protocol: "openai-compatible",
    },
    fetchImpl: async (url, init) => {
      requests++;
      assert.equal(new URL(String(url)).host, "model.example.com");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, access.modelId);
      assert.ok(!body.tools?.length);
      assert.match(JSON.stringify(body.messages), /查看说明/);
      assert.match(JSON.stringify(body.messages), /read_project_file/);
      assert.match(JSON.stringify(body.messages), /README.md/);
      const payload = {
        choices: [{ delta: { content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      };
      return new Response("data: " + JSON.stringify(payload) + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const auth = taskAuthorization({
    access,
    policy: DEFAULT_PERMISSION_POLICY,
    root,
    current: () => current,
    ask,
  });
  const tools = await buildApiWorkspaceToolset({
    access,
    projectRoot: root,
    projectName: "test",
    draftsDir: root,
    listMcpServers: async () => [],
    current: () => current,
    authorize: auth.authorize,
    review,
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => tools.dispose());
  const read = () => tools.executeTool("read_project_file", { path: "README.md" });
  const first = await read();
  assert.ok(!first.isError, first.outputText);
  assert.equal(requests, 1);
  assert.equal(cards, 0);
  reply = '{"risk":"medium","decision":"deny","reason":"check"}';
  assert.equal((await read()).isError, true);
  assert.equal(cards, 1);
  human = true;
  assert.ok(!(await read()).isError);
  assert.equal(cards, 2);
  reply = "invalid";
  assert.match((await read()).outputText, /AUTO_REVIEW_FAILED/);
  assert.equal(cards, 2);
  assert.equal(requests, 4);
  assert.equal(usage, 4);
  current = false;
  assert.equal((await read()).isError, true);
  assert.equal(requests, 4);
});
