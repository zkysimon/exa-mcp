// 由 wrangler types 生成的全局 Env 会与这里合并（TypeScript interface 声明合并）。
// 这里只补充 secret / 可选变量，绑定本身不要手写。
interface Env {
  /** 管理后台密钥（wrangler secret put ADMIN_TOKEN）。未配置则管理接口禁用。 */
  ADMIN_TOKEN?: string;
  /** 可选的全局客户端令牌（wrangler secret put CLIENT_TOKEN）。 */
  CLIENT_TOKEN?: string;
  /** MCP 端点自定义域名白名单（逗号分隔）。 */
  MCP_HOSTS?: string;
  /** MCP 允许的浏览器 Origin（逗号分隔，或 "*"）。 */
  MCP_ALLOWED_ORIGINS?: string;
}
