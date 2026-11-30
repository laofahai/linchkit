export function createPack() {
  return {
    name: "Order workspace",
    version: "1",
    operations: [
      {
        name: "calculate_order_total",
        title: "Calculate order total",
        description: "Compute line subtotal in minor currency units.",
        inputSchema: {
          type: "object" as const,
          additionalProperties: false as const,
          properties: {
            quantity: { type: "integer" as const, title: "Quantity" },
            unit_price: { type: "integer" as const, title: "Unit price in cents" },
          },
          required: ["quantity", "unit_price"],
        },
        outputSchema: {
          type: "object" as const,
          additionalProperties: false as const,
          properties: {
            subtotal_cents: { type: "integer" as const, title: "Subtotal in cents", minimum: 0 },
          },
          required: ["subtotal_cents"],
        },
        async execute(_actor: unknown, input: Record<string, string | number | boolean>) {
          const { quantity, unit_price } = input;
          if (
            typeof quantity !== "number" ||
            typeof unit_price !== "number" ||
            quantity <= 0 ||
            unit_price < 0 ||
            !Number.isSafeInteger(quantity * unit_price)
          ) {
            return null;
          }
          const subtotal = quantity * unit_price;
          return {
            record: "subtotal",
            summary: `Subtotal: ${subtotal} cents`,
            findings: [],
            output: { subtotal_cents: subtotal },
          };
        },
      },
    ],
  };
}
