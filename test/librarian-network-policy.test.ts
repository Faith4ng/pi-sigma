import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSafeWebUrl,
  isBlockedIp,
  parseEgressTrustPolicy,
  WebFetchPolicyError,
  type EgressTrustPolicy,
} from "../runtime/child/librarian-tools.ts";

const empty = (): EgressTrustPolicy => parseEgressTrustPolicy({});

test("default policy blocks private and fake-IP addresses in both families", () => {
  const policy = empty();
  for (const address of [
    "198.18.0.81", "fdfe:dcba:9876::4a", "10.0.0.1", "127.0.0.1",
    "169.254.1.1", "100.64.0.1", "::1", "fe80::1",
    "::ffff:10.0.0.1", "::ffff:198.18.0.81",
  ]) assert.equal(isBlockedIp(address, policy), true, address);
});

test("an explicit IPv4 CIDR trusts only its family and range", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "198.18.0.0/15" });
  assert.equal(isBlockedIp("198.18.0.81", policy), false);
  assert.equal(isBlockedIp("fdfe:dcba:9876::4a", policy), true);
});

test("an explicit IPv6 CIDR trusts only its prefix", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "fdfe:dcba:9876::/48" });
  assert.equal(isBlockedIp("fdfe:dcba:9876::4a", policy), false);
  assert.equal(isBlockedIp("fdfe:dcba:9877::1", policy), true);
});

test("all resolved addresses must be trusted or public", async () => {
  const policy = parseEgressTrustPolicy({
    PI_SIGMA_TRUSTED_EGRESS_CIDRS: "198.18.0.0/15, fdfe:dcba:9876::/48",
  });
  const resolver = async () => ["198.18.0.81", "fdfe:dcba:9876::4a"];
  assert.equal((await assertSafeWebUrl("https://example.test/x", resolver, policy)).hostname, "example.test");
});

test("proxy mode trusts only the two known fake-IP defaults", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_EGRESS_TRUST: " PrOxY " });
  assert.equal(policy.trustProxyRanges, true);
  assert.equal(isBlockedIp("198.18.0.81", policy), false);
  assert.equal(isBlockedIp("fdfe:dcba:9876::4a", policy), false);
  for (const address of ["10.0.0.1", "fd00::1", "127.0.0.1", "::1"]) {
    assert.equal(isBlockedIp(address, policy), true, address);
  }
});

test("invalid CIDRs and trust modes fail closed and identify the value", () => {
  for (const entry of ["198.18.0.0/33", "not-a-cidr"]) {
    assert.throws(
      () => parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: entry }),
      (error) => error instanceof WebFetchPolicyError && error.category === "policy" && error.message.includes(entry),
    );
  }
  assert.throws(
    () => parseEgressTrustPolicy({ PI_SIGMA_EGRESS_TRUST: "anything" }),
    (error) => error instanceof WebFetchPolicyError && error.message.includes("anything") && error.message.includes("proxy"),
  );
});

test("proxy mode never weakens hostname-level blocks", async () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_EGRESS_TRUST: "proxy" });
  for (const hostname of ["localhost", "metadata.google.internal"]) {
    await assert.rejects(assertSafeWebUrl(`https://${hostname}/`, async () => ["198.18.0.81"], policy), WebFetchPolicyError);
  }
});

test("IPv4-mapped IPv6 addresses normalize into the trusted IPv4 family", () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "::ffff:198.18.0.81" });
  assert.equal(policy.cidrs[0]?.family, 4);
  assert.equal(policy.cidrs[0]?.prefix, 32);
  assert.equal(isBlockedIp("::ffff:198.18.0.81", policy), false);
});

test("one blocked answer rejects a multi-address DNS response and identifies it", async () => {
  const policy = parseEgressTrustPolicy({ PI_SIGMA_TRUSTED_EGRESS_CIDRS: "198.18.0.0/15" });
  await assert.rejects(
    assertSafeWebUrl("https://example.test/", async () => ["198.18.0.81", "10.0.0.1"], policy),
    (error) => error instanceof WebFetchPolicyError && error.message.includes("10.0.0.1"),
  );
});

test("fake-IP failures provide CIDR and proxy remedies without sandbox wording", async () => {
  await assert.rejects(
    assertSafeWebUrl("https://example.test/", async () => ["fdfe:dcba:9876::4a"], empty()),
    (error) => {
      assert.ok(error instanceof WebFetchPolicyError);
      assert.equal(error.category, "policy");
      assert.match(error.message, /fdfe:dcba:9876::\/48/);
      assert.match(error.message, /PI_SIGMA_TRUSTED_EGRESS_CIDRS/);
      assert.match(error.message, /PI_SIGMA_EGRESS_TRUST=proxy/);
      assert.doesNotMatch(error.message, /sandbox/i);
      return true;
    },
  );
});
