import { runDesktopMcpServer } from "./desktop-mcp-server.js";

const arguments_ = process.argv.slice(2);
process.exitCode = await runDesktopMcpServer(
  arguments_[0] === "--codexhost-desktop-mcp-server" ? arguments_.slice(1) : arguments_,
);
