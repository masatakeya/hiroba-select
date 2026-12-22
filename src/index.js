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

function cleanTitle(body) {
  return String(body?.title ?? "").trim().slice(0, 80) || "無題の投票";
}

// 新しい部屋を作る。source（複製元の問いと設定）を渡すと、それが入った状態で始まる
async function createPoll(env, title, source = {}) {
  const id = randomId(8);
  const adminKey = randomId(24);
  await pollStub(env, id).init(title, adminKey, source);
  return Response.json({ id, adminKey, title });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 投票の部屋を作る
    if (url.pathname === "/api/polls" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      return createPoll(env, cleanTitle(body));
    }

    // 部屋を複製する（講師の鍵が必要。問いと設定だけを写し、票は写さない）
    let m = url.pathname.match(/^\/api\/polls\/([a-z0-9]{6,20})\/duplicate$/);
    if (m && request.method === "POST") {
      const source = await pollStub(env, m[1]).contentForCopy(request.headers.get("X-Admin-Key"));
      if (source.status !== 200) return new Response("複製できません", { status: source.status });
      const body = await request.json().catch(() => ({}));
      return createPoll(env, cleanTitle(body), source);
    }

    // 部屋を削除する（講師の鍵が必要）
    m = url.pathname.match(/^\/api\/polls\/([a-z0-9]{6,20})$/);
    if (m && request.method === "DELETE") {
      const status = await pollStub(env, m[1]).deleteByAdmin(request.headers.get("X-Admin-Key"));
      return new Response(null, { status });
    }

    // 参加用リンクのQRコード（SVG）
    m = url.pathname.match(/^\/api\/polls\/([a-z0-9]{6,20})\/qr\.svg$/);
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
