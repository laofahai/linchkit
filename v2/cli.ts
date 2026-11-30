import { type ChannelClient, channelClient } from "./channel-client";
import {
  type ActionSchema,
  type ActionValue,
  type InputField,
  type Report,
  validFields,
} from "./core";
import { isHostOperationName, isHostRequestKey } from "./host-attempt-receipt";

type Model = Awaited<ReturnType<ChannelClient["describe"]>>;
declare const LINCHKIT_STANDALONE: boolean;
const standalone = typeof LINCHKIT_STANDALONE !== "undefined" && LINCHKIT_STANDALONE;
const invocation = standalone ? "./linchkit" : "bun v2/cli.ts";
const usage = `用法：${invocation}`;
const fieldTypes = { string: "文本", number: "数值", integer: "整数", boolean: "true / false" };

function showCatalog(model: Model) {
  console.log(
    `${model.name} · ${model.version} · ${process.env.LINCHKIT_URL ? "已连接服务" : "本地示例"}`,
  );
  console.log(`${usage} <动作> --help     查看参数与结果字段`);
  console.log(`      ${invocation} <动作> --字段 值`);
  console.log(`      ${invocation} --text <动作> [参数]  以文本显示执行报告`);
  console.log(`      ${invocation} --stdin <动作>     从标准输入读取一个 JSON 对象`);
  console.log(`      ${invocation} list               输出当前身份可用的模型目录（JSON）`);
  console.log(`      ${invocation} --schema <动作>    输出单个动作定义（JSON）`);
  console.log(`      ${invocation} --receipt <动作> <请求编号>    查询宿主操作回执（JSON）`);
  console.log(`      ${invocation} --setup            查看连接和授权步骤（离线可用）`);
  const groups = new Map<string, Model["operations"]>();
  for (const op of model.operations) {
    const group = op._meta?.["linchkit/entity"]?.title || "应用动作";
    const entries = groups.get(group) ?? [];
    entries.push(op);
    groups.set(group, entries);
  }
  if (!groups.size) console.log("当前身份没有可用动作。");
  for (const [group, entries] of groups) {
    console.log(`\n${group}`);
    for (const op of entries) console.log(`  ${op.name}  ${op.title}`);
  }
}

function showSetup() {
  console.log(
    [
      "连接 CLI 与 LinchKit 应用",
      "在应用的 /account 页面选择要委托的动作，生成一小时有效的凭据。",
      standalone
        ? "在可执行文件所在目录执行以下命令。将服务地址替换为应用地址，执行 read 后粘贴凭据并按回车。"
        : "在仓库根目录执行以下命令。将服务地址替换为应用地址，执行 read 后粘贴凭据并按回车。",
      "",
      "export LINCHKIT_URL='https://your-app.example'",
      "read -rs LINCHKIT_TOKEN",
      "export LINCHKIT_TOKEN",
      `${invocation} --help`,
      "",
      "本机开发服务支持 HTTP 回环地址。更换凭据后重新运行 --help 查看权限。",
      "自动化可使用 list 或 --schema <动作> 获取 JSON 定义，使用 --stdin <动作> 从标准输入传入 JSON。",
      `宿主操作返回中断时，用原凭据执行 ${invocation} --receipt <动作> <原请求编号> 查询派发状态。`,
      "查询回执成功时退出码为 0；请从 status 字段判断宿主操作的状态。",
      "退出码 0 表示成功，1 表示调用或连接失败，2 表示命令用法错误。",
    ].join("\n"),
  );
}

function fieldDescription(field: InputField) {
  const details = [fieldTypes[field.type]];
  if (field.minimum !== undefined) details.push(`最小值 ${field.minimum}`);
  if (field.minLength !== undefined) details.push(`最短 ${field.minLength} 个字符`);
  return details.join("，");
}

function showInputs(schema: ActionSchema) {
  for (const [key, field] of Object.entries(schema.properties)) {
    const required = schema.required.includes(key) ? "必填" : "可选";
    console.log(`  --${key} <${field.title}>  ${required}，${fieldDescription(field)}`);
  }
}

function showAction(model: Model, name: string) {
  const op = model.operations.find((item) => item.name === name);
  if (!op) return invalidUsage("当前目录没有这个动作。使用 --help 查看可用动作。");
  console.log(`${op.title}\n${op.description}\n${usage} ${op.name}`);
  showInputs(op.inputSchema);
  if (op.outputSchema) {
    console.log("结果字段");
    for (const [key, field] of Object.entries(op.outputSchema.properties)) {
      console.log(`  ${key}  ${field.title}（${fieldTypes[field.type]}）`);
    }
  }
  return 0;
}

function invalidUsage(message: string) {
  console.error(message);
  return 2;
}

function parseFlags(flags: string[], schema: ActionSchema) {
  const args: Record<string, ActionValue> = Object.create(null);
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i];
    const value = flags[i + 1];
    const key = flag?.slice(2);
    if (!flag?.startsWith("--") || !key || value === undefined || Object.hasOwn(args, key)) {
      return undefined;
    }
    const field = schema.properties[key];
    if (field?.type === "number" || field?.type === "integer") {
      args[key] = value.trim() ? Number(value) : value;
    } else if (field?.type === "boolean" && (value === "true" || value === "false")) {
      args[key] = value === "true";
    } else {
      args[key] = value;
    }
  }
  return args;
}

function invalidFields(input: Record<string, unknown>, schema: ActionSchema) {
  for (const key of schema.required) {
    if (!Object.hasOwn(input, key))
      console.error(`缺少必填字段 ${key}（${schema.properties[key]?.title ?? key}）。`);
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(schema.properties, key)) {
      console.error(`未知字段 ${key}。`);
      continue;
    }
    const field = schema.properties[key];
    if (field && !validFields({ [key]: value }, { ...schema, required: [] })) {
      console.error(`字段 ${key}（${field.title}）应为${fieldDescription(field)}。`);
    }
  }
}

function showReport(report: Report) {
  console.log(report.summary);
  console.log(`记录  ${report.record}`);
  for (const finding of report.findings) {
    console.log(`  ${finding.label}  ${finding.evidence}`);
  }
  if (report.review) {
    console.log(`变更  ${report.review.change}`);
    console.log(`验证  ${report.review.verification}`);
  }
  if (report.output !== undefined) console.log(JSON.stringify(report.output, null, 2));
}

async function main(argv: string[]): Promise<number> {
  const fromStdin = argv[0] === "--stdin";
  const asText = argv[0] === "--text";
  const [command, ...flags] = fromStdin || asText ? argv.slice(1) : argv;
  if (asText && (!command || command.startsWith("-")))
    return invalidUsage(`${usage} --text <动作> [参数]`);
  if (fromStdin && (!command || command.startsWith("-") || flags.length)) {
    return invalidUsage(`${usage} --stdin <动作>，参数从标准输入读取。`);
  }
  if (command === "--setup") {
    if (flags.length) return invalidUsage(`${usage} --setup`);
    showSetup();
    return 0;
  }
  if (command === "--schema" && (flags.length !== 1 || flags[0]?.startsWith("-")))
    return invalidUsage(`${usage} --schema <动作>`);
  if (command === "--receipt") {
    const [operation, requestKey] = flags;
    if (flags.length !== 2 || !isHostOperationName(operation) || !isHostRequestKey(requestKey))
      return invalidUsage(`${usage} --receipt <动作> <原请求编号>`);
    try {
      const runtime = channelClient();
      if (!runtime.hostReceipt) throw new Error("查询宿主回执需要连接实际应用。");
      const receipt = await runtime.hostReceipt(operation, requestKey);
      if (!receipt) {
        console.log(JSON.stringify({ ok: false, error: "receipt_unavailable" }));
        console.error("当前凭据无法查看该回执。请核对应用、动作和原请求编号。");
        return 1;
      }
      console.log(JSON.stringify(receipt));
      if (receipt.status === "pending" || receipt.status === "unverified")
        console.error("宿主结果尚未确认。请先核对原记录。");
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : "无法查询宿主回执。");
      console.error(`使用 ${invocation} --setup 核对连接及凭据。`);
      return 1;
    }
  }
  let runtime: ChannelClient;
  let model: Model;
  try {
    runtime = channelClient();
    model = await runtime.describe();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "无法读取应用模型。");
    console.error(`使用 ${invocation} --setup 查看服务地址与授权凭据的配置步骤。`);
    return 1;
  }
  if (command === "--schema") {
    const op = model.operations.find((item) => item.name === flags[0]);
    if (!op) {
      console.log(JSON.stringify({ ok: false, error: "operation_unavailable" }));
      console.error("当前目录没有这个动作。使用 list 查看可用动作。");
      return 1;
    }
    console.log(JSON.stringify(op));
    return 0;
  }
  if (!command || command === "--help") {
    if (flags.length === 1 && flags[0] !== undefined) return showAction(model, flags[0]);
    if (flags.length > 1) return invalidUsage(`${usage} --help [动作]`);
    showCatalog(model);
    return 0;
  }
  if (command === "list" && !flags.length && !fromStdin && !asText) {
    console.log(JSON.stringify(model));
    return 0;
  }
  if (flags.length === 1 && flags[0] === "--help") return showAction(model, command);
  const op = model.operations.find((item) => item.name === command);
  if (!op) {
    if (!asText) console.log(JSON.stringify({ ok: false, error: "operation_unavailable" }));
    console.error("当前目录没有这个动作。使用 --help 查看可用动作。");
    return 1;
  }
  let input: unknown;
  if (fromStdin) {
    try {
      input = JSON.parse(await Bun.stdin.text());
    } catch {
      return invalidUsage("标准输入需要一个有效的 JSON 对象。");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return invalidUsage("标准输入需要一个 JSON 对象。");
    }
  } else {
    input = parseFlags(flags, op.inputSchema);
    if (!input) return invalidUsage(`参数需要成对且只出现一次。使用 ${command} --help 查看用法。`);
  }
  if (!validFields(input, op.inputSchema)) {
    if (!asText) console.log(JSON.stringify({ ok: false, error: "invalid_input" }));
    invalidFields(input as Record<string, unknown>, op.inputSchema);
    console.error(`参数未通过校验。使用 ${command} --help 查看字段要求。`);
    return 1;
  }
  const result = await runtime.invoke(command, input);
  if (result.ok) {
    if (asText) showReport(result.report);
    else console.log(JSON.stringify(result));
    return 0;
  }
  if (asText) console.error(`执行失败（${result.error}）`);
  else console.log(JSON.stringify(result));
  if (result.error === "invalid_input")
    console.error(`参数未通过校验。使用 ${command} --help 查看字段要求。`);
  if (result.error === "host_outcome_unverified")
    console.error("外部系统执行结果未知。请先核对原记录再决定是否重试。");
  if (result.error === "model_changed") console.error("模型已更新。请重新查看动作参数后再执行。");
  return 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Unable to connect to LinchKit");
  process.exitCode = 1;
}
