import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@linchkit/ui-kit/components";
import { BookOpen, Cable, Copy, Download, Plug, Terminal } from "lucide-react";
import { useState } from "react";

export function CopyButton({
  label,
  text,
  compact = false,
}: {
  label: string;
  text: string;
  compact?: boolean;
}) {
  const [feedback, setFeedback] = useState("");
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size={compact ? "icon-sm" : "sm"}
        aria-label={label}
        title={label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setFeedback("已复制");
          } catch {
            setFeedback("请手动选择并复制。");
          }
        }}
      >
        <Copy aria-hidden="true" />
        {!compact && label}
      </Button>
      <span role="status" className="text-xs text-muted-foreground">
        {feedback}
      </span>
    </span>
  );
}

function Snippet({ label, text }: { label: string; text: string }) {
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader>
        <CardTitle>{label}</CardTitle>
        <CardAction>
          <CopyButton label={`复制${label}`} text={text} compact />
        </CardAction>
      </CardHeader>
      <CardContent>
        <pre className="max-w-full wrap-anywhere whitespace-pre-wrap text-xs">
          <code>{text}</code>
        </pre>
      </CardContent>
    </Card>
  );
}

export function ConnectionPaths() {
  const origin = window.location.origin;
  const mcp = {
    mcpServers: {
      linchkit: {
        command: "bun",
        args: ["/absolute/path/to/linchkit/v2/mcp.ts"],
        env: { LINCHKIT_URL: origin, LINCHKIT_TOKEN: "<在客户端本地填写凭据>" },
      },
    },
  };
  return (
    <Card role="region" aria-labelledby="connection-guide" className="min-w-0">
      <CardHeader>
        <CardTitle>
          <h2 id="connection-guide" className="flex items-center gap-2">
            <Cable aria-hidden="true" className="size-4" />
            接入方式
          </h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="cli">
          <TabsList aria-label="接入方式">
            <TabsTrigger value="cli">
              <Terminal aria-hidden="true" />
              CLI
            </TabsTrigger>
            <TabsTrigger value="mcp">
              <Plug aria-hidden="true" />
              MCP
            </TabsTrigger>
            <TabsTrigger value="skill">
              <BookOpen aria-hidden="true" />
              Skill
            </TabsTrigger>
          </TabsList>
          <TabsContent value="cli">
            <div className="grid min-w-0 gap-4 lg:grid-cols-2">
              <div className="grid content-start gap-2">
                <h3 className="font-medium">在终端连接此应用</h3>
                <CardDescription>
                  签发凭据后，在仓库根目录运行连接命令。粘贴凭据并回车，终端会列出获准动作。
                </CardDescription>
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="link" size="sm">
                      构建独立 CLI
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="grid gap-2 pt-2">
                    <Snippet label="构建命令" text="bun run --cwd v2 build:cli" />
                    <CardDescription>使用 v2/dist/linchkit list 检查连接。</CardDescription>
                  </CollapsibleContent>
                </Collapsible>
              </div>
              <Snippet
                label="Bash / Zsh 连接命令"
                text={`export LINCHKIT_URL='${origin}'\nread -rs LINCHKIT_TOKEN && export LINCHKIT_TOKEN && bun v2/cli.ts list`}
              />
            </div>
          </TabsContent>
          <TabsContent value="mcp">
            <div className="grid min-w-0 gap-4 lg:grid-cols-2">
              <div className="grid content-start gap-2">
                <h3 className="font-medium">让 Agent 发现并调用工具</h3>
                <CardDescription>
                  在客户端选择 Streamable HTTP，填写端点并设置 Bearer 凭据。跨机器连接请使用可访问的
                  HTTPS 地址。
                </CardDescription>
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="link" size="sm">
                      本地 stdio 配置
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="grid gap-2 pt-2">
                    <CardDescription>替换脚本的绝对路径，在本机填入凭据。</CardDescription>
                    <Snippet label="MCP 配置" text={JSON.stringify(mcp, null, 2)} />
                  </CollapsibleContent>
                </Collapsible>
              </div>
              <div className="min-w-0 space-y-2">
                <Snippet label="远程端点" text={`${origin}/mcp`} />
                <CardDescription className="break-words">
                  请求头 <code>Authorization: Bearer &lt;你的凭据&gt;</code>
                </CardDescription>
              </div>
            </div>
          </TabsContent>
          <TabsContent value="skill">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="max-w-2xl space-y-2">
                <h3 className="font-medium">安装 LinchKit 操作指南</h3>
                <CardDescription>
                  将文件放入 Agent 技能目录的 <code>linchkit-runtime/</code> 文件夹并重新加载。Skill
                  通过已连接的 CLI 或 MCP 读取动作。
                </CardDescription>
              </div>
              <Button asChild variant="outline">
                <a href="/api/skill" download="SKILL.md">
                  <Download aria-hidden="true" />
                  下载 SKILL.md
                </a>
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
