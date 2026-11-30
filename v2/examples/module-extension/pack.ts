import { composePack } from "../../sdk";
import { quality } from "./quality";

export function createPack() {
  return composePack(
    {
      name: "物料台账",
      namespace: "material_register",
      version: "1.0.0",
      entities: [
        {
          name: "material",
          title: "物料",
          source: { kind: "native" },
          fields: {
            name: { title: "物料名称", type: "string", required: true, minLength: 1 },
            quantity: { title: "数量", type: "integer", required: true, minimum: 0 },
          },
        },
      ],
    },
    [quality],
  );
}
