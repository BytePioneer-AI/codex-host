import { runDesktopMcpClient } from "./desktop-mcp-client.js";

const arguments_ = process.argv.slice(2);
process.exitCode = await runDesktopMcpClient(
  arguments_[0] === "--codexhost-desktop-mcp-client" ? arguments_.slice(1) : arguments_,
);
