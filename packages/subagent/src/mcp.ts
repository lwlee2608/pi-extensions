export function usesMcp(tools: string[]): boolean {
  return tools.some(name => name.startsWith("mcp__") || ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].includes(name));
}
