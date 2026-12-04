import dns from "node:dns/promises";
import net from "node:net";

// Guard for requests to addresses that people type in (the server address of
// their own AI provider). WakeSet is a shared server, so a visitor must not be
// able to point it at the host's own network: cloud metadata services, admin
// panels, databases. Such addresses must resolve only to public addresses, and
// redirects are refused. It checks the address before connecting; it does not
// pin it, so a hostile DNS server that changes its answer between the check
// and the request is not covered.
//
// WAKESET_ALLOW_PRIVATE_URLS=1 switches the guard off, for a site whose owner
// runs a model on the same machine or private network. WAKESET_ALLOW_URL_PREFIX
// exempts one address (used by the smoke test's stand-in server).
const ALLOW_ALL = process.env.WAKESET_ALLOW_PRIVATE_URLS === "1";
const ALLOW_PREFIX = process.env.WAKESET_ALLOW_URL_PREFIX || "";

function privateV4(ip: string) {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return privateV4(ip);
  const lower = ip.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateV4(mapped[1]);
  return lower === "::" || lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || /^fe[89ab]/.test(lower) || lower.startsWith("ff") || lower.startsWith("64:ff9b:");
}

/** Throws unless the address is one this server may call on a visitor's behalf. */
export async function assertPublicUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("That is not a web address. It should look like https://your-server.example/v1");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The address must start with https:// (or http://).");
  if (url.username || url.password) throw new Error("Leave sign-in details out of the address; the token goes in its own box.");
  if (ALLOW_ALL || (ALLOW_PREFIX && raw.startsWith(ALLOW_PREFIX))) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addresses.length) throw new Error(`Could not find ${host}. Check the address.`);
  if (addresses.some((a) => isPrivateAddress(a.address))) throw new Error(`${host} is a private or internal address, which this site cannot reach. The server has to be reachable from the internet.`);
}

/** fetch() for an address a person typed in. */
export async function userFetch(url: string, init: RequestInit = {}) {
  await assertPublicUrl(url);
  return fetch(url, { ...init, redirect: "error" });
}
