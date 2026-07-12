/**
 * Dispatch Worker for vibe apps.
 *
 * Routes {app}.<VIBE_DOMAIN> to the user Worker named {app} in the
 * dispatch namespace bound as DISPATCH.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const app = url.hostname.split(".")[0];

    if (!app || app === "www") {
      return notFound("No app specified in subdomain.");
    }

    let worker;
    try {
      worker = env.DISPATCH.get(app);
    } catch {
      return notFound(`App "${app}" does not exist.`);
    }

    try {
      return await worker.fetch(request);
    } catch (err) {
      const message = String(err?.message ?? err).toLowerCase();
      if (message.includes("does not exist") || message.includes("not found")) {
        return notFound(`App "${app}" does not exist.`);
      }
      return new Response(`App "${app}" failed: ${err?.message ?? err}`, {
        status: 502,
      });
    }
  },
};

function notFound(message) {
  return new Response(
    `<!doctype html><html><body style="font-family:system-ui;display:grid;place-items:center;min-height:100vh"><div style="text-align:center"><h1>404</h1><p>${message}</p></div></body></html>`,
    { status: 404, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
