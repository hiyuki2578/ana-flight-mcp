// ana-flight-mcp の Cloudflare Workers 版。/mcp で MCP の Streamable HTTP を受ける。
// 呼び出しは Authorization: Bearer <MCP_AUTH_TOKEN> を付けたものだけ受け付ける（ODPT のトークンを第三者に使わせないため）。

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { BASE_URL, OdptClient } from "./odpt.js";
import { registerTools } from "./tools.js";

export interface Env {
  /** ODPT 開発者サイトで発行したアクセストークン（シークレット）。 */
  ODPT_ACCESS_TOKEN?: string;
  /** この Worker を呼ぶときの Bearer トークン（シークレット）。 */
  MCP_AUTH_TOKEN?: string;
  /** テストでモックサーバーに向けるときの ODPT API の接続先。 */
  ODPT_BASE_URL?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("Not Found", { status: 404 });

    // 合言葉が未設定のまま公開されると誰でも呼べてしまうので、そのときは受け付けない
    if (!env.MCP_AUTH_TOKEN) return jsonError(500, "Worker のシークレット MCP_AUTH_TOKEN が設定されていません。");
    if (!(await authorized(request, env.MCP_AUTH_TOKEN)))
      return jsonError(401, "Unauthorized", { "WWW-Authenticate": 'Bearer realm="ana-flight-mcp"' });

    // セッションを持たない（stateless）作りにして、リクエストごとにサーバーを作る。Worker の isolate は使い回されるとは限らないため
    const server = new McpServer({ name: "ana-flight-mcp", version: "1.0.0" });
    registerTools(server, new OdptClient(env.ODPT_ACCESS_TOKEN, env.ODPT_BASE_URL ? env.ODPT_BASE_URL.replace(/\/?$/, "/") : BASE_URL));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
} satisfies ExportedHandler<Env>;

/** Bearer トークンを、長さや一致した位置が応答時間から分からないよう、ハッシュ同士を定時間で比べる。 */
async function authorized(request: Request, expected: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return given.length > 0 && crypto.subtle.timingSafeEqual(a, b);
}

function jsonError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, { status, headers });
}
