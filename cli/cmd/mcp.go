package cmd

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/spf13/cobra"
	"golang.org/x/oauth2"
)

var mcpCmd = &cobra.Command{
	Use:   "mcp URL",
	Short: "Connect a stdio MCP client to an open local Kavla canvas",
	Long: `Enable MCP in the canvas's Agent settings. Pass the Streamable HTTP URL
as the argument and set KAVLA_MCP_TOKEN to the bearer token from that dialog.
Keep the canvas open. This command uses stdin and stdout for MCP messages.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		return runMCP(cmd.Context(), args[0], strings.TrimSpace(os.Getenv("KAVLA_MCP_TOKEN")))
	},
}

func init() {
	rootCmd.AddCommand(mcpCmd)
}

// Use the live server's tool list so stdio clients see exactly the permissions
// granted to this token, even when the desktop and CLI versions differ.
func runMCP(ctx context.Context, endpoint, token string) error {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Port() == "" || u.RawQuery != "" || u.Fragment != "" ||
		(!strings.EqualFold(u.Hostname(), "localhost") && !net.ParseIP(u.Hostname()).IsLoopback()) ||
		!strings.HasSuffix(u.Path, "/api/mcp") {
		return fmt.Errorf("use the local MCP URL from Kavla's Agent settings")
	}
	if token == "" {
		return fmt.Errorf("set KAVLA_MCP_TOKEN to the bearer token from Kavla's Agent settings")
	}
	httpClient := &http.Client{
		Transport: &oauth2.Transport{
			Source: oauth2.StaticTokenSource(&oauth2.Token{AccessToken: token}),
			Base:   &http.Transport{},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	setup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	client := mcp.NewClient(&mcp.Implementation{Name: "kavla-stdio", Version: Version}, nil)
	session, err := client.Connect(setup, &mcp.StreamableClientTransport{
		Endpoint: endpoint, HTTPClient: httpClient, DisableStandaloneSSE: true, MaxRetries: -1,
	}, nil)
	if err != nil {
		return fmt.Errorf("connect to Kavla MCP (check the open canvas URL and token): %w", err)
	}
	defer session.Close()

	server := mcp.NewServer(&mcp.Implementation{Name: "kavla", Version: Version}, &mcp.ServerOptions{
		Instructions: session.InitializeResult().Instructions,
		Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}},
	})
	for tool, err := range session.Tools(setup, nil) {
		if err != nil {
			return fmt.Errorf("list Kavla tools: %w", err)
		}
		server.AddTool(tool, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			params := &mcp.CallToolParams{Name: tool.Name}
			if len(req.Params.Arguments) > 0 {
				params.Arguments = req.Params.Arguments
			}
			result, err := session.CallTool(ctx, params)
			if err != nil {
				result = &mcp.CallToolResult{}
				result.SetError(fmt.Errorf("call Kavla tool (check the canvas is open and MCP is enabled): %w", err))
			}
			return result, nil
		})
	}
	return server.Run(ctx, &mcp.StdioTransport{})
}
