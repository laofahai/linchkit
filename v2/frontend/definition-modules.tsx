import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@linchkit/ui-kit/components";
import { useQuery } from "@tanstack/react-query";
import type { ActionModelVersion } from "../model-precondition";
import type { PackComposition } from "../module-composition";

type Composition = ActionModelVersion & PackComposition;

async function readComposition(signal: AbortSignal): Promise<Composition | null> {
  const response = await fetch("/api/model/composition", { signal, cache: "no-store" });
  if (response.status === 403 || response.status === 404) return null;
  if (!response.ok) throw new Error("暂时无法读取模块组成。");
  return response.json();
}

export function DefinitionModules({ scope, revision }: { scope: string; revision: string }) {
  const query = useQuery({
    queryKey: ["model-composition", scope, revision],
    queryFn: ({ signal }) => readComposition(signal),
  });
  if (query.isError) {
    return (
      <Alert variant="destructive">
        <AlertDescription>
          暂时无法读取模块组成。
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            重试
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  const composition = query.data;
  if (!composition || (composition.generation ?? composition.version) !== revision) return null;
  const sources = Object.entries(composition.sources).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  return (
    <Card size="sm" role="region" aria-labelledby="definition-modules-title">
      <CardHeader>
        <CardTitle>
          <h2 id="definition-modules-title">模块组成</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
          {composition.modules.map(({ id, version }) => (
            <li key={id} className="flex min-w-0 items-center gap-2">
              <code className="wrap-anywhere">{id}</code>
              <Badge variant="outline">{version}</Badge>
            </li>
          ))}
        </ul>
        {sources.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">查看声明来源</summary>
            <Table aria-label="声明来源" className="mt-2">
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">声明</TableHead>
                  <TableHead scope="col">来源模块</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sources.map(([path, source]) => (
                  <TableRow key={path}>
                    <TableCell className="whitespace-normal">
                      <code className="wrap-anywhere">{path}</code>
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <code className="wrap-anywhere">{source.id}</code>
                        <Badge variant="outline">{source.version}</Badge>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
