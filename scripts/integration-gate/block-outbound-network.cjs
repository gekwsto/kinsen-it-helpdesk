// Integration-gate safety preload (node --require): no outbound network except
// loopback (the local database, a local app under test) and unix sockets.
// Any attempt to reach a real external system (Microsoft Graph / Entra,
// SQLGeneral, SMTP, web-push endpoints, …) fails fast with a clear error
// instead of leaving the machine. Loaded for every suite the gate runs.
const net = require("net");
const ALLOW = /^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/i;
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const opts = args[0];
  if (typeof opts === "object" && opts && opts.path) return origConnect.apply(this, args); // unix socket
  const host = typeof opts === "object" && opts !== null ? opts.host ?? "localhost" : typeof args[1] === "string" ? args[1] : "localhost";
  if (!ALLOW.test(String(host))) {
    const err = new Error(`[integration-gate] outbound connection to ${host} blocked`);
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return origConnect.apply(this, args);
};
const origFetch = globalThis.fetch;
if (origFetch) {
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    if (!ALLOW.test(url.hostname)) throw new Error(`[integration-gate] fetch to ${url.hostname} blocked`);
    return origFetch(input, init);
  };
}
