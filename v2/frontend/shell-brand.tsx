import { Button } from "@linchkit/ui-kit/components";
import { Layers } from "lucide-react";

export function Brand() {
  return (
    <Button asChild variant="ghost" className="justify-start font-semibold">
      <a href="/" aria-label="LinchKit 工作台">
        <Layers aria-hidden />
        LinchKit
      </a>
    </Button>
  );
}
