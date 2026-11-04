import qrcode from "qrcode-generator";

export { Poll } from "./poll.js";

// 紛らわしい文字（0/o, 1/l/i）を除いた英数字
const CHARS = "abcdefghjkmnpqrstuvwxyz23456789";

function randomId(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => CHARS[b % CHARS.length]).join("");
}

function pollStub(env, id) {
  return env.POLL.get(env.POLL.idFromName(id));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 投票の部屋を作る
    if (url.pathname === "/api/polls" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const title = String(body.title ?? "").trim().slice(0, 80) || "無題の投票";
      const id = randomId(8);
      const adminKey = randomId(24);
      await pollStub(env, id).init(title, adminKey);
      return Response.json({ id, adminKey });
    }

    // 参加用リンクのQRコード（SVG）
    let m = url.pathname.match(/^\/api\/polls\/([a-z0-9]{6,20})\/qr\.svg$/);
    if (m) {
      const qr = qrcode(0, "M");
      qr.addData(`${url.origin}/v/${m[1]}`);
      qr.make();
      const svg = qr.createSvgTag({ cellSize: 8, margin: 32, scalable: true });
      return new Response(svg, {
        headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" },
      });
    }

    // WebSocket接続・CSV書き出しは投票の部屋（Durable Object）に転送
    m = url.pathname.match(/^\/api\/polls\/([a-z0-9]{6,20})\/(ws|export\.csv)$/);
    if (m) {
      return pollStub(env, m[1]).fetch(request);
    }

    // /v/<id> は投票画面（参加者・講師共通。講師かどうかは画面側で判断）
    m = url.pathname.match(/^\/v\/([a-z0-9]{6,20})\/?$/);
    if (m) {
      return env.ASSETS.fetch(new Request(new URL("/poll", url), request));
    }

    if (url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }
    return env.ASSETS.fetch(request);
  },
};
