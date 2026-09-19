(() => {
  if (window.top !== window || window.__leetsyncHooked) return;
  window.__leetsyncHooked = true;

  const notify = (url, body) => {
    if (!url || !body) return;
    if (!/\/submit\/?(\?|$)|\/submissions\/detail\/\d+\/check/.test(String(url))) return;
    window.postMessage({ source: "leetsync", url: String(url), body }, "*");
  };

  const originalFetch = window.fetch;
  window.fetch = async function patchedFetch(...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
      notify(url, await response.clone().text());
    } catch {}
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
    this.__leetsyncUrl = String(url || "");
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function patchedSend(...args) {
    this.addEventListener("load", () => notify(this.__leetsyncUrl, this.responseText));
    return originalSend.apply(this, args);
  };
})();
