# Simple Remote Hands

A pool of remote machines for AI agents, through one MCP server.

A hub keeps the list of machines and routes each tool call to the machine it names. A small daemon on each machine dials out to the hub and runs the call with four native coding tools: `read`, `write`, `edit` and `bash`. No AI agent, SSH server or VPN is needed on the machines.

**Status: in development. Nothing is released yet.**

## License

MIT
