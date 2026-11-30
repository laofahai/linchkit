import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mcpServer } from "./adapters/mcp";
import { channelClient } from "./channel-client";

const server = mcpServer(channelClient());
// The stdio transport does not close itself when its parent closes the input pipe.
process.stdin.once("end", () => void server.close());
await server.connect(new StdioServerTransport());
