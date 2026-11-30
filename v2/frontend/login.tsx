import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from "@linchkit/ui-kit/components";
import { ArrowRight, CircleAlert } from "lucide-react";
import { Brand } from "./shell-brand";

const errors: Partial<Record<number, string>> = {
  401: "登录失败，请核对组织、用户名和密码。",
  429: "登录尝试过于频繁，请稍后再试。",
};

export function Login({ action, status = 200 }: { action: string; status?: number }) {
  const error = errors[status];
  return (
    <main className="grid min-h-svh place-items-center p-4">
      <div className="grid w-full max-w-sm gap-6">
        <Brand />
        <Card role="region" aria-labelledby="sign-in-heading">
          <CardHeader>
            <CardTitle>
              <h1 id="sign-in-heading">登录工作台</h1>
            </CardTitle>
            <CardDescription>使用所属组织分配的账号登录。</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            {error && (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <form method="post" action={action} className="grid gap-4">
              <div className="grid gap-2">
                <Label htmlFor="organization">组织标识</Label>
                <Input
                  id="organization"
                  name="organization"
                  required
                  maxLength={63}
                  autoComplete="organization"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="username">用户名</Label>
                <Input
                  id="username"
                  name="username"
                  required
                  maxLength={63}
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="password">密码</Label>
                <Input
                  id="password"
                  name="password"
                  type="password"
                  required
                  maxLength={256}
                  autoComplete="current-password"
                />
              </div>
              <Button type="submit">
                登录
                <ArrowRight aria-hidden="true" />
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
